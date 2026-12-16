import { z } from "zod";

export const WorkspaceConfigSchema = z.object({
  services: z.array(z.string()), // relative paths, in confirmed order
  docs_home: z.string(),
  stack_idle_timeout: z.number().int().positive().optional(),
  controller_cap: z.number().int().positive().default(5),
});
