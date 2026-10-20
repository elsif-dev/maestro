export function trimLog(text: string): string {
  const lines = text.split("\n");
  if (lines.length <= 400) return text;

  const tailStart = Math.max(0, lines.length - 400);
  const selected = new Set<number>();
  for (let i = 0; i < tailStart; i++) {
    if (/error|fail|✗|Error:/i.test(lines[i]!)) selected.add(i);
  }
  for (let i = tailStart; i < lines.length; i++) selected.add(i);
  const ordered = [...selected].sort((a, b) => a - b);
  return ordered.slice(-2000).map((i) => lines[i]!).join("\n");
}
