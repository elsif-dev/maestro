import { fetchOriginAsync, git } from "../worktree/worktree.ts";
import type { CreateMergeBoundary } from "./boundaries.ts";

export const createMergeBoundary: CreateMergeBoundary = deps => ({
  refreshMain() {
    return fetchOriginAsync(deps.repo, deps.env, deps.mainRef);
  },
  mainTree() {
    const tree = git(deps.repo, deps.env, "rev-parse", "--verify", `origin/${deps.mainRef}^{tree}`);
    if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new Error("git returned no main tree");
    return tree;
  },
  prMerge(member) {
    return deps.prMerge(member);
  },
});
