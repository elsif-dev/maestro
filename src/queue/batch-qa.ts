export const SETUP_FILES: readonly string[] = [
  "mix.lock",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Gemfile.lock",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
  "go.sum",
  "mix.exs",
  "package.json",
  "Gemfile",
  "Cargo.toml",
  "pyproject.toml",
  "go.mod",
];

const setupFiles = new Set(SETUP_FILES);

export function batchSetupNeeded(paths: readonly string[]): boolean {
  return paths.some(path => setupFiles.has(path.slice(path.lastIndexOf("/") + 1)));
}
