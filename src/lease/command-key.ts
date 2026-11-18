const TEST_FILE_SUFFIX = /\.(exs|ts|tsx|js|jsx|py|rb|go)$|_test\.|test_|\.test\./;

function fileLike(word: string): boolean {
  return !word.startsWith("-") && (word.includes("/") || TEST_FILE_SUFFIX.test(word));
}

/** Profile-bucket key only: never use this for lease identity or normalization. */
export function profileKey(command: string): string {
  const normalized = command.trim().replace(/\s+/g, " ");
  const words = normalized.split(" ");
  const matches: number[] = [];
  for (let index = 1; index < words.length; index += 1) {
    if (fileLike(words[index]!)) matches.push(index);
  }
  if (matches.length !== 1) return normalized;
  const position = matches[0]!;
  return [...words.slice(0, position), "<file>", ...words.slice(position + 1)].join(" ");
}
