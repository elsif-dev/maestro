import type { CreateHeadManifest } from "./boundaries.ts";
import { pushStackHead, stackCommitAt } from "./stack-git.ts";
import { git } from "../worktree/worktree.ts";

function commitTree(cwd: string, env: Record<string, string>, sha: string): string | undefined {
  try { return git(cwd, env, "rev-parse", "--verify", `${sha}^{tree}`); }
  catch { return undefined; }
}

function firstParentChainHas(cwd: string, env: Record<string, string>, commit: string, ancestor: string): boolean {
  try { return git(cwd, env, "rev-list", "--first-parent", commit).split("\n").includes(ancestor); }
  catch { return false; }
}

export const createHeadManifest: CreateHeadManifest = ({ store, stack, repo, remoteHead, clock, env }) => {
  const recorded = (batchId: number, entryId: number) => store.mergeQueue.batches.headOf(batchId, entryId);
  return {
    async pushAndRecord(batch, member, survivorIndex, stackPath, baseCommit, gitEnv, expectedTree) {
      const commandEnv = gitEnv.PATH ? gitEnv : env;
      if (stack.ownerDirty(member).dirty) throw new Error(`dirty owner worktree for PR #${member.pr}`);
      const current = store.mergeQueue.batches.readOpen({ id: batch.id });
      const row = current?.members.find(item => item.entry_id === member.id && item.removed_at === undefined);
      const expected = expectedTree?.trim() || row?.expected_tree;
      if (!row || !expected) throw new Error(`missing expected tree for PR #${member.pr}`);
      const source = store.mergeQueue.batches.sourceShaOf(batch.id, member.id);
      if (!source) throw new Error(`missing source SHA for PR #${member.pr}`);
      const expectedHead = store.mergeQueue.batches.pushedShaOf(batch.id, member.id) ?? source;
      const pushed = stackCommitAt(stackPath, baseCommit, survivorIndex, commandEnv);
      const tree = git(stackPath, commandEnv, "rev-parse", "--verify", `${pushed}^{tree}`);
      if (tree !== expected) throw new Error(`stack head tree changed for PR #${member.pr}`);
      const adopt = (sha: string) => {
        git(member.worktree, commandEnv, "reset", "--hard", sha);
        if (recorded(batch.id, member.id) === sha) return;
        if (store.mergeQueue.batches.recordHead(batch.id, member.id, sha, clock.now())) return;
        // recordHead inserts only while head_sha is null. Clear the previous head after the
        // remote already has this commit, then record it. A crash between the two is retried
        // by the adopt path above, which does not lease from the old source SHA.
        if (!store.mergeQueue.batches.clearHeads(batch.id, [member.id], clock.now())
          || !store.mergeQueue.batches.recordHead(batch.id, member.id, sha, clock.now())) {
          throw new Error(`could not record pushed head for PR #${member.pr}`);
        }
      };
      const local = git(member.worktree, commandEnv, "rev-parse", "--verify", "HEAD");
      if (local !== expectedHead) {
        // An empty commit on the lease keeps the derived tree but is still owner drift.
        // A crash after reset --hard leaves the owner on the pushed stack commit, whose
        // first parent is the base rather than the previous lease, so that retry may adopt.
        const drifted = commitTree(member.worktree, commandEnv, local) !== expected
          || (local !== pushed && firstParentChainHas(member.worktree, commandEnv, local, expectedHead));
        if (drifted) throw new Error(`local head changed for PR #${member.pr}`);
        const remote = await remoteHead(member.pr);
        const remoteTree = commitTree(repo, commandEnv, remote);
        if (remoteTree !== expected && remote !== local) throw new Error(`remote head changed for PR #${member.pr}`);
        adopt(remoteTree === expected ? remote : local);
        return;
      }
      const remote = await remoteHead(member.pr);
      const remoteTree = commitTree(repo, commandEnv, remote);
      if (remote === pushed || (remoteTree === expected && remote !== expectedHead)) {
        adopt(remote === pushed ? pushed : remote);
        return;
      }
      if (remote !== expectedHead) throw new Error(`remote head changed for PR #${member.pr}`);
      await pushStackHead(repo, member.branch, pushed, remote, commandEnv);
      adopt(pushed);
    },
    async validateHead(batch, member, expectedTree) {
      const current = store.mergeQueue.batches.readOpen({ id: batch.id });
      const row = current?.members.find(item => item.entry_id === member.id && item.removed_at === undefined);
      const sha = recorded(batch.id, member.id);
      const expected = expectedTree?.trim() || row?.expected_tree;
      if (!sha || !expected || row?.head_sha !== sha) throw new Error(`missing recorded head for PR #${member.pr}`);
      const tree = git(member.worktree, env, "rev-parse", "--verify", `${sha}^{tree}`);
      if (tree !== expected) throw new Error(`recorded head tree changed for PR #${member.pr}`);
      const local = git(member.worktree, env, "rev-parse", "--verify", "HEAD");
      if (local !== sha) throw new Error(`local head changed for PR #${member.pr}`);
      const remote = await remoteHead(member.pr);
      if (remote !== sha) throw new Error(`remote head changed for PR #${member.pr}`);
    },
    headOf(entryId) {
      for (const batch of store.mergeQueue.batches.listOpen()) {
        const member = batch.members.find(item => item.entry_id === entryId);
        const sha = member && recorded(batch.id, entryId);
        if (!sha) continue;
        const tree = commitTree(repo, env, sha);
        if (tree) return { sha, tree };
      }
      return undefined;
    },
  };
};
