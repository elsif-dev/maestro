export const DEFAULT_LEASE_WIDTH = 1;
export const DEFAULT_LEASE_RSS_BYTES = 0;

export function sizePrefix(commands: { kind: "setup" | "prepare" | "test"; command: string }[]): {
  width: number;
  rssBytes: number;
  commands: { kind: "setup" | "prepare" | "test"; command: string }[];
} {
  return {
    width: DEFAULT_LEASE_WIDTH,
    rssBytes: DEFAULT_LEASE_RSS_BYTES,
    commands: commands.map((item) => ({ ...item, command: item.command.trim().replace(/\s+/g, " ") })),
  };
}
