#!/bin/sh
# Started by gh.exe (gh-launcher.cs): rebuilds its arguments from the
# environment and runs the one `gh` wrapper script, ../bin/gh.
# Git's usr/bin is missing from PATH when the bash is not Git's own launcher.
PATH="$PATH:/usr/bin"
set --
i=0
while [ "$i" -lt "${MULLION_GH_ARGC:-0}" ]; do
  eval "arg=\${MULLION_GH_ARG_$i}"
  set -- "$@" "${arg#x}"
  unset "MULLION_GH_ARG_$i"
  i=$((i + 1))
done
unset MULLION_GH_ARGC arg i
if [ -n "${MULLION_GH_BASH_ENV:-}" ]; then
  export BASH_ENV="$MULLION_GH_BASH_ENV"
  unset MULLION_GH_BASH_ENV
fi
MULLION_GH_NATIVE_ARGS=1 exec sh "${0%/*}/../bin/gh" "$@"
