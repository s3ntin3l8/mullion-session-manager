/*
 * Mullion Server.app's executable (issue #4013).
 *
 * macOS grants Full Disk Access (and the other privacy permissions) to the
 * RESPONSIBLE process of a launchd job, checked against the code hash (cdhash)
 * of that job's bundle. So the bundle's executable has to be something that
 * never changes: this launcher. It starts the real node as a child and waits
 * for it; node is whatever the user has installed, so a Homebrew upgrade, a
 * new node or a Mullion update leaves the bundle, its cdhash and the grant
 * alone.
 *
 * The bundle built from this file is committed under deploy/macos/ and shipped
 * as it is. Changing ANY byte of it changes the cdhash and costs every user
 * their grant: see scripts/macos-build-launcher.sh before touching this file.
 *
 * It runs node with its own argv[1..] as node's arguments. Node is the first
 * of these that is an executable file (symlinks are NOT resolved, so a
 * Homebrew upgrade is picked up on the next start):
 *   1. $MULLION_REAL_NODE (the launchd plist sets it)
 *   2. /opt/homebrew/bin/node
 *   3. /usr/local/bin/node
 * and the path it picked is exported to node as MULLION_TOOL_NODE, which is
 * what hooks and the MCP server embed instead of node's own, versioned,
 * Cellar path. SIGTERM, SIGINT, SIGHUP and SIGQUIT are forwarded to node; the
 * launcher exits with node's status (128 + n when node was killed by signal n).
 *
 * POSIX only, so it also compiles on Linux for the tests, which override the
 * fallback list with -DMULLION_FALLBACK_NODES='"/a/node","/b/node"'.
 */
#include <errno.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#ifndef MULLION_FALLBACK_NODES
#define MULLION_FALLBACK_NODES "/opt/homebrew/bin/node", "/usr/local/bin/node"
#endif

extern char **environ;

static volatile sig_atomic_t child_pid = 0;

static const int forwarded[] = {SIGTERM, SIGINT, SIGHUP, SIGQUIT};
#define NFORWARDED (sizeof(forwarded) / sizeof(forwarded[0]))

static void forward(int sig) {
  /* Only reachable once child_pid is set: the signals stay blocked until then. */
  if (child_pid > 0) kill((pid_t)child_pid, sig);
}

static int is_executable_file(const char *path) {
  struct stat st;
  if (path == NULL || path[0] == '\0') return 0;
  if (stat(path, &st) != 0 || !S_ISREG(st.st_mode)) return 0;
  return access(path, X_OK) == 0;
}

int main(int argc, char **argv) {
  static const char *const fallbacks[] = {MULLION_FALLBACK_NODES};
  const size_t nfallbacks = sizeof(fallbacks) / sizeof(fallbacks[0]);
  const char *real = getenv("MULLION_REAL_NODE");
  const char *node = NULL;
  size_t i;

  if (is_executable_file(real)) {
    node = real;
  } else {
    for (i = 0; i < nfallbacks && node == NULL; i++) {
      if (is_executable_file(fallbacks[i])) node = fallbacks[i];
    }
  }
  if (node == NULL) {
    fprintf(stderr, "mullion-server: no node found (tried:");
    if (real != NULL && real[0] != '\0') fprintf(stderr, " %s", real);
    for (i = 0; i < nfallbacks; i++) fprintf(stderr, " %s", fallbacks[i]);
    fprintf(stderr, ")\n");
    return 127;
  }
  if (setenv("MULLION_TOOL_NODE", node, 1) != 0) {
    perror("mullion-server: setenv");
    return 127;
  }

  /* Block the forwarded signals until the child's pid is known, so none is
   * lost in between (they are delivered, and forwarded, on the unblock below);
   * the child gets the original mask back. */
  sigset_t block, original;
  sigemptyset(&block);
  for (i = 0; i < NFORWARDED; i++) sigaddset(&block, forwarded[i]);
  if (sigprocmask(SIG_BLOCK, &block, &original) != 0) {
    perror("mullion-server: sigprocmask");
    return 127;
  }
  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = forward;
  sigemptyset(&sa.sa_mask);
  for (i = 0; i < NFORWARDED; i++) sigaction(forwarded[i], &sa, NULL);

  char **child_argv = calloc((size_t)argc + 1, sizeof(char *));
  if (child_argv == NULL) {
    perror("mullion-server: calloc");
    return 127;
  }
  child_argv[0] = (char *)node;
  for (i = 1; i < (size_t)argc; i++) child_argv[i] = argv[i];

  posix_spawnattr_t attr;
  posix_spawnattr_init(&attr);
  posix_spawnattr_setsigmask(&attr, &original);
  posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK);

  pid_t pid = 0;
  int err = posix_spawn(&pid, node, NULL, &attr, child_argv, environ);
  if (err != 0) {
    fprintf(stderr, "mullion-server: cannot start %s: %s\n", node, strerror(err));
    return 127;
  }
  child_pid = (sig_atomic_t)pid;
  sigprocmask(SIG_SETMASK, &original, NULL);

  int status = 0;
  while (waitpid(pid, &status, 0) < 0) {
    if (errno != EINTR) {
      perror("mullion-server: waitpid");
      return 127;
    }
  }
  if (WIFEXITED(status)) return WEXITSTATUS(status);
  if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
  return 1;
}
