#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo_root="$(git -C "$script_dir" rev-parse --show-toplevel)"
task_rel='.maestro/docs/features/tasks/T9910-f10-ux-approval-demo'
ux_rel='.maestro/docs/ux/f10-ux-approval-demo'
task_path="$repo_root/$task_rel"
ux_path="$repo_root/$ux_rel"

for path in \
  "$repo_root/.maestro" "$repo_root/.maestro/docs" \
  "$repo_root/.maestro/docs/features" "$repo_root/.maestro/docs/features/tasks" \
  "$task_path" "$repo_root/.maestro/docs/ux" "$ux_path"; do
  if [[ -L "$path" ]]; then
    printf 'Refusing unsafe sign-off seed path (symlink): %s\n' "$path" >&2
    exit 1
  fi
done

for pair in "$task_path:$task_rel" "$ux_path:$ux_rel"; do
  target_path="${pair%%:*}"
  relative_path="${pair#*:}"
  target="$(realpath -m -- "$target_path")"
  if [[ "$target" != "$repo_root/$relative_path" ]]; then
    printf 'Refusing unsafe sign-off seed target: %s\n' "$target_path" >&2
    exit 1
  fi
  if [[ -e "$target_path" && ! -d "$target_path" ]]; then
    printf 'Refusing unsafe sign-off seed target (not a directory): %s\n' "$target_path" >&2
    exit 1
  fi
done

if [[ "${1:-}" == '--reset' ]]; then
  if [[ $# -ne 1 ]]; then
    printf 'Usage: %s [--reset]\n' "$0" >&2
    exit 2
  fi
  rm -rf -- "$task_path" "$ux_path"
  exit 0
fi
if [[ $# -ne 0 ]]; then
  printf 'Usage: %s [--reset]\n' "$0" >&2
  exit 2
fi

seed_mockups() {
  local target="$1"
  mkdir -p -- "$target/mockups/nested" "$target/versions/v1"
  cat > "$target/mockups/index.html" <<'HTML'
<!doctype html><html lang="en"><meta charset="utf-8"><title>F10 sign-off</title><body><main><h1>F10 hybrid review</h1><p>Top-level HTML renderable.</p></main></body></html>
HTML
  cat > "$target/mockups/nested/details.htm" <<'HTML'
<!doctype html><html lang="en"><meta charset="utf-8"><title>Nested details</title><body><main><h1>Nested HTML review</h1></main></body></html>
HTML
  printf '\033[1;31merror: payment declined\033[0m\nretry with another card\n' > "$target/mockups/nested/error.ansi"
  printf 'error: missing optional field\n<details> stays text\n' > "$target/mockups/nested/error.txt"
  printf 'body { color: hotpink; }\n' > "$target/mockups/style.css"
  printf 'fixture logo asset, intentionally not renderable\n' > "$target/mockups/logo.png"
  cp -- "$target/mockups/index.html" "$target/versions/v1/index.html"
}

rm -rf -- "$task_path" "$ux_path"
mkdir -p -- "$task_path" "$ux_path"
seed_mockups "$task_path"
seed_mockups "$ux_path"
cat > "$ux_path/ux.md" <<'UX'
**Status:** Approved
**Review:** f10-ux-approval-demo

## Flows

1. Review the nested hybrid UI and terminal error frames.

## Screens and states

- mockups/index.html
- mockups/nested/details.htm
- mockups/nested/error.ansi
- mockups/nested/error.txt

## Accessibility

Links identify files by name and terminal text remains readable.
UX
printf '*\n' > "$task_path/.gitignore"
printf '*\n' > "$ux_path/.gitignore"
