import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initRepo } from "./git.ts";
import { CONFIG } from "./project.ts";
import { tempDir } from "./tmp.ts";

export type DependencyEdge = {
  from: string;
  to: string;
  kind: "package" | "openapi";
  file: string;
};

export type ServiceRecipe = {
  dockerCompose?: { file: string; service: string; ports: string[]; services: { name: string; image: string; health: string }[] };
  composeDecoy?: { file: string; service: string; port: string; health: string };
  procfile?: { file: string; processes: Record<string, string> };
  packageJson?: { file: string; scripts: Record<string, string> };
  configPorts?: { file: string; services: Record<string, number> };
  makefile?: { file: string; targets: string[] };
};

export type WorkspaceFixture = {
  root: string;
  workspace: string;
  servicesDir: string;
  services: Record<"api" | "web" | "shared" | "worker", string>;
  nonGitDir: string;
  cloneUrl: string;
  cloneName: "billing";
  configured: string[];
  unconfigured: string[];
  edges: DependencyEdge[];
  /** A providers-first order consistent with `edges`. Any topological order of `edges` is equally valid. */
  order: string[];
  recipes: Record<"api" | "web" | "worker", ServiceRecipe>;
  portBranches: { service: "api"; branches: string[] };
  collision: { service: "web"; branch: string };
  git(cwd: string, ...args: string[]): string;
};

function makeGit(home: string): (cwd: string, ...args: string[]) => string {
  return (cwd, ...args) =>
    execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      encoding: "utf8",
      env: {
        // A minimal env: no inherited GIT_DIR/GIT_WORK_TREE or user config can leak in.
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        LANG: "C.UTF-8",
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "file",
      },
    }).trim();
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** `git init` on `main`, with detached auto-maintenance off like `initRepo` (#75). */
function initMain(git: ReturnType<typeof makeGit>, dir: string): void {
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "maintenance.auto", "false");
}

function initAndCommit(git: ReturnType<typeof makeGit>, dir: string): void {
  mkdirSync(dir, { recursive: true });
  initMain(git, dir);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
}

/** Builds a fresh multi-repo workspace under one temp root: a workspace repo with a planted
 * `services/` tree (configured and unconfigured service repos, a non-git directory, and a
 * branch collision/port-uniqueness fixture), plus a bare remote outside `services/` for
 * clone-by-URL. Nothing here does detection; it only plants a layout and describes what was
 * planted, so later tests can assert against known values. */
