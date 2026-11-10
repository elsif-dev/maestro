export const DEFAULT_LEASE_WIDTH = 1;
export const DEFAULT_LEASE_RSS_BYTES = 0;

export type SizeReader = {
  widthFor(checkout: string, command: string): number | undefined;
  rssBytesFor(checkout: string, command: string): number | undefined;
};

export function sizeExplicit(command: string, checkout: string, reader: SizeReader): {
  width: number;
  rssBytes: number;
  commands: [{ kind: "explicit"; command: string }];
} {
  const normalized = command.trim().replace(/\s+/g, " ");
  if (normalized.length === 0) {
    throw new Error("empty command");
  }

  return {
    width: reader.widthFor(checkout, normalized) ?? DEFAULT_LEASE_WIDTH,
    rssBytes: reader.rssBytesFor(checkout, normalized) ?? DEFAULT_LEASE_RSS_BYTES,
    commands: [{ kind: "explicit", command: normalized }],
  };
}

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
