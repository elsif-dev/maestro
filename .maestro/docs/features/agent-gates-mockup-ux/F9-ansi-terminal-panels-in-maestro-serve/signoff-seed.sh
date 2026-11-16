#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo_root="$(git -C "$script_dir" rev-parse --show-toplevel)"
target_path="$repo_root/.maestro/docs/ux/f9-terminal-demo"
target="$(realpath -m -- "$target_path")"

for path in "$repo_root/.maestro" "$repo_root/.maestro/docs" "$repo_root/.maestro/docs/ux" "$target_path"; do
  if [[ -L "$path" ]]; then
    printf 'Refusing unsafe ux seed path (symlink): %s\n' "$path" >&2
    exit 1
  fi
done

if [[ "$target" != "$target_path" ]]; then
  printf 'Refusing unsafe ux seed target: %s\n' "$target" >&2
  exit 1
fi

if [[ -e "$target_path" && ! -d "$target_path" ]]; then
  printf 'Refusing unsafe ux seed target (not a directory): %s\n' "$target_path" >&2
  exit 1
fi

if [[ "${1:-}" == "--reset" ]]; then
  if [[ $# -ne 1 ]]; then
    printf 'Usage: %s [--reset]\n' "$0" >&2
    exit 2
  fi
  rm -rf -- "$target"
  exit 0
fi

if [[ $# -ne 0 ]]; then
  printf 'Usage: %s [--reset]\n' "$0" >&2
  exit 2
fi

rm -rf -- "$target"
mkdir -p -- "$target/mockups" "$target/versions/v0" "$target/reference"
printf '%s\n' '<!doctype html><html><body><main>Checkout review mockup</main></body></html>' > "$target/mockups/checkout.html"
cp -- "$script_dir/mockups/plain.txt" "$target/mockups/plain.txt"
cp -- "$script_dir/mockups/colour.ansi" "$target/mockups/colour.ansi"
cp -- "$script_dir/mockups/colour.ansi" "$target/versions/v0/colour.ansi"
printf '%s' 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/eioAAAAASUVORK5CYII=' | base64 --decode > "$target/reference/shot.png"
cat > "$target/ux.md" <<'EOF'
**Status:** Approved
**Review:** f9-terminal-demo
**Source:** F9 ANSI terminal panels in maestro serve sign-off seed

## Flows

1. Review the checkout mockup and terminal frames in light and dark schemes.

## Screens and states

- mockups/checkout.html
- mockups/plain.txt
- mockups/colour.ansi

## Accessibility

The frames retain readable contrast and keyboard-accessible terminal content.

## Changes from current app

The review includes plain text and ANSI terminal frames.

## Revisions

- Seeded for F9 sign-off.
EOF
printf '*\n' > "$target/.gitignore"
