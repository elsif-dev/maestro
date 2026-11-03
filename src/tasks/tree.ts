import { randomBytes } from "node:crypto";
import { storeBody, type Who } from "../inbox/inbox.ts";
import { frame } from "../inbox/framing.ts";
import type { RunStatus, Store, Task, TaskDep, TaskEvent, TaskState, TaskTree } from "../store/store.ts";
import { nest, present, walk, wouldCycle, type TaskNode } from "./view.ts";

export class TaskError extends Error {}

export type Item = { key?: string; title: string; body?: string; depends_on?: string[]; children?: Item[] };
export type TreeView = { tree: { id: string; title: string; issue_ref?: string; closed: boolean }; tasks: TaskNode[] };
export type TaskPatch = { title?: string; body?: string; state?: TaskState; assignee?: string | null;
  parent_id?: string | null; depends_on?: string[]; note?: string; unassign?: true };

const terminal = (state: TaskState): boolean => state === "done" || state === "failed" || state === "cancelled";

function autoClose(store: Store, treeId: string, now: number): void {
  const roots = store.tasks.list(treeId).filter(task => task.parent_id === undefined);
  if (roots.length > 0 && roots.every(task => terminal(task.state)) &&
      store.tasks.casTree(treeId, { closed_at: undefined }, { closed_at: now })) {
    store.tasks.appendEvent({ tree_id: treeId, actor: "maestro", kind: "tree_closed", at: now });
  }
}

function id(prefix: "tt" | "t"): string {
  return `${prefix}_${randomBytes(4).toString("hex")}`;
}

export function treeOf(store: Store, who: Who, treeId?: string): string {
  if (who.kind === "controller") {
    if (treeId === undefined) throw new TaskError("tasks: no tree specified");
    return treeId;
  }
  const own = store.getRun(who.runId)?.task_tree;
  if (own === undefined || (treeId !== undefined && treeId !== own)) {
    throw new TaskError("tasks: no task tree for this run");
  }
  return own;
}

function getTree(store: Store, treeId: string): TaskTree {
  const tree = store.tasks.getTree(treeId);
  if (!tree) throw new TaskError(`tasks: unknown tree ${treeId}`);
  return tree;
}

function openTree(store: Store, treeId: string): TaskTree {
  const tree = getTree(store, treeId);
  if (tree.closed_at !== undefined) throw new TaskError(`tasks: tree ${treeId} is closed`);
  return tree;
}

export function createTree(
  store: Store, input: { title: string; issue_ref?: string; worktree?: string; tasks?: Item[] },
  now: number, runsDir: string,
): { id: string; keys: Record<string, string> } {
  return store.tx(() => {
    const treeId = id("tt");
    const keys = Object.create(null) as Record<string, string>;
    const items: Array<{ item: Item; id: string; parent_id?: string; position: number }> = [];
    function collect(siblings: Item[], parent_id?: string): void {
      siblings.forEach((item, position) => {
        const taskId = id("t");
        if (item.key !== undefined) {
          if (Object.hasOwn(keys, item.key)) throw new TaskError(`tasks: duplicate key ${item.key}`);
          keys[item.key] = taskId;
        }
        items.push({ item, id: taskId, parent_id, position });
        collect(item.children ?? [], taskId);
      });
    }
    collect(input.tasks ?? []);
    const deps: TaskDep[] = [];
    for (const entry of items) {
      for (const key of entry.item.depends_on ?? []) {
        if (!Object.hasOwn(keys, key)) throw new TaskError(`tasks: unknown dependency key ${key}`);
        deps.push({ task_id: entry.id, depends_on: keys[key]! });
      }
    }
    for (const entry of items) {
      if (wouldCycle(deps.filter(dep => dep.task_id !== entry.id), entry.id,
        deps.filter(dep => dep.task_id === entry.id).map(dep => dep.depends_on))) {
        throw new TaskError("tasks: dependency would create a cycle");
      }
    }
    store.tasks.insertTree({ id: treeId, title: input.title, issue_ref: input.issue_ref,
      worktree: input.worktree, created_at: now });
    for (const entry of items) {
      const body = entry.item.body === undefined ? {} : storeBody(entry.id, entry.item.body, runsDir);
      store.tasks.insert({ id: entry.id, tree_id: treeId, parent_id: entry.parent_id, title: entry.item.title,
        ...body, state: "open", created_by: "controller", position: entry.position, created_at: now, updated_at: now });
      store.tasks.appendEvent({ tree_id: treeId, task_id: entry.id, actor: "controller", kind: "created", at: now });
    }
    for (const entry of items) {
      store.tasks.setDeps(entry.id, deps.filter(dep => dep.task_id === entry.id).map(dep => dep.depends_on));
    }
    return { id: treeId, keys };
  });
}

