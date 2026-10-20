import { z } from "zod";
import type { Item } from "./tree.ts";

export const itemSchema: z.ZodType<Item> = z.lazy(() => z.object({
  key: z.string().optional(), title: z.string(), body: z.string().optional(),
  depends_on: z.array(z.string()).optional(), children: z.array(itemSchema).optional(),
}));

export const taskItemsSchema = z.array(itemSchema);
