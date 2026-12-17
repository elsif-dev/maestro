import { z } from "zod";

export const WorkspaceConfigSchema = z.object({
  services: z.array(z.string()), // relative paths, in confirmed order
  docs_home: z.string(),
  stack_idle_timeout: z.number().int().positive().optional(),
  controller_cap: z.number().int().positive().default(5),
});

const servicePathSchema = z.string().regex(/^services\/(?!\.git$)(?!\.{1,2}$)[^/\\]+$/);

export const WorkspacePlanSchema = z.object({
  services: z.array(z.object({ path: servicePathSchema, include: z.boolean() })), // user-confirmed/edited membership + order
  docsHome: z.string(),
  stackIdleTimeout: z.number().int().positive().optional(),
  controllerCap: z.number().int().positive().optional(), // default 5, applied by commit()
});