export function addTask(
  store: Store, who: Who,
  input: { tree_id: string; parent_id?: string; title: string; body?: string; depends_on?: string[]; assign_self?: boolean },
  now: number, runsDir: string,
): { id: string } {
  return store.tx(() => {
    const treeId = treeOf(store, who, input.tree_id);
    openTree(store, treeId);
    const parent = input.parent_id === undefined ? undefined : store.tasks.get(input.parent_id);
    if (input.parent_id !== undefined && !parent) throw new TaskError(`tasks: unknown task ${input.parent_id}`);
    if (parent && parent.tree_id !== treeId) {
      throw new TaskError(who.kind === "worker" ? "tasks: no task tree for this run" : "tasks: parent must be in the same tree");
    }
    if (who.kind === "worker" && !parent) throw new TaskError("tasks: worker must provide a parent task");
    if (who.kind === "worker" && parent!.assignee !== who.runId && parent!.created_by !== who.runId) {
      throw new TaskError(`tasks: task ${parent!.id} is not yours`);
    }
    const siblings = store.tasks.list(treeId).filter(task => task.parent_id === input.parent_id);
    const dependsOn = input.depends_on ?? [];
    for (const depId of dependsOn) {
      const dep = store.tasks.get(depId);
      if (!dep) throw new TaskError(`tasks: unknown task ${depId}`);
      if (dep.tree_id !== treeId) throw new TaskError("tasks: dependencies must be in the same tree");
      if (who.kind === "worker" && dep.parent_id !== input.parent_id) {
        throw new TaskError(`tasks: task ${depId} is not yours`);
      }
    }
    const taskId = id("t");
    if (wouldCycle(store.tasks.deps(treeId), taskId, dependsOn)) {
      throw new TaskError("tasks: dependency would create a cycle");
    }
    const body = input.body === undefined ? {} : storeBody(taskId, input.body, runsDir);
    const task: Task = { id: taskId, tree_id: treeId, parent_id: input.parent_id, title: input.title,
      ...body, state: "open", created_by: who.kind === "controller" ? "controller" : who.runId,
      assignee: who.kind === "worker" && input.assign_self !== false ? who.runId : undefined,
      position: Math.max(-1, ...siblings.map(sibling => sibling.position)) + 1, created_at: now, updated_at: now };
    store.tasks.insert(task);
    store.tasks.setDeps(taskId, dependsOn);
    store.tasks.appendEvent({ tree_id: treeId, task_id: taskId, actor: task.created_by, kind: "created", at: now });
    return { id: taskId };
  });
}

