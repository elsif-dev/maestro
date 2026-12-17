import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function linkPath(mainCheckout: string): string {
  return join(mainCheckout, ".maestro", "workspace.link");
}

/** Returns the trimmed workspace main checkout path recorded in `mainCheckout`'s link file, or `undefined` when absent. */
export function readWorkspaceLink(mainCheckout: string): string | undefined {
  const path = linkPath(mainCheckout);
  if (!existsSync(path)) return undefined;
  return readFileSync(path, "utf8").trim();
}

/** Writes `serviceMainCheckout`'s one-line link file pointing at `workspaceMainCheckout`. */
export function writeWorkspaceLink(serviceMainCheckout: string, workspaceMainCheckout: string): void {
  const path = linkPath(serviceMainCheckout);
  mkdirSync(join(serviceMainCheckout, ".maestro"), { recursive: true });
  writeFileSync(path, `${workspaceMainCheckout}\n`);
}

/** Removes `serviceMainCheckout`'s link file; a no-op when it does not already exist. */
export function removeWorkspaceLink(serviceMainCheckout: string): void {
  rmSync(linkPath(serviceMainCheckout), { force: true });
}
