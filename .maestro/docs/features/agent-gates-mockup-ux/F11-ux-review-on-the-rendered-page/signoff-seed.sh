#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo_root="$(git -C "$script_dir" rev-parse --show-toplevel)"
target_path="$repo_root/.maestro/docs/ux/f11-rendered-review"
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
mkdir -p -- "$target/mockups/errors" "$target/mockups/nested"
cat > "$target/ux.md" <<'EOF'
**Status:** Draft
**Review:** f11-rendered-review
**Source:** F11 rendered UX sign-off fixture

## Flows

1. Review the checkout screen and CLI output/error states.

## Screens and states

- mockups/checkout.html
- mockups/output.txt
- mockups/errors/failure.ansi
- mockups/nested/confirmation.htm

## Accessibility

Review both light and dark appearance and keyboard access.

## Changes from current app

This fixture shows a hybrid UI and CLI review.

## Revisions

- Seeded for F11 sign-off.
EOF
cat > "$target/mockups/checkout.html" <<'EOF'
<!doctype html><html lang="en"><meta charset="utf-8"><title>Checkout</title><main><h1>Checkout</h1><p>Review your order</p><button>Place order</button></main></html>
EOF
cat > "$target/mockups/output.txt" <<'EOF'
$ maestro checkout
Order ready: #F11-104
Total: $42.00
EOF
cat > "$target/mockups/errors/failure.ansi" <<'EOF'
\x1b[1;31merror: payment declined\x1b[0m
Try another payment method.
EOF
printf '%s\n' '<!doctype html><html lang="en"><meta charset="utf-8"><title>Confirmation</title><main><h1>Order confirmed</h1></main></html>' > "$target/mockups/nested/confirmation.htm"
printf '%s\n' '/* Nonrenderable asset: must not appear in the page listing. */' > "$target/mockups/style.css"
printf '*\n' > "$target/.gitignore"
