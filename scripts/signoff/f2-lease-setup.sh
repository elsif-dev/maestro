#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf 'Usage: bash %s [--reset]\n' "$0" >&2
}

reset=false
if (($#)); then
  if [[ "$#" == 1 && "$1" == --reset ]]; then
    reset=true
  else
    usage
    exit 2
  fi
fi

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
repo_root=$(git -C "$script_dir" rev-parse --show-toplevel)
repo_root=$(cd -- "$repo_root" && pwd -P)
root=/tmp/maestro-f2-signoff
home_path=${HOME:-$(getent passwd "$(id -un)" | cut -d: -f6)}
home_path=$(cd -- "$home_path" && pwd -P)

if [[ -e "$root" || -L "$root" ]]; then
  resolved_root=$(cd -- "$root" 2>/dev/null && pwd -P) || resolved_root=
else
  resolved_root=$(cd -- /tmp && pwd -P)/maestro-f2-signoff
fi
if [[ "$resolved_root" == / || "$resolved_root" == "$home_path" || "$resolved_root" == "$repo_root" ]]; then
  printf 'Refusing unsafe sign-off root: %s\n' "$resolved_root" >&2
  exit 1
fi

marker="$root/.f2-lease-signoff-marker"
if [[ -e "$root" || -L "$root" ]]; then
  if [[ ! -d "$root" || ! -f "$marker" ]]; then
    printf 'Refusing existing unmarked sign-off root: %s\n' "$root" >&2
    exit 1
  fi
  if [[ "$(cat -- "$marker")" != 'f2-lease-signoff-v1' ]]; then
    printf 'Refusing sign-off root with an invalid marker: %s\n' "$root" >&2
    exit 1
  fi
  if $reset; then
    rm -rf -- "$root"
  fi
elif $reset; then
  :
fi

mkdir -p -- "$root/checkout/.maestro" "$root/home/.maestro"
chmod 0700 "$root/home/.maestro"
printf 'f2-lease-signoff-v1\n' > "$marker"

cat > "$root/checkout/.maestro/config.yml" <<'YAML'
version: 1
multiplexer: none
tiers:
  - name: signoff
    runtime: codex
    models: [gpt-6-luna]
    context: 200000
    price: {input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125}
workflow:
  setup_command: sleep 120
roles:
  docs:
    description: Sign-off documentation worker
    access: docs
    default_tier: signoff
    prompt: Complete the requested sign-off task.
  merge-queue:
    default_tier: signoff
    models: [signoff]
YAML

printf 'Maestro F2 sign-off checkout\n' > "$root/checkout/README.md"
if [[ ! -d "$root/checkout/.git" ]]; then
  git -C "$root/checkout" init -q
fi

printf 'Checkout: %s/checkout\n' "$root"
printf 'MAESTRO_HOME: %s/home\n' "$root"
printf 'S20/S23: unset MAESTRO_LEASE_CAPACITY\n'
printf 'S21: export MAESTRO_LEASE_CAPACITY=1000 in every dispatcher and waiter shell\n'
printf "S23: taskset -c 0 maestro dispatch docs --setup --detach --brief-text 'lease signoff'\n"
printf 'If taskset is unavailable, mark S23 Unverified.\n'
