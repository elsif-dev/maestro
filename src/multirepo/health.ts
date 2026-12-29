import type { StackRecipe } from "./schema.ts";

export type HealthCheckExec = (command: string, cwd: string) => { ok: boolean };

export function stackRunning(recipe: StackRecipe, serviceDir: string, exec: HealthCheckExec): "running" | "not-running" | "unknown" {
  if (recipe.health === undefined) return "unknown";
  return exec(recipe.health, serviceDir).ok ? "running" : "not-running";
}