export function updateTask(store: Store, who: Who, id: string, patch: TaskPatch, now: number, runsDir: string): Task {
  return store.tx(() => {
    const task = store.tasks.get(id);
    if (!task) throw new TaskError(`tasks: unknown task ${id}`);
    treeOf(store, who, task.tree_id);
    const tree = getTree(store, task.tree_id);
    const reopening = who.kind === "controller" && patch.state === "open" && task.state !== "open";
    if (tree.closed_at !== undefined && !reopening) throw new TaskError(`tasks: tree ${tree.id} is closed`);

    if (who.kind === "worker") {
      if (task.assignee !== who.runId || patch.title !== undefined || patch.body !== undefined ||
          patch.assignee !== undefined || patch.parent_id !== undefined || patch.depends_on !== undefined) {
        throw new TaskError(`tasks: task ${id} is not yours`);
      }
      if (patch.unassign && (task.state !== "open" || (patch.state !== undefined && patch.state !== "open"))) {
        throw new TaskError(`tasks: cannot move ${id} from ${task.state} to ${patch.state ?? "open"}`);
      }
      if (patch.state !== undefined && patch.state !== task.state && !(
        (task.state === "open" && ["in_progress", "done", "failed"].includes(patch.state)) ||
        (task.state === "in_progress" && ["done", "failed"].includes(patch.state))
      )) throw new TaskError(`tasks: cannot move ${id} from ${task.state} to ${patch.state}`);
    }

    const set: Parameters<Store["tasks"]["cas"]>[2] = { updated_at: now };
    if (patch.title !== undefined) set.title = patch.title;
    if (patch.body !== undefined) {
      const body = storeBody(id, patch.body, runsDir);
      Object.assign(set, { ...body, body_path: body.body_path ?? null });
    }
    if (patch.state !== undefined) set.state = patch.state;
    if (patch.assignee !== undefined) set.assignee = patch.assignee;
    else if (who.kind === "controller" && patch.state === "open") set.assignee = null;
    if (patch.unassign) set.assignee = null;
    if (patch.note !== undefined) { set.note = patch.note; set.note_by = who.kind === "controller" ? "controller" : who.runId; }
    if (patch.parent_id !== undefined) {
      if (patch.parent_id !== null) {
        const parent = store.tasks.get(patch.parent_id);
        if (!parent) throw new TaskError(`tasks: unknown task ${patch.parent_id}`);
        if (parent.tree_id !== task.tree_id) throw new TaskError("tasks: parent must be in the same tree");
        let ancestor: Task | undefined = parent;
        while (ancestor) {
          if (ancestor.id === id) throw new TaskError("tasks: dependency would create a cycle");
          ancestor = ancestor.parent_id === undefined ? undefined : store.tasks.get(ancestor.parent_id);
        }
      }
      set.parent_id = patch.parent_id;
      if (patch.parent_id !== task.parent_id) {
        const siblings = store.tasks.list(task.tree_id).filter(sibling => sibling.parent_id === (patch.parent_id ?? undefined) && sibling.id !== id);
        set.position = Math.max(-1, ...siblings.map(sibling => sibling.position)) + 1;
      }
    }
    if (patch.depends_on !== undefined) {
      for (const depId of patch.depends_on) {
        const dep = store.tasks.get(depId);
        if (!dep) throw new TaskError(`tasks: unknown task ${depId}`);
        if (dep.tree_id !== task.tree_id) throw new TaskError("tasks: dependencies must be in the same tree");
      }
      if (wouldCycle(store.tasks.deps(task.tree_id).filter(dep => dep.task_id !== id), id, patch.depends_on)) {
        throw new TaskError("tasks: dependency would create a cycle");
      }
    }

    store.tasks.cas(id, {}, set);
    if (patch.depends_on !== undefined) store.tasks.setDeps(id, patch.depends_on);
    if (reopening) store.tasks.casTree(tree.id, { closed_at: tree.closed_at }, { closed_at: null });
    const actor = who.kind === "controller" ? "controller" : who.runId;
    const changedState = patch.state !== undefined && patch.state !== task.state;
    const edited = patch.title !== undefined || patch.body !== undefined || patch.assignee !== undefined ||
      patch.parent_id !== undefined || patch.depends_on !== undefined || patch.unassign;
    if (changedState || patch.note !== undefined || edited) {
      store.tasks.appendEvent({ tree_id: tree.id, task_id: id, actor,
        kind: changedState ? "state" : patch.note !== undefined ? "note" : "edited",
        ...(changedState ? { from_state: task.state, to_state: patch.state } : {}), note: patch.note, at: now });
    }
    if (changedState) autoClose(store, tree.id, now);
    return store.tasks.get(id)!;
  });
}

