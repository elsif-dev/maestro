import { frame } from "../inbox/framing.ts";
import type { Task, TaskDep, TaskTree, TaskState } from "../store/store.ts";

export type TaskNode = Task & { ready: boolean; blocked_by: string[]; mine?: boolean; children: TaskNode[] };

export function nest(tasks: Task[], deps: TaskDep[], viewer?: string): TaskNode[] {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const nodes = new Map<string, TaskNode>(tasks.map(task => [task.id, {
    ...task,
    ready: false,
    blocked_by: deps.filter(dep => dep.task_id === task.id && byId.get(dep.depends_on)?.state !== "done")
      .map(dep => dep.depends_on),
    ...(viewer === undefined ? {} : { mine: task.assignee === viewer }),
    children: [],
  }]));
  const roots: TaskNode[] = [];
  for (const task of tasks) {
    const node = nodes.get(task.id)!;
    const parent = task.parent_id === undefined ? undefined : nodes.get(task.parent_id);
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const byPosition = (a: TaskNode, b: TaskNode): number => a.position - b.position;
  function finish(siblings: TaskNode[]): void {
    siblings.sort(byPosition);
    for (const node of siblings) {
      finish(node.children);
      node.ready = node.state === "open" && node.assignee === undefined && node.blocked_by.length === 0
        && node.children.every(child => child.state !== "open" && child.state !== "in_progress");
    }
  }
  finish(roots);
  return roots;
}

export function walk(nodes: TaskNode[]): TaskNode[] {
  return [...nodes].sort((a, b) => a.position - b.position)
    .flatMap(node => [node, ...walk(node.children)]);
}

export function wouldCycle(deps: TaskDep[], taskId: string, dependsOn: string[]): boolean {
  const edges = new Map<string, string[]>();
  for (const dep of deps) {
    const targets = edges.get(dep.task_id) ?? [];
    targets.push(dep.depends_on);
    edges.set(dep.task_id, targets);
  }
  const seen = new Set<string>();
  const pending = [...dependsOn];
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (id === taskId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    pending.push(...(edges.get(id) ?? []));
  }
  return false;
}

export function present(nodes: TaskNode[]): TaskNode[] {
  return nodes.map(node => ({
    ...node,
    title: node.created_by === "controller" ? node.title : frame({ id: node.id, kind: "task", from: node.created_by, body: node.title }),
    body: node.body === undefined || node.created_by === "controller" ? node.body
      : frame({ id: node.id, kind: "task", from: node.created_by, body: node.body }),
    note: node.note === undefined || node.note_by === undefined || node.note_by === "controller" ? node.note
      : frame({ id: node.id, kind: "task", from: node.note_by, body: node.note }),
    children: present(node.children),
  }));
}

const mark: Record<TaskState, string> = {
  open: "[ ]", in_progress: "[~]", done: "[x]", failed: "[!]", cancelled: "[-]",
};

export function renderChecklist(tree: TaskTree, nodes: TaskNode[], roleOf: (runId: string) => string | undefined): string {
  const lines = [`${tree.title} (${tree.id})${tree.closed_at === undefined ? "" : " [closed]"}`];
  function render(siblings: TaskNode[], depth: number): void {
    for (const node of siblings) {
      const role = node.assignee === undefined ? undefined : roleOf(node.assignee);
      const assignment = node.assignee === undefined ? "" : ` @${node.assignee}${role === undefined ? "" : ` (${role})`}`;
      const blocked = node.blocked_by.length === 0 ? "" : ` (blocked by ${node.blocked_by.join(", ")})`;
      lines.push(`${"  ".repeat(depth)}${mark[node.state]} ${node.id} ${node.title}${assignment}${blocked}`);
      render(node.children, depth + 1);
    }
  }
  render(nodes, 0);
  return lines.join("\n");
}
