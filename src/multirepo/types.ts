import type { StackRecipe } from "./schema.ts";
import type { StackRecipeProposal } from "./recipe.ts";

export type DetectedService = {
  path: string; // relative to workspace main checkout, e.g. "services/api"
  configured: boolean; // has .maestro/config.yml
  proposedRecipe?: StackRecipeProposal;
  confirmedRecipe?: StackRecipe;
};

export type DependencyEdge = {
  from: string; // consumer's path
  to: string; // provider's path
  kind: "package" | "openapi";
  reason: string; // full-sentence fragment: which file, which field, what it said
};

export type DetectResult = {
  services: DetectedService[]; // every git repo directly under services/, non-git children skipped
  skipped: string[]; // non-git children of services/, e.g. ["services/notes"]
  edges: DependencyEdge[]; // every inferred edge, with its reason; the basis for order() and for cycle's narrative
  order: string[]; // proposed order, by path, from order()
  cycle: string[]; // non-empty only when order() found a cycle; these paths are appended alphabetically
  docsHome: string; // proposed docs home, absolute path; "<workspace>/docs" by default
  stackIdleTimeout?: number; // carried over from an existing workspace.yml, else absent
  controllerCap: number; // carried over from an existing workspace.yml, else the schema default (5)
  diff?: { added: string[]; removed: string[]; unchanged: string[] }; // present only when workspace.yml already existed
  orderConflicts: OrderConflict[]; // fresh edges dropped because they contradicted the prior confirmed order; [] when none
};

export type OrderConflict = {
  from: string; // the dropped edge's consumer
  to: string; // the dropped edge's provider
  reason: string; // human-readable explanation of why the edge was dropped
};

export type WorkspacePlan = {
  services: { path: string; include: boolean; recipe?: StackRecipe }[]; // user-confirmed/edited membership + order (array order = plan order)
  docsHome: string; // absolute or workspace-relative; validated by commit()
  stackIdleTimeout?: number;
  controllerCap?: number; // default 5
};

export type CommitResult = {
  workspaceYmlPath: string;
  commitSha: string;
  linked: string[]; // service paths that got (or already had) a current link file
  gitignoreChanges: { repo: string; line: string; added: boolean }[]; // added: false means the line was already present; repo is the workspace repo or a service path
  excluded: { path: string; reason: "declined" | "removed" | "not a git checkout" }[];
  unlinked: string[]; // stale link files removed this run
  warnings: string[]; // human-readable notices, e.g. a removed link file that was tracked in the service repo
};