export function claimTask(store: Store, who: Who & { kind: "worker" }, id: string | undefined, now: number): Task | { status: "none_ready" } {
  return store.tx(() => {
    const treeId = treeOf(store, who);
    openTree(store, treeId);
    const nodes = walk(nest(store.tasks.list(treeId), store.tasks.deps(treeId)));
    if (id !== undefined && !nodes.some(node => node.id === id)) {
      const task = store.tasks.get(id);
      if (task && task.tree_id !== treeId) throw new TaskError("tasks: no task tree for this run");
      throw new TaskError(`tasks: unknown task ${id}`);
    }
    for (const node of nodes) {
      if (id !== undefined && node.id !== id) continue;
      if (node.ready && store.tasks.cas(node.id, { state: "open", assignee: undefined },
        { state: "in_progress", assignee: who.runId, updated_at: now })) {
        store.tasks.appendEvent({ tree_id: treeId, task_id: node.id, actor: who.runId, kind: "claimed",
          run_id: who.runId, from_state: "open", to_state: "in_progress", at: now });
        return store.tasks.get(node.id)!;
      }
    }
    if (id !== undefined) throw new TaskError(`tasks: task ${id} is not ready`);
    return { status: "none_ready" };
  });
}

/** Bind an explicitly chosen open task while the new run is inserted. */
export function validateTask(store: Store, taskId: string): Task {
  const task = store.tasks.get(taskId);
  if (!task) throw new TaskError(`tasks: unknown task ${taskId}`);
  openTree(store, task.tree_id);
  if (task.state !== "open" || task.assignee !== undefined) throw new TaskError(`tasks: task ${taskId} is not ready`);
  return task;
}

export function bindTask(store: Store, taskId: string, runId: string, now: number): { tree_id: string; task: Task } {
  return store.tx(() => {
    const task = validateTask(store, taskId);
    if (!store.tasks.cas(taskId, { state: "open", assignee: undefined },
      { state: "in_progress", assignee: runId, updated_at: now })) {
      throw new TaskError(`tasks: task ${taskId} is not ready`);
    }
    store.tasks.appendEvent({ tree_id: task.tree_id, task_id: taskId, actor: "controller", kind: "claimed",
      run_id: runId, from_state: "open", to_state: "in_progress", at: now });
    return { tree_id: task.tree_id, task: store.tasks.get(taskId)! };
  });
}

/** Reclaim only tasks whose most recent event is the parent's release. */
export function rebindTasks(store: Store, parentId: string, childId: string, now: number): string[] {
  return store.tx(() => {
    const treeId = store.getRun(parentId)?.task_tree;
    if (treeId === undefined) return [];
    const latest = new Map<string, TaskEvent>();
    for (const event of store.tasks.events({ treeIds: [treeId], afterSeq: 0 })) {
      if (event.task_id !== undefined) latest.set(event.task_id, event);
    }
    const rebound: string[] = [];
    for (const task of store.tasks.list(treeId)) {
      const event = latest.get(task.id);
      if (event?.kind !== "released" || event.run_id !== parentId) continue;
      const where = task.state === "open" && task.assignee === undefined
        ? { state: "open" as const, assignee: undefined }
        : task.state === "failed" && task.assignee === parentId
          ? { state: "failed" as const, assignee: parentId } : undefined;
      if (!where || !store.tasks.cas(task.id, where,
        { state: "in_progress", assignee: childId, updated_at: now })) continue;
      store.tasks.appendEvent({ tree_id: treeId, task_id: task.id, run_id: childId, actor: "maestro", kind: "rebound",
        from_state: task.state, to_state: "in_progress", at: now });
      rebound.push(task.id);
    }
    if (rebound.length > 0) {
      const tree = store.tasks.getTree(treeId);
      if (tree?.closed_at !== undefined) store.tasks.casTree(treeId, { closed_at: tree.closed_at }, { closed_at: null });
    }
    return rebound;
  });
}

