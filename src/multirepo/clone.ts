import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { gitAsync } from "../worktree/worktree.ts";
import { ensureGitignored } from "./gitignore.ts";

function deriveName(url: string): string {
  const stripped = url.replace(/\/+$/, "");
  // scp-like form (e.g. "git@host:repo.git") has no "/" at all; basename() would
  // return the whole string, so take the part after the last ":" instead.
  const base = stripped.includes("/") ? basename(stripped) : stripped.includes(":") ? stripped.slice(stripped.lastIndexOf(":") + 1) : stripped;
  return base.endsWith(".git") ? base.slice(0, -".git".length) : base;
}

function isValidServiceName(name: string): boolean {
  return name !== "" && name !== "." && name !== ".." && name !== ".git" && !name.includes("/") && !name.includes("\\");
}

/** Clones `url` into `<workspaceRoot>/services/<name>` and gitignores `services/` in the workspace repo. */
export async function clone(workspaceRoot: string, url: string, name: string | undefined, env: Record<string, string>): Promise<{ path: string }> {
  const serviceName = name ?? deriveName(url);
  if (!isValidServiceName(serviceName)) {
    throw new Error(`invalid service name: ${JSON.stringify(serviceName)}`);
  }
  const servicesDir = join(workspaceRoot, "services");
  if (existsSync(servicesDir)) {
    if (lstatSync(servicesDir).isSymbolicLink()) {
      throw new Error(`Refusing a symbolic link services directory: ${servicesDir}`);
    }
    const realServicesDir = realpathSync(servicesDir);
    const expectedServicesDir = join(realpathSync(workspaceRoot), "services");
    if (realServicesDir !== expectedServicesDir) {
      throw new Error(`Refusing a symbolic link services directory: ${servicesDir}`);
    }
  }

  const destination = join(servicesDir, serviceName);
  if (existsSync(destination)) {
    throw new Error(`destination already exists: ${destination}`);
  }
  await gitAsync(workspaceRoot, env, "clone", url, destination);
  ensureGitignored(workspaceRoot, "services/");
  return { path: destination };
}
