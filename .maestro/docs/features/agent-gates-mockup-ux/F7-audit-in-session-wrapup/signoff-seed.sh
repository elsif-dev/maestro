#!/usr/bin/env bash
set -euo pipefail

# Disposable F7 audit-in-wrapup sign-off data. The companion signoff-seed.ts owns
# every write under ROOT; this wrapper only guards the root and reset boundary.
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
worktree=$(cd -- "$script_dir/../../../../.." && pwd -P)
helper="$script_dir/signoff-seed.ts"
fixture_name=maestro-f7-audit-wrapup-signoff
tmp_base=${TMPDIR:-/tmp}
# Resolve the temp dir physically so ROOT matches the helper's realpath(tmpdir()).
if command -v realpath >/dev/null 2>&1 && [[ -e "$tmp_base" ]]; then
  tmp_base=$(realpath -- "$tmp_base")
elif [[ -d "$tmp_base" ]]; then
  tmp_base=$(cd -- "$tmp_base" && pwd -P)
fi
root="$tmp_base/$fixture_name"
marker="$root/.f7-audit-wrapup-signoff-marker"
marker_value='maestro-f7-audit-wrapup-signoff-v1'
export F7_SIGNOFF_ROOT="$root"

usage() {
  printf 'Usage: bash %s [--reset]\n' "$0" >&2
}

reset=false
if (($#)); then
  if [[ $# == 1 && $1 == --reset ]]; then
    reset=true
  else
    usage
    exit 2
  fi
fi

refuse() {
  printf 'Refusing %s: %s\n' "$1" "$root" >&2
  exit 1
}

[[ "$(dirname -- "$root")" == "$tmp_base" && "$(basename -- "$root")" == "$fixture_name" ]] || refuse 'fixture root outside temp dir'
[[ -L "$root" ]] && refuse 'symlinked fixture root'
if [[ -e "$root" ]]; then
  [[ -d "$root" ]] || refuse 'non-directory fixture root'
  resolved=$(cd -- "$root" && pwd -P)
  [[ "$resolved" == "$root" && "$root" != / && "$root" != "$tmp_base" && "$root" != "$worktree" ]] || refuse 'unresolved fixture root'
  [[ -f "$marker" ]] || refuse 'unmarked fixture root'
  [[ "$(cat -- "$marker")" == "$marker_value" ]] || refuse 'invalid fixture marker'
fi

if $reset; then
  [[ -e "$root" ]] || exit 0
  rm -rf -- "$root"
  printf 'reset %s\n' "$root"
  exit 0
fi

[[ -f "$helper" ]] || { printf 'missing helper %s\n' "$helper" >&2; exit 1; }
exec node "$helper" setup
