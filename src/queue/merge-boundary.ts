import { fetchOrigin, git } from "../worktree/worktree.ts";
import type { CreateMergeBoundary } from "./boundaries.ts";

export const createMergeBoundary: CreateMergeBoundary = deps => ({
  mainTree() {
    fetchOrigin(deps.repo, deps.env, deps.mainRef);
    const tree = git(deps.repo, deps.env, "rev-parse", "--verify", `origin/${deps.mainRef}^{tree}`);
    if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new Error("git returned no main tree");
    return tree;
  },
  prMerge(member) {
    return deps.prMerge(member);
  },
});
