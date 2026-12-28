import type { Migration } from "../store/migrations.ts";

export const workspaceMigrations: Migration[] = [{
  id: "ws-2026-12-16-initial",
  sql: `
-- Project registry: one row per project start_work creates (F4).
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  branch TEXT NOT NULL UNIQUE,
  services TEXT NOT NULL,
  dependency_order TEXT,
  contract_path TEXT,
  landing_cursor TEXT,
  archive_state TEXT NOT NULL DEFAULT 'active' CHECK (archive_state IN ('active', 'archived')),
  branch_collision TEXT,
  worktree TEXT,
  lead_session TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE admission_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  checkout TEXT NOT NULL,
  role TEXT NOT NULL,
  project_id TEXT REFERENCES projects (id),
  state TEXT NOT NULL CHECK (state IN ('queued', 'granted', 'released')),
  requested_at INTEGER NOT NULL,
  granted_at INTEGER,
  released_at INTEGER,
  version INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX admission_queue_pending ON admission_queue (requested_at) WHERE state = 'queued';

CREATE TABLE ports (
  repo TEXT NOT NULL,
  branch TEXT NOT NULL,
  service TEXT NOT NULL,
  port INTEGER NOT NULL,
  project_id TEXT REFERENCES projects (id),
  assigned_at INTEGER NOT NULL,
  PRIMARY KEY (repo, branch, service),
  UNIQUE (port)
);

CREATE TABLE workspace_task_trees (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  title TEXT NOT NULL,
  worktree TEXT,
  issue_ref TEXT,
  created_at INTEGER NOT NULL,
  closed_at INTEGER
);
CREATE TABLE workspace_tasks (
  id TEXT PRIMARY KEY,
  tree_id TEXT NOT NULL REFERENCES workspace_task_trees (id),
  parent_id TEXT REFERENCES workspace_tasks (id),
  title TEXT NOT NULL,
  body TEXT,
  body_path TEXT,
  state TEXT NOT NULL CHECK (state IN ('open','in_progress','done','failed','cancelled')),
  assignee TEXT,
  created_by TEXT NOT NULL,
  note TEXT,
  note_by TEXT,
  position INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX workspace_tasks_tree ON workspace_tasks (tree_id, parent_id, position);
CREATE TABLE workspace_task_deps (
  task_id TEXT NOT NULL REFERENCES workspace_tasks (id),
  depends_on TEXT NOT NULL REFERENCES workspace_tasks (id),
  PRIMARY KEY (task_id, depends_on)
);
CREATE TABLE workspace_task_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  tree_id TEXT NOT NULL,
  task_id TEXT,
  run_id TEXT,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('created','claimed','state','note','edited','released','rebound','tree_closed')),
  from_state TEXT,
  to_state TEXT,
  note TEXT,
  at INTEGER NOT NULL
);
CREATE TABLE workspace_task_cursors (
  consumer TEXT PRIMARY KEY,
  seq INTEGER NOT NULL
);

CREATE TABLE stacks (
  repo TEXT NOT NULL,
  branch TEXT NOT NULL,
  service TEXT NOT NULL,
  supervisor_pid INTEGER NOT NULL,
  lease_id INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  PRIMARY KEY (repo, branch, service)
);
`,
}];
