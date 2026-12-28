import { trackHostRequest } from "./host-holds.js";
import type { Readable } from "node:stream";
import type { HostTransport } from "./agent-channel-tunnel.js";
import { downloadOverChannel, uploadOverChannel } from "./remote-host-channel-transfers.js";
import type { DirectoryListing } from "./fs-dirs.js";
import type { ScaffoldEntry } from "./mullion-scaffold.js";
import type {
  ProjectDirListing,
  ProjectFileContent,
  ProjectFileWriteResult,
  ProjectFileStat,
  ProjectSearchListing,
} from "./project-files.js";
import {
  AGENT_FILESYSTEM_WRITE_TIMEOUT_MS,
  AGENT_QUICK_WRITE_TIMEOUT_MS,
} from "./remote-host-budgets.js";

// RemoteHostClient files facet (issue #3289 / #3622; convention in
// remote-host-devices.ts): the project file editor's calls, the scaffold's
// bulk read/write/scan, and the Add project folder picker's directory listing.

// File-browser transfers (upload / download) can run for minutes, so a TOTAL
// timeout would kill a healthy large transfer. This is an IDLE timeout
// instead: it re-arms on every chunk that moves, and only fires when the link
// has gone quiet for this long.
export const TRANSFER_IDLE_TIMEOUT_MS = 30_000;
let transferIdleTimeoutMs = TRANSFER_IDLE_TIMEOUT_MS;
// Test escape hatch (same shape as overrideDefaultRequestTimeoutForTests): a
// stalled-agent test shouldn't have to wait half a minute of real time.
export function overrideTransferIdleTimeoutForTests(ms: number): () => void {
  if (!Number.isFinite(ms) || ms <= 0 || ms > 2 ** 31 - 1) {
    throw new RangeError(`idle timeout override must be in (0, 2^31-1] ms, got ${ms}`);
  }
  const previous = transferIdleTimeoutMs;
  transferIdleTimeoutMs = ms;
  return () => {
    transferIdleTimeoutMs = previous;
  };
}

/** The client's `request`, bound. An omitted timeout means the client default. */
export type FilesRequest = <T>(path: string, init?: RequestInit, timeoutMs?: number) => Promise<T>;

export interface FilesClientDeps {
  request: FilesRequest;
  hostId: string;
  /** How this host is reached for a request/response exchange (#2451, #2620);
   * the streamed transfers take it directly, as they bypass `request`. */
  requestTransport: () => HostTransport;
}

