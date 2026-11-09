#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf 'Usage: bash %s [--reset] --profile immediate|queued|max-wait\n' "$0" >&2
}

reset=false
profile=
while (($#)); do
  case "$1" in
    --reset)
      $reset && { usage; exit 2; }
      reset=true
      shift
      ;;
    --profile)
      (($# >= 2)) || { usage; exit 2; }
      [[ -z "$profile" ]] || { usage; exit 2; }
      profile=$2
      shift 2
      ;;
    *)
      usage
      exit 2
      ;;
  esac
done

case "$profile" in
  immediate|queued|max-wait) ;;
  *) usage; exit 2 ;;
esac

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
repo_root=$(git -C "$script_dir" rev-parse --show-toplevel)
repo_root=$(cd -- "$repo_root" && pwd -P)
tmp_root=${TMPDIR:-/tmp}
root="$tmp_root/maestro-f1-lease-signoff"
mkdir -p -- "$tmp_root"
tmp_root=$(cd -- "$tmp_root" && pwd -P)
root="$tmp_root/maestro-f1-lease-signoff"
if [[ -e "$root" ]]; then
  resolved_root=$(cd -- "$root" 2>/dev/null && pwd -P) || resolved_root=
else
  resolved_root="$root"
fi
home_path=${HOME:-$(getent passwd "$(id -un)" | cut -d: -f6)}
home_path=$(cd -- "$home_path" && pwd -P)

if [[ "$resolved_root" == / || "$resolved_root" == "$home_path" || "$resolved_root" == "$repo_root" ||
      "$home_path/" == "$resolved_root/"* || "$repo_root/" == "$resolved_root/"* ]]; then
  printf 'Refusing unsafe sign-off root: %s\n' "$resolved_root" >&2
  exit 1
fi

marker="$root/.f1-lease-signoff-marker"
if [[ -e "$root" || -L "$root" ]]; then
  if [[ ! -d "$root" || ! -f "$marker" ]]; then
    printf 'Refusing existing unmarked sign-off root: %s\n' "$root" >&2
    exit 1
  fi
  if [[ "$(cat -- "$marker")" != 'f1-lease-signoff-v1' ]]; then
    printf 'Refusing sign-off root with an invalid marker: %s\n' "$root" >&2
    exit 1
  fi
  if $reset; then
    rm -rf -- "$root"
  fi
fi

mkdir -p -- "$root/home" "$root/checkout/.maestro" "$root/bin"
printf 'f1-lease-signoff-v1\n' > "$marker"

cat > "$root/checkout/.maestro/config.yml" <<'YAML'
version: 1
reference_tier: signoff
multiplexer: none
default_timeout_min: 5
tiers:
  - name: signoff
    runtime: codex
    models: [gpt-6-luna]
    context: 200000
    price: {input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125}
workflow:
  setup_command: sleep 120
roles:
  merge-queue:
    default_tier: signoff
    models: [signoff]
YAML

if [[ "$profile" == max-wait ]]; then
  printf 'lease_max_wait_s: 5\n' > "$root/checkout/.maestro/config.local.yml"
else
  rm -f -- "$root/checkout/.maestro/config.local.yml"
fi

printf '%s\n' "$root" > "$root/checkout/README.md"
if [[ ! -d "$root/checkout/.git" ]]; then
  git -C "$root/checkout" init -q
fi

cat > "$root/bin/maestro" <<EOF
#!/usr/bin/env bash
exec node $(printf '%q' "$repo_root/src/cli/bin.ts") "\$@"
EOF
chmod +x "$root/bin/maestro"

{
  printf 'export MAESTRO_HOME=%q\n' "$root/home"
  printf 'export PATH=%q:"$PATH"\n' "$root/bin"
  if [[ "$profile" == immediate ]]; then
    printf 'unset MAESTRO_LEASE_CAPACITY\n'
  else
    printf 'export MAESTRO_LEASE_CAPACITY=1\n'
  fi
} > "$root/env.sh"

printf 'Checkout: %s/checkout\n' "$root"
printf 'MAESTRO_HOME: %s/home\n' "$root"
printf 'Profile: %s\n' "$profile"
