import { z } from "zod";

const portSchema = z.number().int().min(1).max(65535);

export const StackRecipeSchema = z.object({
  start: z.string().refine((value) => value.trim().length > 0),
  stop: z.string().optional(),
  health: z.string().optional(),
  ports: z.array(portSchema).default([]),
  width: z.number().int().positive(),
  rss_bytes: z.number().int().positive(),
});
export type StackRecipe = z.infer<typeof StackRecipeSchema>;

const servicePathSchema = z.string().regex(/^services\/(?!\.git$)(?!\.{1,2}$)[^/\\]+$/);
const WorkspaceServiceEntrySchema = z.union([
  z.string(),
  z.object({ path: servicePathSchema, recipe: StackRecipeSchema }),
]);

export const WorkspaceConfigSchema = z.object({
  services: z.array(WorkspaceServiceEntrySchema), // relative paths, in confirmed order
  docs_home: z.string(),
  stack_idle_timeout: z.number().int().positive().optional(),
  controller_cap: z.number().int().positive().default(5),
});

export function servicePathOf(entry: z.infer<typeof WorkspaceServiceEntrySchema>): string {
  return typeof entry === "string" ? entry : entry.path;
}

export function recipeOf(entry: z.infer<typeof WorkspaceServiceEntrySchema>): StackRecipe | undefined {
  if (typeof entry === "string") return undefined;
  const parsed = StackRecipeSchema.safeParse(entry.recipe);
  return parsed.success ? parsed.data : undefined;
}

export const WorkspacePlanSchema = z.object({
  services: z.array(z.object({ path: servicePathSchema, include: z.boolean(), recipe: StackRecipeSchema.optional() })), // user-confirmed/edited membership + order
  docsHome: z.string(),
  stackIdleTimeout: z.number().int().positive().optional(),
  controllerCap: z.number().int().positive().optional(), // default 5, applied by commit()
}).superRefine((plan, ctx) => {
  const seen = new Set<string>();
  for (const [index, service] of plan.services.entries()) {
    if (seen.has(service.path)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate service path "${service.path}" in services[]`,
        path: ["services", index, "path"],
      });
    }
    seen.add(service.path);
  }
});

export function parseExistingServiceEntries(raw: unknown[]): { paths: string[]; confirmedRecipes: Record<string, StackRecipe> } | undefined {
  const paths: string[] = [];
  const confirmedRecipes: Record<string, StackRecipe> = {};
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry === "string") {
      paths.push(entry);
      seen.add(entry);
      continue;
    }
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const prototype = Object.getPrototypeOf(entry);
    if (prototype !== Object.prototype && prototype !== null) return undefined;
    const candidate = entry as { path?: unknown; recipe?: unknown };
    const pathResult = servicePathSchema.safeParse(candidate.path);
    if (!pathResult.success) return undefined;
    const path = pathResult.data;
    paths.push(path);
    if (seen.has(path)) continue;
    seen.add(path);
    const recipeResult = StackRecipeSchema.safeParse(candidate.recipe);
    if (recipeResult.success && !Object.hasOwn(confirmedRecipes, path)) confirmedRecipes[path] = recipeResult.data;
  }
  return { paths, confirmedRecipes };
}