function postJson(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

export function createFilesClient({ request, hostId, requestTransport }: FilesClientDeps) {
  return {
    /** The sub-directories of `path` on THIS host's filesystem — the Add project
     * folder picker for a remote host (GET /internal/fs/dirs). */
    listDirectories(path: string, hidden: boolean): Promise<DirectoryListing> {
      return request(
        `/internal/fs/dirs?path=${encodeURIComponent(path)}${hidden ? "&hidden=1" : ""}`,
      );
    },

    /** Reads `paths`' current content directly off this agent's own
     * filesystem (#895) — mirrors /internal/read-files' `{cwd, paths}` ->
     * `{files: Record<string, string|undefined>}` shape. A path absent from
     * the returned record (or mapped to `undefined`) means "doesn't exist on
     * this host yet" — the same "missing key = absent" convention
     * computeScaffold's own `existingFiles` parameter already uses locally
     * (mullion-scaffold.ts). */
    async readFiles(
      cwd: string,
      paths: string[],
      timeoutMs?: number,
    ): Promise<Record<string, string | undefined>> {
      const result = await request<{ files: Record<string, string | undefined> }>(
        "/internal/read-files",
        postJson({ cwd, paths }),
        timeoutMs,
      );
      return result.files;
    },

    /** `readFiles` plus where `paths` really land on this agent, links
     * followed. The latter is empty from a build that does not report it. */
    async readFilesWithRealPaths(cwd: string, paths: string[]) {
      const result = await request<{
        files: Record<string, string | undefined>;
        realPaths?: Record<string, string>;
      }>("/internal/read-files", postJson({ cwd, paths }));
      return { files: result.files, realPaths: result.realPaths ?? {} };
    },

    /** The visual check's scene names of the checkout at `cwd` on this agent
     * (issue #4323); undefined where there is none. */
    async sceneNames(cwd: string): Promise<string[] | undefined> {
      const result = await request<{ sceneNames: string[] | null }>(
        "/internal/scene-names",
        postJson({ cwd }),
      );
      return result.sceneNames ?? undefined;
    },

    /** Writes `entries` (files and/or symlinks) onto this agent's own
     * filesystem, optionally staging every change afterward via `git add -A`
     * (#895) — mirrors /internal/write-files' `{cwd, entries, stage?}` ->
     * `{ok: true}` shape. See host-files.ts's writeHostFiles doc comment for
     * why `stage` is a named, explicit opt-in rather than baked in
     * unconditionally, and for why BOTH ScaffoldEntry variants (file and
     * symlink) are supported remotely, not rejected. */
    async writeFiles(cwd: string, entries: ScaffoldEntry[], stage?: boolean) {
      return request<{ ignored?: unknown }>(
        "/internal/write-files",
        postJson({ cwd, entries, stage }),
        AGENT_FILESYSTEM_WRITE_TIMEOUT_MS,
      );
    },

    /** Project file editor (routes/project-files.ts) — directory listing,
     * file read and in-place write on this agent's own filesystem. Mirrors
     * /internal/project-files/{list,read,write}; the agent replies with a
     * structured `code` on a ProjectFileError, which the primary route reads
     * off HostRequestError.body. */
    async listDir(cwd: string, relPath: string): Promise<ProjectDirListing> {
      return request<ProjectDirListing>(
        "/internal/project-files/list",
        postJson({ cwd, path: relPath }),
      );
    },

    async read(cwd: string, relPath: string): Promise<ProjectFileContent> {
      return request<ProjectFileContent>(
        "/internal/project-files/read",
        postJson({ cwd, path: relPath }),
      );
    },

    async stat(cwd: string, relPath: string): Promise<ProjectFileStat> {
      return request<ProjectFileStat>(
        "/internal/project-files/stat",
        postJson({ cwd, path: relPath }),
      );
    },

    async write(
      cwd: string,
      relPath: string,
      content: string,
      opts: { expectedMtimeMs?: number; create?: boolean } = {},
    ): Promise<ProjectFileWriteResult> {
      return request<ProjectFileWriteResult>(
        "/internal/project-files/write",
        postJson({ cwd, path: relPath, content, ...opts }),
        AGENT_QUICK_WRITE_TIMEOUT_MS,
      );
    },

    async mkdir(cwd: string, relPath: string): Promise<{ path: string }> {
      return request<{ path: string }>(
        "/internal/project-files/mkdir",
        postJson({ cwd, path: relPath }),
        AGENT_QUICK_WRITE_TIMEOUT_MS,
      );
    },

    async delete(cwd: string, relPath: string): Promise<{ path: string }> {
      return request<{ path: string }>(
        "/internal/project-files/delete",
        postJson({ cwd, path: relPath }),
        AGENT_FILESYSTEM_WRITE_TIMEOUT_MS,
      );
    },

    async rename(cwd: string, from: string, to: string): Promise<{ path: string }> {
      return request<{ path: string }>(
        "/internal/project-files/rename",
        postJson({ cwd, from, to }),
        AGENT_QUICK_WRITE_TIMEOUT_MS,
      );
    },

    /**
     * Streams a file upload to this agent's /internal/project-files/upload.
     * The body is piped through, never buffered, under an idle (not total)
     * timeout. No 401 retry: the body stream is single-use, so a stale-credential
     * failure surfaces to the caller instead of being replayed.
     */
    async upload(
      cwd: string,
      relPath: string,
      body: Readable,
      opts: { mkdirs?: boolean; declaredBytes?: number } = {},
    ): Promise<{ path: string; size: number }> {
      const query = new URLSearchParams({ cwd, path: relPath });
      if (opts.mkdirs) query.set("mkdirs", "1");
      const requestTarget = `/internal/project-files/upload?${query.toString()}`;
      return trackHostRequest(hostId, "POST", requestTarget, undefined, () =>
        uploadOverChannel(
          hostId,
          requestTransport(),
          requestTarget,
          body,
          transferIdleTimeoutMs,
          opts,
        ),
      );
    },

    /**
     * Opens a streamed download from this agent's /internal/project-files/
     * download. Resolves once the agent has accepted the request (every refusal
     * — not found, too large, a directory — is a HostRequestError thrown
     * BEFORE any byte is returned); the bytes then flow through `stream` under
     * an idle timeout.
     */
    async download(
      cwd: string,
      relPath: string,
    ): Promise<{ stream: Readable; size: number | null; path: string; name: string }> {
      return downloadOverChannel(hostId, requestTransport(), cwd, relPath, transferIdleTimeoutMs);
    },

    async search(cwd: string, query: string): Promise<ProjectSearchListing> {
      return request<ProjectSearchListing>(
        "/internal/project-files/search",
        postJson({ cwd, query }),
      );
    },

    /** Reports whether a Mullion scaffold is actually committed under `cwd`
     * on this agent's own filesystem (#1124) — mirrors
     * /internal/scaffold-scan's `{cwd}` -> `{skillCommitted, reviewerCommitted, warnings}`
     * shape. See session-lifecycle.ts's discoverCommittedScaffoldOnHost for
     * the caller-side dispatch this backs, and discoverCommittedScaffold's own
     * doc comment for what "committed" means here. */
    async scaffoldScan(
      cwd: string,
    ): Promise<{ skillCommitted: boolean; reviewerCommitted: boolean; warnings: string[] }> {
      return request("/internal/scaffold-scan", postJson({ cwd }));
    },
  };
}

export type FilesClient = ReturnType<typeof createFilesClient>;
