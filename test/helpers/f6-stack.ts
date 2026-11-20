/**
 * F6 test fixtures must keep three things in agreement: the stack boundary's derived prefix
 * trees (what `derivePrefixTrees`/`mergeStack` compute before merging), the tested tree
 * `resolve` stores on the classify/confirm memo row (derived the same way, before dispatch,
 * never a qa output), and the post-merge main tree `mergeStack` compares against that derived
 * prefix. This fixture derives all three from one formula so a test cannot script them out of
 * step with each other (controller fix-round-2 decision B, F6 #245), while letting a sign-off
 * frame pin a specific entry's derived tree to an approved mockup literal (fix-round-3 item 3):
 * `entryTreeOverrides` replaces the formula's output for that one entry everywhere (apply, the
 * post-merge main tree, and so the memo's tested tree), so the three stay in step with each
 * other and with the mockup.
 */
export function f6DerivedTree(base: string, ids: readonly number[]): string {
  return `tree:${base}:${ids.join(",")}`;
}

export type F6MergeOutcome = { merge_sha: string; treeOverride?: string };

/**
 * `mergeOverrides` is shared by reference so a test can set a pr's outcome (e.g. a deliberately
 * wrong `treeOverride` to force a `confirmed_mismatch`) any time before that pr merges, including
 * after this boundary is created. A pr with no override merges cleanly with a derived `sha-<pr>`.
 * `entryTreeOverrides` (keyed by entry id, not pr) replaces what `apply` derives for that entry —
 * and so what a clean merge of it lands as — with an exact literal; it is a different kind of
 * override than `mergeOverrides.treeOverride`, which deliberately disagrees with what `apply`
 * already derived to force a mismatch. `initialMain` seeds the fake main tree at the batch's
 * base, since the shared merge loop's external-move check compares `mainTree()` to that base
 * before the first member ever merges.
 */
export function createF6StackBoundary(
  initialMain: string,
  mergeOverrides: Map<number, F6MergeOutcome> = new Map(),
  entryTreeOverrides: Map<number, string> = new Map(),
) {
  const mergeOf = (pr: number): F6MergeOutcome => mergeOverrides.get(pr) ?? { merge_sha: `sha-${pr}` };
  let resetBase: string | undefined;
  let appliedIds: number[] = [];
  let mergedIds: number[] = [];
  let currentMain: string = initialMain;
  const stackCalls: Array<{ op: "reset" | "apply"; entryId?: number }> = [];
  const merges: Array<{ pr: number; merged: boolean; tree?: string }> = [];
  const heads = new Map<number, { sha: string; tree: string }>();

  function derivedOrOverridden(ids: readonly number[]): string {
    const lastId = ids.at(-1);
    const override = lastId === undefined ? undefined : entryTreeOverrides.get(lastId);
    return override ?? f6DerivedTree(resetBase!, ids);
  }

  const stack = {
    mainTree: () => currentMain,
    prepareStack() { /* no-op fake */ },
    ownerDirty: () => ({ dirty: false, paths: [] }),
    resetStack(_batchId: number, _path: string, baseTree: string) {
      stackCalls.push({ op: "reset" });
      resetBase = baseTree;
      appliedIds = [];
      mergedIds = [];
    },
    apply(entry: { id: number }) {
      stackCalls.push({ op: "apply", entryId: entry.id });
      appliedIds.push(entry.id);
      return { class: "clean" as const, paths: [], tree: derivedOrOverridden(appliedIds) };
    },
    removeStack() { /* no-op fake */ },
  };

  async function prMerge(member: { id: number; pr: number }) {
    mergedIds.push(member.id);
    const outcome = mergeOf(member.pr);
    const tree = outcome.treeOverride ?? derivedOrOverridden(mergedIds);
    currentMain = tree;
    merges.push({ pr: member.pr, merged: true, tree });
    return { pr: member.pr, kind: "backend" as const, url: "", head: "head", mergeable: true, merged: true, gates: [], merge_sha: outcome.merge_sha };
  }

  /**
   * A git/GitHub-free head recorder+validator: `pushAndRecord` records exactly what it is
   * given, `validateHead` checks the recorded head against the entry's current `expected_tree`
   * (the durable column, same contract F5's existing fixtures already validate against), and
   * `headOf` reads the same map. Architecture: mergeStack pushes a missing or changed head
   * before merging, so this fake must actually record instead of throwing "unused".
   */
  function createHeadManifest() {
    return {
      async pushAndRecord(batch: { members: readonly { entry_id: number; expected_tree?: string }[] }, member: { id: number }, survivorIndex: number) {
        const tree = batch.members.find(m => m.entry_id === member.id)?.expected_tree ?? derivedOrOverridden([...mergedIds, member.id]);
        heads.set(member.id, { sha: `head-${member.id}-${survivorIndex}`, tree });
      },
      validateHead(batch: { members: readonly { entry_id: number; expected_tree?: string }[] }, member: { id: number }) {
        const tree = batch.members.find(m => m.entry_id === member.id)?.expected_tree;
        const head = heads.get(member.id);
        if (tree !== undefined && (!head || head.tree !== tree)) throw new Error("head drift");
      },
      headOf: (entryId: number) => heads.get(entryId),
    };
  }

  return {
    stack,
    mainTree: stack.mainTree,
    prMerge,
    stackCalls,
    merges,
    headManifest: createHeadManifest(),
    /** The tree `resolve` would derive and store as `tested_tree` for `ids` on the base this boundary was last reset to. */
    derivedTree: (ids: readonly number[]) => derivedOrOverridden(ids),
  };
}
