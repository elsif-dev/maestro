#!/usr/bin/env bash
set -euo pipefail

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

root=/tmp/maestro-f6-signoff
home_path=/tmp/maestro-f6-signoff/home
repo_root=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
repo_root=$(cd -- "$repo_root" && pwd -P)

refuse() {
  printf 'Refusing %s: %s\n' "$1" "$root" >&2
  exit 1
}

check_paths() {
  for path in "$root/home" "$root/checkout-a" "$root/checkout-b" \
    "$root/checkout-a/.maestro" "$root/checkout-b/.maestro" \
    "$root/.f6-lease-signoff-marker" "$root/holder.pid"; do
    [[ -L "$path" ]] && refuse "symlinked path $path"
    if [[ -e "$path" ]]; then
      resolved=$(realpath -e -- "$path")
      case "$resolved" in
        "$root"|"$root"/*) ;;
        *) refuse "path resolves outside sign-off root ($path)" ;;
      esac
    fi
  done
}

if [[ -L "$root" ]]; then
  refuse 'symlinked sign-off root'
fi
if [[ -e "$root" ]]; then
  [[ -d "$root" ]] || refuse 'non-directory sign-off root'
  resolved=$(cd -- "$root" && pwd -P)
  [[ "$resolved" == "$root" && "$resolved" != / && "$resolved" != "$repo_root" ]] || refuse 'unsafe resolved sign-off root'
  marker="$root/.f6-lease-signoff-marker"
  [[ -f "$marker" ]] || refuse 'unmarked sign-off root'
  [[ "$(cat -- "$marker")" == f6-lease-signoff-v1 ]] || refuse 'invalid sign-off marker'
  if $reset; then
    check_paths
    node "$repo_root/scripts/signoff/f6-lease-holder.ts" --stop
    rm -rf -- "$root"
    exit 0
  fi
elif $reset; then
  exit 0
fi

check_paths
mkdir -p -- "$root/home" "$root/checkout-a/.maestro" "$root/checkout-b/.maestro"
chmod 0700 "$root/home"
printf 'f6-lease-signoff-v1\n' > "$root/.f6-lease-signoff-marker"

for checkout in checkout-a checkout-b; do
  dir="$root/$checkout"
  cat > "$dir/.maestro/config.yml" <<'YAML'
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
  printf 'Maestro F6 sign-off %s\n' "$checkout" > "$dir/README.md"
  if [[ ! -d "$dir/.git" ]]; then
    git -C "$dir" init -q
  fi
  git -C "$dir" add README.md .maestro/config.yml
  if ! git -C "$dir" diff --cached --quiet; then
    git -C "$dir" -c user.name='Maestro Sign-off' -c user.email='maestro-signoff@example.invalid' -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -q -m 'Prepare F6 sign-off checkout'
  fi
done

printf 'Root: %s\n' "$root"
printf 'Checkout A: %s/checkout-a\n' "$root"
printf 'Checkout B: %s/checkout-b\n' "$root"
printf 'Export MAESTRO_HOME=%s\n' "$home_path"
printf 'Export MAESTRO_LEASE_CAPACITY=1\n'
