import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { ConfigError } from "../config/schema.ts";
import { findMainCheckout } from "../config/checkout.ts";
import { openDatabase } from "../store/sqlite.ts";
import { readWorkspaceLink } from "./link.ts";
import { workspaceMigrations } from "./workspace-migrations.ts";
import type { DatabaseSync } from "node:sqlite";

export type ProjectRow = { id: string; branch: string; services: string[]; archiveState: "active" | "archived"; createdAt: number; updatedAt: number };
export type AdmissionQueueRow = { id: number; checkout: string; role: string; projectId: string | null; state: "queued" | "granted" | "released"; requestedAt: number; version: number };
export type WorkspacePortRow = { repo: string; branch: string; service: string; port: number; projectId: string | null };
export type WorkspaceStackRow = { repo: string; branch: string; service: string; supervisorPid: number; leaseId: number; lastActiveAt: number };

export interface WorkspaceStore {
  close(): void;
  tx<T>(fn: () => T): T;
  insertProject(row: Omit<ProjectRow, "createdAt" | "updatedAt">): void;
  getProject(id: string): ProjectRow | undefined;
  insertAdmissionClaim(row: Pick<AdmissionQueueRow, "checkout" | "role" | "projectId">): AdmissionQueueRow;
  listAdmissionQueue(): AdmissionQueueRow[];
  insertPort(row: WorkspacePortRow): void;
  listPorts(repo?: string): WorkspacePortRow[];
  insertStack(row: Omit<WorkspaceStackRow, "startedAt">): void;
  listStacks(): WorkspaceStackRow[];
}

type Row = Record<string, unknown>;

function isWorkspaceCheckout(dir: string): boolean {
  return existsSync(join(resolve(dir), ".maestro", "workspace.yml"));
}

function projectFromRow(row: Row): ProjectRow {
  return { id: row.id as string, branch: row.branch as string, services: JSON.parse(row.services as string) as string[], archiveState: row.archive_state as ProjectRow["archiveState"], createdAt: row.created_at as number, updatedAt: row.updated_at as number };
}

function admissionFromRow(row: Row): AdmissionQueueRow {
  return { id: row.id as number, checkout: row.checkout as string, role: row.role as string, projectId: row.project_id as string | null, state: row.state as AdmissionQueueRow["state"], requestedAt: row.requested_at as number, version: row.version as number };
}

function portFromRow(row: Row): WorkspacePortRow {
  return { repo: row.repo as string, branch: row.branch as string, service: row.service as string, port: row.port as number, projectId: row.project_id as string | null };
}

function stackFromRow(row: Row): WorkspaceStackRow {
  return { repo: row.repo as string, branch: row.branch as string, service: row.service as string, supervisorPid: row.supervisor_pid as number, leaseId: row.lease_id as number, lastActiveAt: row.last_active_at as number };
}

function buildWorkspaceStore(db: DatabaseSync): WorkspaceStore {
  const tx = <T>(fn: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* connection may already have rolled back */ }
      throw error;
    }
  };
  return {
    close: () => db.close(),
    tx,
    insertProject(row) {
      const now = Date.now();
      db.prepare("INSERT INTO projects (id, branch, services, archive_state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(row.id, row.branch, JSON.stringify(row.services), row.archiveState, now, now);
    },
    getProject(id) {
      const row = db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Row | undefined;
      return row ? projectFromRow(row) : undefined;
    },
    insertAdmissionClaim(row) {
      const requestedAt = Date.now();
      const result = db.prepare("INSERT INTO admission_queue (checkout, role, project_id, state, requested_at, version) VALUES (?, ?, ?, 'queued', ?, 0)")
        .run(row.checkout, row.role, row.projectId, requestedAt);
      return admissionFromRow(db.prepare("SELECT * FROM admission_queue WHERE id = ?").get(Number(result.lastInsertRowid)) as Row);
    },
    listAdmissionQueue() {
      return (db.prepare("SELECT * FROM admission_queue ORDER BY id").all() as Row[]).map(admissionFromRow);
    },
    insertPort(row) {
      db.prepare("INSERT INTO ports (repo, branch, service, port, project_id, assigned_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(row.repo, row.branch, row.service, row.port, row.projectId, Date.now());
    },
    listPorts(repo) {
      const rows = repo === undefined
        ? db.prepare("SELECT * FROM ports ORDER BY repo, branch, service").all()
        : db.prepare("SELECT * FROM ports WHERE repo = ? ORDER BY branch, service").all(repo);
      return (rows as Row[]).map(portFromRow);
    },
    insertStack(row) {
      db.prepare("INSERT INTO stacks (repo, branch, service, supervisor_pid, lease_id, last_active_at, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(row.repo, row.branch, row.service, row.supervisorPid, row.leaseId, row.lastActiveAt, Date.now());
    },
    listStacks() {
      return (db.prepare("SELECT * FROM stacks ORDER BY repo, branch, service").all() as Row[]).map(stackFromRow);
    },
  };
}

export function openWorkspaceStore(cwd: string, warn: (message: string) => void = console.warn): WorkspaceStore | undefined {
  const main = findMainCheckout(cwd);
  const link = readWorkspaceLink(main);
  if (link === undefined) return undefined;
  if (!isWorkspaceCheckout(link)) {
    warn(`workspace link ${main} -> ${link} does not resolve to a committed workspace; falling back to local behavior`);
    return undefined;
  }
  return openWorkspaceMainStore(link);
}

export function openWorkspaceMainStore(workspaceMainCheckout: string): WorkspaceStore {
  const abs = resolve(workspaceMainCheckout);
  if (!isWorkspaceCheckout(abs)) {
    throw new ConfigError([`${abs}: no .maestro/workspace.yml; run /maestro:configure to commit it as a workspace first`]);
  }
  return buildWorkspaceStore(openDatabase(join(abs, ".maestro", "maestro.db"), { migrations: workspaceMigrations }));
}