export function closeTree(store: Store, treeId: string, now: number): void {
  store.tx(() => {
    getTree(store, treeId);
    if (store.tasks.casTree(treeId, { closed_at: undefined }, { closed_at: now })) {
      store.tasks.appendEvent({ tree_id: treeId, actor: "controller", kind: "tree_closed", at: now });
    }
  });
}

export function releaseTasks(store: Store, runId: string, status: RunStatus, now: number): void {
  store.tx(() => {
    const treeId = store.getRun(runId)?.task_tree;
    if (treeId === undefined) return;
    let changedState = false;
    for (const task of store.tasks.list(treeId)) {
      if (task.assignee !== runId || (task.state !== "open" && task.state !== "in_progress")) continue;
      const state = task.state === "in_progress" ? (status === "done" ? "open" : "failed") : "open";
      const note = task.state === "in_progress"
        ? status === "done" ? `run ${runId} finished without marking this task` : `run ${runId} ended: ${status}`
        : undefined;
      store.tasks.cas(task.id, { state: task.state, assignee: runId }, {
        state, ...(state === "open" ? { assignee: null } : {}), updated_at: now,
      });
      store.tasks.appendEvent({ tree_id: treeId, task_id: task.id, run_id: runId, actor: "maestro", kind: "released",
        from_state: task.state, to_state: state, note, at: now });
      if (state !== task.state) changedState = true;
    }
    if (changedState) autoClose(store, treeId, now);
  });
}

export const WAKING = (event: TaskEvent): boolean =>
  (event.kind === "state" && (event.to_state === "done" || event.to_state === "failed")) ||
  event.kind === "released" || event.kind === "tree_closed";

export function taskEvents(store: Store, treeIds: string[], consumer: string, advance: boolean): TaskEvent[] {
  const read = (write: boolean): TaskEvent[] => {
    const events = [...new Set(treeIds)].flatMap(treeId => {
      const visible = store.tasks.events({ treeIds: [treeId], afterSeq: store.tasks.cursor(`${consumer}:${treeId}`) })
        .filter(event => event.actor !== "controller");
      if (write && visible.length > 0) store.tasks.setCursor(`${consumer}:${treeId}`, visible.at(-1)!.seq);
      return visible;
    }).sort((a, b) => a.seq - b.seq)
      .map(event => event.note === undefined ? event : {
        ...event, note: frame({ id: `e${event.seq}`, kind: "task", from: event.actor, body: event.note! }),
      });
    return events;
  };
  // Peek without BEGIN IMMEDIATE (wait polls this every tick); lock only to advance a cursor (#137).
  const peek = read(false);
  return advance && peek.length > 0 ? store.tx(() => read(true)) : peek;
}

export function readTree(store: Store, who: Who, treeId: string): TreeView {
  const id = treeOf(store, who, treeId);
  const tree = getTree(store, id);
  return { tree: { id, title: tree.title, issue_ref: tree.issue_ref, closed: tree.closed_at !== undefined },
    tasks: present(nest(store.tasks.list(id), store.tasks.deps(id), who.kind === "worker" ? who.runId : undefined)) };
}

/** Controller-facing shape shared by the task_update MCP tool and CLI. */
export function presentUpdatedTask(store: Store, id: string): { task: TaskNode } {
  const task = store.tasks.get(id)!;
  const nodes = present(nest(store.tasks.list(task.tree_id), store.tasks.deps(task.tree_id)));
  return { task: walk(nodes).find(node => node.id === id)! };
}

export function listTrees(store: Store, all: boolean): TaskTree[] {
  return store.tasks.listTrees(all ? {} : { open: true });
}
