import type { CreateHeadManifest } from "./boundaries.ts";
import { pushStackHead, stackCommitAt } from "./stack-git.ts";
import { git } from "../worktree/worktree.ts";

export const createHeadManifest: CreateHeadManifest = ({ store, stack, repo, remoteHead, clock, env }) => {
  const recorded = (batchId: number, entryId: number) => store.mergeQueue.batches.headOf(batchId, entryId);
  return {
    async pushAndRecord(batch, member, survivorIndex, stackPath, baseCommit, gitEnv) {
      if (stack.ownerDirty(member).dirty) throw new Error(`dirty owner worktree for PR #${member.pr}`);
      const current = store.mergeQueue.batches.readOpen({ id: batch.id });
      const row = current?.members.find(item => item.entry_id === member.id && item.removed_at === undefined);
      if (!row?.expected_tree) throw new Error(`missing expected tree for PR #${member.pr}`);
      const source = store.mergeQueue.batches.sourceShaOf(batch.id, member.id);
      if (!source) throw new Error(`missing source SHA for PR #${member.pr}`);
      const expectedHead = store.mergeQueue.batches.pushedShaOf(batch.id, member.id) ?? source;
      const pushed = stackCommitAt(stackPath, baseCommit, survivorIndex, gitEnv);
      const tree = git(stackPath, gitEnv, "rev-parse", "--verify", `${pushed}^{tree}`);
      if (tree !== row.expected_tree) throw new Error(`stack head tree changed for PR #${member.pr}`);
      const local = git(member.worktree, gitEnv, "rev-parse", "--verify", "HEAD");
      if (local !== expectedHead) throw new Error(`local head changed for PR #${member.pr}`);
      const remote = await remoteHead(member.pr);
      if (remote !== expectedHead) throw new Error(`remote head changed for PR #${member.pr}`);
      await pushStackHead(repo, member.branch, pushed, remote, gitEnv);
      git(member.worktree, gitEnv, "reset", "--hard", pushed);
      if (!store.mergeQueue.batches.recordHead(batch.id, member.id, pushed, clock.now())) {
        throw new Error(`could not record pushed head for PR #${member.pr}`);
      }
    },
    async validateHead(batch, member) {
      const current = store.mergeQueue.batches.readOpen({ id: batch.id });
      const row = current?.members.find(item => item.entry_id === member.id && item.removed_at === undefined);
      const sha = recorded(batch.id, member.id);
      if (!sha || !row?.expected_tree || row.head_sha !== sha) throw new Error(`missing recorded head for PR #${member.pr}`);
      const tree = git(member.worktree, env, "rev-parse", "--verify", `${sha}^{tree}`);
      if (tree !== row.expected_tree) throw new Error(`recorded head tree changed for PR #${member.pr}`);
      const local = git(member.worktree, env, "rev-parse", "--verify", "HEAD");
      if (local !== sha) throw new Error(`local head changed for PR #${member.pr}`);
      const remote = await remoteHead(member.pr);
      if (remote !== sha) throw new Error(`remote head changed for PR #${member.pr}`);
    },
    headOf(entryId) {
      for (const batch of store.mergeQueue.batches.listOpen()) {
        const member = batch.members.find(item => item.entry_id === entryId);
        const sha = member && recorded(batch.id, entryId);
        if (sha && member?.expected_tree) return { sha, tree: member.expected_tree };
      }
      return undefined;
    },
  };
};
