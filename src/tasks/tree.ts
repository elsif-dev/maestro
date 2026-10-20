import { randomBytes } from "node:crypto";
import { storeBody, type Who } from "../inbox/inbox.ts";
import type { Store, Task, TaskDep, TaskTree } from "../store/store.ts";
import { nest, present, wouldCycle, type TaskNode } from "./view.ts";

export class TaskError extends Error {}

export type Item = { key?: string; title: string; body?: string; depends_on?: string[]; children?: Item[] };
export type TreeView = { tree: { id: string; title: string; issue_ref?: string; closed: boolean }; tasks: TaskNode[] };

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
      throw new TaskError(who.kind === "worker" ? "tasks: no task tree for this run" : "tasks: dependencies must be in the same tree");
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

export function readTree(store: Store, who: Who, treeId: string): TreeView {
  const id = treeOf(store, who, treeId);
  const tree = getTree(store, id);
  return { tree: { id, title: tree.title, issue_ref: tree.issue_ref, closed: tree.closed_at !== undefined },
    tasks: present(nest(store.tasks.list(id), store.tasks.deps(id), who.kind === "worker" ? who.runId : undefined)) };
}

export function listTrees(store: Store, all: boolean): TaskTree[] {
  return store.tasks.listTrees(all ? {} : { open: true });
}