export function makeWorkspaceFixture(opts?: { name?: string }): WorkspaceFixture {
  const name = opts?.name ?? "acme";
  const root = tempDir("maestro-workspace-fixture-");
  const gitHome = join(root, ".git-home");
  mkdirSync(gitHome, { recursive: true });
  const git = makeGit(gitHome);

  const workspace = join(root, `${name}-workspace`);
  const servicesDir = join(workspace, "services");
  mkdirSync(servicesDir, { recursive: true });
  initMain(git, workspace);
  writeFileSync(join(workspace, "README.md"), `# ${name} workspace\n`);
  writeFileSync(join(workspace, ".gitignore"), "services/\n");
  git(workspace, "add", "-A");
  git(workspace, "commit", "-q", "-m", "init");

  const apiDir = join(servicesDir, "api");
  mkdirSync(join(apiDir, ".maestro"), { recursive: true });
  writeFileSync(join(apiDir, ".maestro", "config.yml"), `${CONFIG}\nservices:\n  fixture-extra: 4200\n`);
  writeFileSync(join(apiDir, "openapi.yaml"), [
    "openapi: 3.0.0",
    "info:",
    `  title: ${name} API`,
    "  version: 1.0.0",
    "paths: {}",
    "",
  ].join("\n"));
  const apiPorts = ["3000:3000", "4100:4100"];
  writeFileSync(join(apiDir, "docker-compose.yml"), [
    "services:",
    "  api:",
    "    image: node:20",
    "    ports:",
    `      - "${apiPorts[0]}"`,
    "    healthcheck:",
    '      test: ["CMD-SHELL", "true"]',
    "  sidecar:",
    "    image: busybox",
    "    ports:",
    `      - "${apiPorts[1]}"`,
    "    healthcheck:",
    '      test: ["CMD", "false"]',
    "",
  ].join("\n"));
  writeFileSync(join(apiDir, "compose.yml"), 'services:\n  decoy:\n    image: busybox\n    ports:\n      - "3999:3999"\n    healthcheck:\n      test: ["CMD", "decoy-health"]\n');
  const apiScripts = { start: "node index.js", stop: "node scripts/stop.js" };
  writeJson(join(apiDir, "package.json"), { name: `@${name}/api`, version: "0.0.0", scripts: apiScripts });
  initAndCommit(git, apiDir);
  git(apiDir, "branch", "feature/ports-a");
  git(apiDir, "branch", "feature/ports-b");

  const webDir = join(servicesDir, "web");
  mkdirSync(join(webDir, ".maestro"), { recursive: true });
  writeFileSync(join(webDir, ".maestro", "config.yml"), CONFIG);
  const webScripts = { dev: "vite", start: "node server.js", stop: "node scripts/stop.js" };
  writeJson(join(webDir, "package.json"), {
    name: `@${name}/web`,
    version: "0.0.0",
    dependencies: { [`@${name}/shared`]: "0.0.0" },
    scripts: webScripts,
    // Convention: a service's `package.json.openapi` field names the OpenAPI spec of the
    // provider it is a client of, relative to the service's own directory.
    openapi: "../api/openapi.yaml",
  });
  const webProcesses = { web: "npm start" };
  writeFileSync(join(webDir, "Procfile"), "web: npm start\n");
  initAndCommit(git, webDir);
  const collisionBranch = "project/checkout-v2";
  git(webDir, "branch", collisionBranch);

  const sharedDir = join(servicesDir, "shared");
  mkdirSync(sharedDir, { recursive: true });
  writeJson(join(sharedDir, "package.json"), { name: `@${name}/shared`, version: "0.0.0" });
  initAndCommit(git, sharedDir);

  const workerDir = join(servicesDir, "worker");
  mkdirSync(workerDir, { recursive: true });
  writeJson(join(workerDir, "package.json"), {
    name: `@${name}/worker`,
    version: "0.0.0",
    dependencies: { [`@${name}/shared`]: "0.0.0" },
  });
  const workerProcesses = { worker: "node worker.js" };
  writeFileSync(join(workerDir, "Procfile"), "worker: node worker.js\n");
  writeFileSync(join(workerDir, "Makefile"), "start:\n\t@true\nstop:\n\t@true\nhealth:\n\t@true\n");
  initAndCommit(git, workerDir);

  const nonGitDir = join(servicesDir, "notes");
  mkdirSync(nonGitDir, { recursive: true });
  writeFileSync(join(nonGitDir, "README.md"), "# Notes\n\nNot a git repository; detection must ignore it.\n");

  const remotesDir = join(root, "remotes");
  mkdirSync(remotesDir, { recursive: true });
  const bareDir = join(remotesDir, "billing.git");
  initRepo(bareDir, { bare: true });
  const billingSrc = join(remotesDir, "billing-src");
  mkdirSync(billingSrc, { recursive: true });
  writeJson(join(billingSrc, "package.json"), { name: `@${name}/billing`, version: "0.0.0" });
  initAndCommit(git, billingSrc);
  git(billingSrc, "push", "-q", bareDir, "HEAD:refs/heads/main");
  git(bareDir, "symbolic-ref", "HEAD", "refs/heads/main");

  return {
    root,
    workspace,
    servicesDir,
    services: { api: apiDir, web: webDir, shared: sharedDir, worker: workerDir },
    nonGitDir,
    cloneUrl: bareDir,
    cloneName: "billing",
    configured: ["api", "web"],
    unconfigured: ["shared", "worker"],
    edges: [
      { from: "web", to: "shared", kind: "package", file: join(webDir, "package.json") },
      { from: "worker", to: "shared", kind: "package", file: join(workerDir, "package.json") },
      { from: "web", to: "api", kind: "openapi", file: join(webDir, "package.json") },
    ],
    order: ["shared", "api", "web", "worker"],
    recipes: {
      api: {
        dockerCompose: { file: join(apiDir, "docker-compose.yml"), service: "api", ports: apiPorts, services: [
          { name: "api", image: "node:20", health: "true" },
          { name: "sidecar", image: "busybox", health: "false" },
        ] },
        composeDecoy: { file: join(apiDir, "compose.yml"), service: "decoy", port: "3999:3999", health: "decoy-health" },
        configPorts: { file: join(apiDir, ".maestro", "config.yml"), services: { "fixture-extra": 4200 } },
        packageJson: { file: join(apiDir, "package.json"), scripts: apiScripts },
      },
      web: {
        procfile: { file: join(webDir, "Procfile"), processes: webProcesses },
        packageJson: { file: join(webDir, "package.json"), scripts: webScripts },
      },
      worker: {
        procfile: { file: join(workerDir, "Procfile"), processes: workerProcesses },
        makefile: { file: join(workerDir, "Makefile"), targets: ["start", "stop", "health"] },
      },
    },
    portBranches: { service: "api", branches: ["feature/ports-a", "feature/ports-b"] },
    collision: { service: "web", branch: collisionBranch },
    git,
  };
}
