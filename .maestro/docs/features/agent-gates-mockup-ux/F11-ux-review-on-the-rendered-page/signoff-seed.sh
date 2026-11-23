#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo_root="$(git -C "$script_dir" rev-parse --show-toplevel)"
git_common="$(git -C "$repo_root" rev-parse --path-format=absolute --git-common-dir)"
state_file="$git_common/f11-signoff-seed-worktree"
slug="f11-rendered-review"
marker=".f11-signoff-seed-worktree"
marker_token="f11-signoff-seed throwaway worktree"

usage() {
  printf 'Usage: %s [--settle-copy|--reset]\n' "$0" >&2
}

refuse_reset() {
  printf 'Refusing F11 seed reset: %s\n' "$1" >&2
  exit 1
}

# Only ever remove a detached worktree that this script recorded and marked.
remove_throwaway() {
  [[ -f "$state_file" ]] || return 0
  local recorded physical current_root top common
  IFS= read -r recorded < "$state_file" || true
  if [[ -z "$recorded" ]]; then
    rm -f -- "$state_file"
    return 0
  fi
  if [[ ! -d "$recorded" ]]; then
    # The directory is already gone; forget the stale record without touching anything else.
    git -C "$repo_root" worktree prune >/dev/null 2>&1 || true
    rm -f -- "$state_file"
    return 0
  fi
  physical="$(cd -- "$recorded" && pwd -P)"
  current_root="$(cd -- "$repo_root" && pwd -P)"
  [[ -f "$physical/$marker" ]] || refuse_reset "no seed marker in $physical"
  [[ "$(cat -- "$physical/$marker")" == "$marker_token" ]] || refuse_reset "unexpected seed marker in $physical"
  [[ "$physical" != "$current_root" ]] || refuse_reset "recorded path is the current checkout"
  top="$(git -C "$physical" rev-parse --show-toplevel 2>/dev/null || true)"
  [[ "$top" == "$physical" ]] || refuse_reset "$physical is not a worktree root"
  common="$(git -C "$physical" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  [[ "$common" == "$git_common" ]] || refuse_reset "$physical is not a worktree of this repository"
  if git -C "$physical" symbolic-ref -q HEAD >/dev/null 2>&1; then
    refuse_reset "$physical is not a detached worktree"
  fi
  git -C "$repo_root" worktree remove --force "$physical"
  git -C "$repo_root" worktree prune
  rm -f -- "$state_file"
}

if [[ $# -gt 1 || ( $# -eq 1 && "$1" != "--reset" && "$1" != "--settle-copy" ) ]]; then
  usage
  exit 2
fi

safe_target() {
  local root="$1" target_path="$1/.maestro/docs/ux/$slug" target path
  target="$(realpath -m -- "$target_path")"
  for path in "$root/.maestro" "$root/.maestro/docs" "$root/.maestro/docs/ux" "$target_path"; do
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
  printf '%s\n' "$target"
}

seed_fixture() {
  local target="$1" ignored="$2"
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
  printf '\033[1;31merror: payment declined\033[0m\nTry another payment method.\n' > "$target/mockups/errors/failure.ansi"
  printf '%s\n' '<!doctype html><html lang="en"><meta charset="utf-8"><title>Confirmation</title><main><h1>Order confirmed</h1></main></html>' > "$target/mockups/nested/confirmation.htm"
  printf '%s\n' '/* Nonrenderable asset: must not appear in the page listing. */' > "$target/mockups/style.css"
  if [[ "$ignored" == true ]]; then
    printf '*\n' > "$target/.gitignore"
  fi
}

if [[ "${1:-}" == "--reset" ]]; then
  target="$(safe_target "$repo_root")"
  remove_throwaway
  rm -rf -- "$target"
  exit 0
fi

if [[ $# -eq 0 ]]; then
  target="$(safe_target "$repo_root")"
  seed_fixture "$target" true
  printf 'Seeded F11 UX review: %s\n' "$target"
  printf "Review on this worktree's configured serve at /ux/%s/\n" "$slug"
  printf 'To exercise approve -> settle -> check, run: bash %q --settle-copy\n' "$0"
  exit 0
fi

remove_throwaway
dir="$(mktemp -d "${TMPDIR:-/tmp}/maestro-f11-signoff-XXXXXX")"
throwaway="$(cd -- "$dir" && pwd -P)"
git -C "$repo_root" worktree add --detach --quiet "$throwaway" HEAD
printf '%s\n' "$marker_token" > "$throwaway/$marker"
printf '%s\n' "$throwaway" > "$state_file"
target="$(safe_target "$throwaway")"
seed_fixture "$target" false

printf 'Seeded F11 UX review in throwaway worktree: %s\n' "$throwaway"
printf 'Manual review (run every command from the throwaway worktree):\n'
printf '  cd %q\n' "$throwaway"
printf '  node src/cli/bin.ts serve --foreground\n'
printf 'In another pane in that same worktree, run:\n'
printf '  cd %q\n' "$throwaway"
printf '  node src/cli/bin.ts open --kind ux --ref %s\n' "$slug"
printf 'Use the URL printed by open (it ends in /ux/%s/); approve in your pane. Then run:\n' "$slug"
printf '  node src/cli/bin.ts ux settle %s\n' "$slug"
printf '  node src/cli/bin.ts ux check %s\n' "$slug"
printf 'Expect: settled: settled. For drift, edit .maestro/docs/ux/%s/mockups/output.txt and rerun ux check (expect changed).\n' "$slug"
printf 'Stop the foreground serve with Ctrl-C, then reset from the original checkout:\n'
printf 'Reset: bash %q --reset\n' "$0"
printf 'Controller MCP tools must not be used for this fixture; open_page/ux_settle/ux_check target the controller checkout.\n'
