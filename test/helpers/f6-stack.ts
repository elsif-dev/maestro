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
  // Mirrors production's first-parent history: a previously published tree stays a valid
  // qa-only base even after main moves past it.
  const knownBases = new Set<string>([initialMain]);
  const stackCalls: Array<{ op: "reset" | "apply" | "checkout"; entryId?: number }> = [];
  const merges: Array<{ pr: number; merged: boolean; tree?: string }> = [];
  const heads = new Map<number, { sha: string; tree: string }>();

  function derivedOrOverridden(ids: readonly number[]): string {
    const lastId = ids.at(-1);
    const override = lastId === undefined ? undefined : entryTreeOverrides.get(lastId);
    return override ?? f6DerivedTree(resetBase!, ids);
  }

  // Starts prepared at the batch base, the same point `buildStack` leaves for `resolve`.
  // `resetStack` accepts only that base. `reprepareStack` moves it when main is already there.
  let preparedBase: string | undefined = initialMain;

  const stack = {
    mainTree: () => currentMain,
    prepareStack(batchId: number, _path: string, _baseTree: string) {
      if (preparedBase !== undefined) throw new Error(`stack for batch ${batchId} already exists`);
    },
    ownerDirty: () => ({ dirty: false, paths: [] }),
    reprepareStack(batchId: number, _path: string, baseTree: string) {
      if (preparedBase === undefined) throw new Error(`stack for batch ${batchId} is not prepared at this base`);
      if (baseTree === preparedBase) return;
      if (!knownBases.has(baseTree)) throw new Error("main tree changed before stacking");
      preparedBase = baseTree;
    },
    preparedBaseCommit(batchId: number) {
      if (preparedBase === undefined) throw new Error(`stack for batch ${batchId} is not prepared at this base`);
      return preparedBase;
    },
    resetStack(batchId: number, _path: string, baseTree: string) {
      if (baseTree !== preparedBase) throw new Error(`stack for batch ${batchId} is not prepared at this base`);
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
    checkoutTree(_batchId: number, _path: string, tree: string) {
      stackCalls.push({ op: "checkout" });
      resetBase = tree;
      appliedIds = [];
      mergedIds = [];
    },
  };

  async function prMerge(member: { id: number; pr: number }) {
    mergedIds.push(member.id);
    const outcome = mergeOf(member.pr);
    const tree = outcome.treeOverride ?? derivedOrOverridden(mergedIds);
    currentMain = tree;
    knownBases.add(tree);
    merges.push({ pr: member.pr, merged: true, tree });
    return { pr: member.pr, kind: "backend" as const, url: "", head: "head", mergeable: true, merged: true, gates: [], merge_sha: outcome.merge_sha };
  }

  /**
   * A git/GitHub-free head recorder. `mergeStack` passes the derived prefix as `expectedTree`
   * and validates that, not the stored full-batch `expected_tree` column. A missing head or a
   * head whose tree is not that prefix is drift.
   */
  function createHeadManifest() {
    return {
      async pushAndRecord(
        batch: { members: readonly { entry_id: number; expected_tree?: string }[] },
        member: { id: number },
        survivorIndex: number,
        _path?: string,
        _baseCommit?: string,
        _env?: Record<string, string>,
        expectedTree?: string,
      ) {
        const tree = expectedTree?.trim()
          || batch.members.find(m => m.entry_id === member.id)?.expected_tree
          || derivedOrOverridden([...mergedIds, member.id]);
        heads.set(member.id, { sha: `head-${member.id}-${survivorIndex}`, tree });
      },
      validateHead(
        batch: { members: readonly { entry_id: number; expected_tree?: string }[] },
        member: { id: number },
        expectedTree?: string,
      ) {
        const tree = expectedTree?.trim() || batch.members.find(m => m.entry_id === member.id)?.expected_tree;
        const head = heads.get(member.id);
        if (!tree || !head || head.tree !== tree) throw new Error("head drift");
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
    /** Simulate an earlier member's merge advancing main to a published prefix tree. */
    advanceMain: (tree: string) => { currentMain = tree; knownBases.add(tree); },
    headManifest: createHeadManifest(),
    /** The tree `resolve` would derive and store as `tested_tree` for `ids` on the base this boundary was last reset to. */
    derivedTree: (ids: readonly number[]) => derivedOrOverridden(ids),
  };
}
