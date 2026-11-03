import type { SessionDeps } from "./deps.ts";
import type { Ctx } from "../dispatch/launch.ts";

export async function wrapupPrepare(_deps: SessionDeps, _ctx: Ctx): Promise<any> { throw new Error("not implemented"); }
export async function wrapupFinalize(_deps: SessionDeps, _ctx: Ctx, _o: any): Promise<any> { throw new Error("not implemented"); }
export async function wrapupSummary(_deps: SessionDeps, _ctx: Ctx, _o: any): Promise<any> { throw new Error("not implemented"); }
