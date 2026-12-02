/**
 * Append-only, name-keyed migrations. Every worktree's build runs against the
 * same on-disk database, so an id is a permanent key once it ships: never edit,
 * reorder, remove or reuse one. Add new migrations at the end of the array.
 */
export interface Migration {
  readonly id: string;
  readonly sql: string;
}

export const migrations: Migration[] = [
  {
    id: "2026-10-16-initial",
    sql: `
    CREATE TABLE runs (
      id             TEXT PRIMARY KEY,
      role           TEXT NOT NULL,
      requested_tier TEXT NOT NULL,
      label          TEXT NOT NULL,
      tags           TEXT NOT NULL,
      brief_path     TEXT NOT NULL,
      checkout       TEXT NOT NULL,
      cwd            TEXT NOT NULL,
      timeout_s      INTEGER NOT NULL,
      deadline_at    INTEGER NOT NULL,
      created_at     INTEGER NOT NULL,
      status         TEXT NOT NULL,
      parent_run_id  TEXT,
      concluded_at   INTEGER,
      report         TEXT
    );
    CREATE INDEX runs_active ON runs (concluded_at);
    CREATE TABLE attempts (
      run_id            TEXT NOT NULL REFERENCES runs (id),
      n                 INTEGER NOT NULL,
      tier              TEXT NOT NULL,
      runtime           TEXT NOT NULL,
      model             TEXT NOT NULL,
      argv              TEXT NOT NULL,
      env               TEXT NOT NULL,
      env_keys          TEXT NOT NULL,
      mux               TEXT NOT NULL,
      pane_ref          TEXT,
      launched_at       INTEGER NOT NULL,
      pid               INTEGER,
      pgid              INTEGER,
      pid_start         INTEGER,
      started_at        INTEGER,
      ended_at          INTEGER,
      exit_code         INTEGER,
      stop_requested_at INTEGER,
      stop_reason       TEXT,
      session_id        TEXT,
      error_kind        TEXT,
      fallback_reason   TEXT,
      tok_input         INTEGER,
      tok_output        INTEGER,
      tok_cache_read    INTEGER,
      tok_cache_write   INTEGER,
      cost_usd          REAL,
      log_path          TEXT NOT NULL,
      PRIMARY KEY (run_id, n)
    );
    CREATE TABLE mux_state (
      mux   TEXT NOT NULL,
      key   TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (mux, key)
    );
    `,
  },
  // attempts-nullable-launched-at: launched_at becomes nullable. NULL marks an
  // attempt recorded but not yet hosted; claiming it (NULL -> now) is the
  // compare-and-set that hosts it once.
  {
    id: "2026-10-16-attempts-nullable-launched-at",
    sql: `
    CREATE TABLE attempts_v2 (
      run_id            TEXT NOT NULL REFERENCES runs (id),
      n                 INTEGER NOT NULL,
      tier              TEXT NOT NULL,
      runtime           TEXT NOT NULL,
      model             TEXT NOT NULL,
      argv              TEXT NOT NULL,
      env               TEXT NOT NULL,
      env_keys          TEXT NOT NULL,
      mux               TEXT NOT NULL,
      pane_ref          TEXT,
      launched_at       INTEGER,
      pid               INTEGER,
      pgid              INTEGER,
      pid_start         INTEGER,
      started_at        INTEGER,
      ended_at          INTEGER,
      exit_code         INTEGER,
      stop_requested_at INTEGER,
      stop_reason       TEXT,
      session_id        TEXT,
      error_kind        TEXT,
      fallback_reason   TEXT,
      tok_input         INTEGER,
      tok_output        INTEGER,
      tok_cache_read    INTEGER,
      tok_cache_write   INTEGER,
      cost_usd          REAL,
      log_path          TEXT NOT NULL,
      PRIMARY KEY (run_id, n)
    );
    INSERT INTO attempts_v2 SELECT * FROM attempts;
    DROP TABLE attempts;
    ALTER TABLE attempts_v2 RENAME TO attempts;
    `,
  },
  {
    id: "2026-10-16-panes",
    sql: `
    CREATE TABLE panes (
      mux        TEXT NOT NULL,
      ref        TEXT,
      screen     TEXT NOT NULL,
      run_id     TEXT NOT NULL REFERENCES runs (id),
      n          INTEGER NOT NULL,
      claimed_at INTEGER NOT NULL,
      PRIMARY KEY (mux, ref)
    );
    `,
  },
  {
    id: "2026-10-16-panes-unique-claim",
    sql: `
    ALTER TABLE panes RENAME TO panes_v3;
    CREATE TABLE panes (
      mux        TEXT NOT NULL,
      ref        TEXT,
      screen     TEXT NOT NULL,
      run_id     TEXT NOT NULL REFERENCES runs (id),
      n          INTEGER NOT NULL,
      claimed_at INTEGER NOT NULL,
      PRIMARY KEY (mux, ref)
    );
    INSERT INTO panes SELECT * FROM panes_v3;
    DROP TABLE panes_v3;
    DELETE FROM panes AS older
    WHERE EXISTS (
      SELECT 1 FROM panes AS newer
      WHERE newer.mux = older.mux AND newer.run_id = older.run_id AND newer.n = older.n
        AND (newer.claimed_at > older.claimed_at OR (newer.claimed_at = older.claimed_at AND newer.rowid > older.rowid))
    );
    CREATE UNIQUE INDEX panes_claim ON panes (mux, run_id, n);
    `,
  },
  {
    id: "2026-10-16-inbox",
    sql: `
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('question','answer','note','fix-request','stop')),
      run_scope TEXT NOT NULL,
      sender TEXT NOT NULL,
      recipient TEXT NOT NULL,
      reply_to TEXT,
      body TEXT NOT NULL,
      body_path TEXT,
      deadline_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE deliveries (
      message_id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('sent','delivered','answered','expired')),
      delivered_at INTEGER,
      answered_by TEXT,
      PRIMARY KEY (message_id, recipient)
    );
    CREATE TABLE tokens (
      hash TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      scopes TEXT NOT NULL,
      issued_at INTEGER NOT NULL,
      revoked_at INTEGER
    );
    `,
  },
  { id: "2026-10-16-runs-worktree", sql: `ALTER TABLE runs ADD COLUMN worktree TEXT;` },
  {
    id: "2026-10-16-port-assignments",
    sql: `
    CREATE TABLE port_assignments (
      branch      TEXT NOT NULL,
      service     TEXT NOT NULL,
      port        INTEGER NOT NULL UNIQUE,
      assigned_at INTEGER NOT NULL,
      PRIMARY KEY (branch, service)
    );
    `,
  },
  {
    id: "2026-10-16-task-trees",
    sql: `
    CREATE TABLE task_trees (
      id         TEXT PRIMARY KEY,
      title      TEXT NOT NULL,
      worktree   TEXT,
      issue_ref  TEXT,
      created_at INTEGER NOT NULL,
      closed_at  INTEGER
    );
    CREATE TABLE tasks (
      id         TEXT PRIMARY KEY,
      tree_id    TEXT NOT NULL REFERENCES task_trees (id),
      parent_id  TEXT REFERENCES tasks (id),
      title      TEXT NOT NULL,
      body       TEXT,
      body_path  TEXT,
      state      TEXT NOT NULL CHECK (state IN ('open','in_progress','done','failed','cancelled')),
      assignee   TEXT,
      created_by TEXT NOT NULL,
      note       TEXT,
      note_by    TEXT,
      position   INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX tasks_tree ON tasks (tree_id, parent_id, position);
    CREATE TABLE task_deps (
      task_id    TEXT NOT NULL REFERENCES tasks (id),
      depends_on TEXT NOT NULL REFERENCES tasks (id),
      PRIMARY KEY (task_id, depends_on)
    );
    CREATE TABLE task_events (
      seq        INTEGER PRIMARY KEY AUTOINCREMENT,
      tree_id    TEXT NOT NULL,
      task_id    TEXT,
      run_id     TEXT,
      actor      TEXT NOT NULL,
      kind       TEXT NOT NULL CHECK (kind IN ('created','claimed','state','note','edited','released','rebound','tree_closed')),
      from_state TEXT,
      to_state   TEXT,
      note       TEXT,
      at         INTEGER NOT NULL
    );
    CREATE TABLE task_cursors (
      consumer   TEXT PRIMARY KEY,
      seq        INTEGER NOT NULL
    );
    ALTER TABLE runs ADD COLUMN task_tree TEXT;
    `,
  },
  { id: "2026-10-20-runs-tier-reason", sql: `ALTER TABLE runs ADD COLUMN tier_reason TEXT;` },
  { id: "2026-10-21-attempts-tree", sql: "ALTER TABLE attempts ADD COLUMN tree TEXT; ALTER TABLE attempts ADD COLUMN head TEXT;" },
  {
    id: "2026-10-21-merge-queue",
    sql: `
      CREATE TABLE merge_queue (
        id INTEGER PRIMARY KEY,
        pr INTEGER NOT NULL,
        branch TEXT NOT NULL,
        worktree TEXT NOT NULL,
        report_to TEXT NOT NULL,
        enqueued_at INTEGER NOT NULL,
        state TEXT NOT NULL,
        tested_tree TEXT,
        reason TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX merge_queue_active ON merge_queue(pr)
        WHERE state NOT IN ('merged', 'failed', 'dequeued');
      CREATE TABLE merge_queue_lock (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        session TEXT,
        workspace TEXT,
        heartbeat_at INTEGER NOT NULL
      );
    `,
  },
  { id: "2026-10-21-deliveries-reminded", sql: "ALTER TABLE deliveries ADD COLUMN reminded_at INTEGER;" },
  {
    id: "2026-10-21-ux-annotations",
    sql: `
    CREATE TABLE ux_annotations (
      id           TEXT PRIMARY KEY,          -- "a_" + 12 hex
      client_id    TEXT NOT NULL UNIQUE,
      checkout     TEXT NOT NULL,             -- realpath git toplevel of the worktree
      slug         TEXT NOT NULL,
      seq          INTEGER NOT NULL,          -- per checkout, 1-based, monotonic
      state        TEXT NOT NULL CHECK (state IN ('queued','delivered','addressed')),
      payload      TEXT NOT NULL,             -- JSON as posted (validated)
      reply        TEXT,
      created_at   INTEGER NOT NULL,
      delivered_at INTEGER,
      addressed_at INTEGER,
      reminded_at  INTEGER,
      updated_at   INTEGER NOT NULL,
      UNIQUE (checkout, seq));
    CREATE INDEX ux_annotations_pending ON ux_annotations (checkout, state, seq);
    `,
  },
  {
    id: "2026-10-26-budget",
    sql: `
    CREATE TABLE budget_snapshots (
      runtime TEXT PRIMARY KEY,
      windows TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('cli','configured','rate_limited')),
      at INTEGER NOT NULL
    );
    CREATE TABLE budget_overrides (
      runtime TEXT PRIMARY KEY,
      weight REAL NOT NULL,
      set_at INTEGER NOT NULL
    );
    `,
  },
  {
    id: "2026-10-23-headless-merge-queue",
    sql: `
      ALTER TABLE merge_queue ADD COLUMN merge_sha TEXT;
      ALTER TABLE merge_queue_lock ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE merge_queue_lock ADD COLUMN state TEXT NOT NULL DEFAULT 'legacy'
        CHECK (state IN ('legacy', 'launching', 'running'));
      ALTER TABLE merge_queue_lock ADD COLUMN driver_id TEXT;
      ALTER TABLE merge_queue_lock ADD COLUMN driver_pid INTEGER;
      ALTER TABLE merge_queue_lock ADD COLUMN driver_start TEXT;
      ALTER TABLE merge_queue_lock ADD COLUMN run_id TEXT;
      ALTER TABLE merge_queue_lock ADD COLUMN pane_ref TEXT;
      ALTER TABLE merge_queue_lock ADD COLUMN launch_at INTEGER;
      ALTER TABLE merge_queue_lock ADD COLUMN run_allowlist TEXT;
      ALTER TABLE merge_queue_lock ADD COLUMN empty_seen_at INTEGER;
    `,
  },
  {
    id: "2026-10-26-inbox-controller-scope",
    sql: `
      ALTER TABLE runs ADD COLUMN controller TEXT;
      -- Legacy pending controller messages belong to the checkout recorded by their run.
      UPDATE deliveries SET recipient = 'controller:' || COALESCE(runs.controller, runs.checkout)
        FROM messages JOIN runs ON runs.id = messages.run_scope
        WHERE deliveries.message_id = messages.id AND deliveries.recipient = 'controller' AND messages.recipient = 'controller';
      UPDATE messages SET recipient = 'controller:' || COALESCE(runs.controller, runs.checkout)
        FROM runs WHERE runs.id = messages.run_scope AND messages.recipient = 'controller';
    `,
  },
  {
    id: "2026-10-28-ux-annotations-done",
    sql: `
      ALTER TABLE ux_annotations ADD COLUMN done INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE ux_annotations ADD COLUMN done_by TEXT CHECK (done_by IN ('agent','user'));
    `,
  },
  {
    id: "2026-11-02-merge-queue-stall",
    sql: `
      ALTER TABLE merge_queue_lock ADD COLUMN stalled_reason TEXT;
      ALTER TABLE merge_queue_lock ADD COLUMN stalled_at INTEGER;
    `,
  },
  {
    id: "2026-11-02-session-markers",
    sql: `
      CREATE TABLE session_lock (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        lock_owner TEXT,
        lock_expires_at INTEGER
      );
      INSERT INTO session_lock (id) VALUES (1);
      CREATE TABLE session_markers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        main_sha TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        state TEXT NOT NULL DEFAULT 'kicked_off'
          CHECK (state IN ('kicked_off','finalizing','partial','finalized')),
        prepare_seq INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE session_prepared_worktrees (
        session_id INTEGER NOT NULL REFERENCES session_markers(id),
        prepare_seq INTEGER NOT NULL,
        path TEXT NOT NULL,
        branch TEXT NOT NULL,
        issue TEXT,
        status TEXT NOT NULL,
        pane_json TEXT,
        PRIMARY KEY (session_id, prepare_seq, path)
      );
      CREATE TABLE session_steps (
        session_id INTEGER NOT NULL REFERENCES session_markers(id),
        step TEXT NOT NULL,
        key TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('started','done','failed')),
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        reason TEXT,
        PRIMARY KEY (session_id, step, key)
      );
    `,
  },
  {
    id: "2026-11-07-run-lease-wait",
    sql: `
      CREATE TABLE runs_lease_wait (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        requested_tier TEXT NOT NULL,
        label TEXT NOT NULL,
        tags TEXT NOT NULL,
        brief_path TEXT NOT NULL,
        checkout TEXT NOT NULL,
        cwd TEXT NOT NULL,
        timeout_s INTEGER NOT NULL,
        deadline_at INTEGER,
        created_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        parent_run_id TEXT,
        concluded_at INTEGER,
        report TEXT,
        worktree TEXT,
        task_tree TEXT,
        tier_reason TEXT,
        controller TEXT,
        lease_wait_ms INTEGER NOT NULL DEFAULT 0,
        lease_deadline_remaining_ms INTEGER,
        lease_wait_started_at INTEGER,
        lease_wait_until INTEGER
      );
      INSERT INTO runs_lease_wait (id, role, requested_tier, label, tags, brief_path, checkout, cwd, timeout_s,
        deadline_at, created_at, status, parent_run_id, concluded_at, report, worktree, task_tree, tier_reason, controller,
        lease_wait_ms, lease_deadline_remaining_ms, lease_wait_started_at, lease_wait_until)
      SELECT id, role, requested_tier, label, tags, brief_path, checkout, cwd, timeout_s,
        deadline_at, created_at, status, parent_run_id, concluded_at, report, worktree, task_tree, tier_reason, controller,
        0, NULL, NULL, NULL FROM runs;
      DROP TABLE runs;
      ALTER TABLE runs_lease_wait RENAME TO runs;
      CREATE INDEX runs_active ON runs(concluded_at);
    `,
  },
  { id: "2026-11-10-run-lease-priority", sql: `ALTER TABLE runs ADD COLUMN lease_priority INTEGER NOT NULL DEFAULT 0;` },
  {
    id: "2026-11-10-command-samples",
    sql: `
      CREATE TABLE command_samples (
        id INTEGER PRIMARY KEY,
        checkout TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('setup', 'prepare', 'test')),
        command TEXT NOT NULL,
        run_id TEXT NOT NULL,
        attempt_n INTEGER NOT NULL,
        command_index INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER NOT NULL,
        wall_ms INTEGER NOT NULL,
        cpu_ms INTEGER NOT NULL,
        cpu_ratio REAL NOT NULL,
        peak_rss_bytes INTEGER NOT NULL,
        exit_code INTEGER,
        exit_signal TEXT,
        method TEXT NOT NULL,
        UNIQUE (run_id, attempt_n, command_index)
      );
      CREATE INDEX command_samples_identity ON command_samples (checkout, kind, command, id DESC);
    `,
  },
  {
    id: "2026-11-11-cohorts",
    sql: `
      ALTER TABLE runs ADD COLUMN cohort TEXT NOT NULL DEFAULT 'brokered' CHECK (cohort IN ('baseline', 'brokered'));
      ALTER TABLE runs ADD COLUMN cohort_identity TEXT;
      ALTER TABLE runs ADD COLUMN had_host_prefix INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE runs ADD COLUMN prefix_identities TEXT;
      ALTER TABLE command_samples ADD COLUMN cohort TEXT NOT NULL DEFAULT 'brokered' CHECK (cohort IN ('baseline', 'brokered'));
      CREATE TABLE cohort_cursors (
        checkout TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('setup', 'prepare', 'test')),
        command TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('filling', 'full')),
        turn INTEGER NOT NULL,
        PRIMARY KEY (checkout, kind, command)
      );
    `,
  },
  {
    id: "2026-11-11-load-failure",
    sql: `
      ALTER TABLE attempts ADD COLUMN load_threshold REAL;
      ALTER TABLE attempts ADD COLUMN failure_at INTEGER;
      ALTER TABLE attempts ADD COLUMN failure_load1 REAL;
      ALTER TABLE attempts ADD COLUMN failure_threshold REAL;
      ALTER TABLE attempts ADD COLUMN failure_reading_valid INTEGER;
      ALTER TABLE attempts ADD COLUMN load_attributable INTEGER;
      ALTER TABLE attempts ADD COLUMN load_reason TEXT;
      ALTER TABLE attempts ADD COLUMN load_matching_reading TEXT;
    `,
  },
  {
    id: "2026-11-12-explicit-lease-pause",
    sql: `ALTER TABLE runs ADD COLUMN lease_pause_accounted_until INTEGER;
      ALTER TABLE runs ADD COLUMN lease_pause_attempt_n INTEGER;`,
  },
  {
    id: "2026-11-12-bypass-events",
    sql: `
      CREATE TABLE bypass_events (
        id INTEGER PRIMARY KEY,
        at INTEGER NOT NULL,
        runtime TEXT NOT NULL CHECK (runtime IN ('claude', 'codex', 'opencode', 'grok')),
        outcome TEXT NOT NULL CHECK (outcome IN ('denied', 'granted', 'passed', 'refused')),
        checkout TEXT NOT NULL,
        command TEXT NOT NULL,
        run_id TEXT,
        session_id INTEGER,
        tool_use_id TEXT
      );
      CREATE INDEX bypass_events_window ON bypass_events (checkout, at);
      CREATE UNIQUE INDEX bypass_events_dedupe ON bypass_events (tool_use_id, outcome, command)
        WHERE tool_use_id IS NOT NULL;
    `,
  },
  {
    // merge-queue-batching F10 (#237): durable batch rows. One row per claimed batch;
    // members keep their FIFO position and stay listed after removal (removed_at) so a
    // closed batch still knows every entry that belonged to it.
    id: "2026-11-13-merge-queue-batches",
    sql: `
      CREATE TABLE merge_queue_batches (
        id INTEGER PRIMARY KEY,
        state TEXT NOT NULL CHECK (state IN ('open', 'closed')),
        base_tree TEXT NOT NULL,
        stack_worktree TEXT,
        qa_class TEXT CHECK (qa_class IN ('green', 'real_red', 'inconclusive')),
        tested_tree TEXT,
        qa_run_id TEXT,
        inconclusive_retries INTEGER NOT NULL DEFAULT 0,
        resolve_cursor TEXT,
        claimed_at INTEGER NOT NULL,
        closed_at INTEGER,
        duration_ms INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX merge_queue_batches_closed ON merge_queue_batches (closed_at)
        WHERE closed_at IS NOT NULL;
      CREATE TABLE merge_queue_batch_members (
        batch_id INTEGER NOT NULL REFERENCES merge_queue_batches(id),
        entry_id INTEGER NOT NULL REFERENCES merge_queue(id),
        position INTEGER NOT NULL,
        expected_tree TEXT,
        review_run_id TEXT,
        removed_at INTEGER,
        PRIMARY KEY (batch_id, entry_id)
      );
      CREATE UNIQUE INDEX merge_queue_batch_members_position
        ON merge_queue_batch_members (batch_id, position) WHERE removed_at IS NULL;
      CREATE INDEX merge_queue_batch_members_entry ON merge_queue_batch_members (entry_id);
    `,
  },
  {
    id: "2026-11-16-feature-gate-events",
    sql: `
      CREATE TABLE gate_identities (
        id INTEGER PRIMARY KEY,
        feature_key TEXT NOT NULL,
        stage TEXT NOT NULL,
        doc_path TEXT NOT NULL,
        UNIQUE (feature_key, stage, doc_path)
      );
      CREATE TABLE gate_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        gate_id INTEGER NOT NULL REFERENCES gate_identities(id),
        version INTEGER NOT NULL,
        type TEXT NOT NULL,
        unique_key TEXT NOT NULL,
        at INTEGER NOT NULL,
        revision_hash TEXT,
        data TEXT NOT NULL,
        UNIQUE (gate_id, unique_key)
      );
      CREATE INDEX gate_events_replay ON gate_events (gate_id, seq);
      CREATE TABLE gate_claims (
        gate_id INTEGER PRIMARY KEY REFERENCES gate_identities(id),
        owner TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `,
  },
  {
    id: "2026-11-18-session-audit-captures",
    sql: `
      CREATE TABLE session_audit_captures (
        session_id INTEGER NOT NULL REFERENCES session_markers(id),
        prepare_seq INTEGER NOT NULL,
        path TEXT NOT NULL,
        feature_key TEXT,
        audit_json TEXT,
        state TEXT NOT NULL CHECK (state IN ('audit','none','resolution-failed')),
        reason TEXT,
        PRIMARY KEY (session_id, prepare_seq, path)
      );
    `,
  },
  {
    // merge-queue-batching F5 (#244): per-attempt pushed head SHA and pushed SHA,
    // the permanent source SHA (the member's own, pre-stacking-move diff), plus landed-but-unverified
    // merge incidents for the tree-mismatch stop path.
    id: "2026-11-18-merge-queue-batch-incidents-and-heads",
    sql: `
      ALTER TABLE merge_queue_batch_members ADD COLUMN head_sha TEXT;
      ALTER TABLE merge_queue_batch_members ADD COLUMN source_sha TEXT;
      ALTER TABLE merge_queue_batch_members ADD COLUMN pushed_sha TEXT;
      CREATE TABLE merge_queue_batch_incidents (
        id INTEGER PRIMARY KEY,
        batch_id INTEGER NOT NULL REFERENCES merge_queue_batches(id),
        entry_id INTEGER NOT NULL REFERENCES merge_queue(id),
        landed_pr INTEGER NOT NULL,
        merge_sha TEXT NOT NULL,
        expected_tree TEXT NOT NULL,
        actual_tree TEXT,
        state TEXT NOT NULL CHECK (state IN ('pending_comparison', 'confirmed_mismatch')),
        drain TEXT NOT NULL CHECK (drain IN ('stopped')),
        next_step TEXT NOT NULL,
        detected_at INTEGER NOT NULL,
        CHECK (state != 'confirmed_mismatch' OR actual_tree IS NOT NULL)
      );
      CREATE INDEX merge_queue_batch_incidents_batch ON merge_queue_batch_incidents (batch_id);
    `,
  },
  {
    id: "2026-11-18-tokens-checkout-kind-scope-session",
    sql: `
      ALTER TABLE tokens ADD COLUMN checkout TEXT;
      ALTER TABLE tokens ADD COLUMN kind TEXT NOT NULL DEFAULT 'worker';
      ALTER TABLE tokens ADD COLUMN scope TEXT;
      ALTER TABLE tokens ADD COLUMN session_id TEXT;
      ALTER TABLE tokens ADD COLUMN holder TEXT;
    `,
  },
  {
    // merge-queue-batching F6 (#245): original base, operator abort, bisect memo rows, and per-run qa results.
    id: "2026-11-19-merge-queue-bisect",
    sql: `
      ALTER TABLE merge_queue_batches ADD COLUMN original_base_tree TEXT;
      ALTER TABLE merge_queue_batches ADD COLUMN aborted_at INTEGER;
      CREATE TABLE merge_queue_batch_qa (
        id INTEGER PRIMARY KEY,
        batch_id INTEGER NOT NULL REFERENCES merge_queue_batches(id),
        member_key TEXT NOT NULL,
        base_tree TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('classify', 'confirm')),
        attempt INTEGER NOT NULL CHECK (attempt IN (1, 2)),
        state TEXT NOT NULL CHECK (state IN ('dispatched', 'classified', 'vanished')),
        class TEXT CHECK (class IN ('green', 'real_red', 'inconclusive')),
        tested_tree TEXT,
        qa_run_id TEXT,
        failure_count INTEGER,
        failure_names TEXT,
        inconclusive_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (batch_id, member_key, base_tree, phase, attempt),
        CHECK (state = 'dispatched' OR class IS NOT NULL),
        CHECK (class IS NULL OR class != 'inconclusive' OR inconclusive_reason IS NOT NULL),
        CHECK (state != 'vanished' OR (class = 'inconclusive' AND inconclusive_reason = 'timeout'))
      );
      CREATE INDEX merge_queue_batch_qa_lookup
        ON merge_queue_batch_qa (batch_id, member_key, base_tree, phase);
      CREATE TABLE run_qa_results (
        run_id TEXT PRIMARY KEY REFERENCES runs (id),
        qa_result TEXT NOT NULL,
        recorded_at INTEGER NOT NULL
      );
    `,
  },
  {
    // merge-queue-batching F7 (#246): reviewer-bounce and dequeue member removal,
    // the per-survivor own-diff id, and the pending-retest flag.
    id: "2026-11-19-merge-queue-member-removal",
    sql: `
      ALTER TABLE merge_queue_batch_members ADD COLUMN merged_diff_id TEXT;
      ALTER TABLE merge_queue_batches ADD COLUMN removal_entry_id INTEGER;
      ALTER TABLE merge_queue_batches ADD COLUMN needs_retest INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    // merge-queue-batching review fix (#363): a member's cumulative checks-pending poll time,
    // in milliseconds actually spent polling (not wall-clock since a timestamp), so the
    // 60-minute cap survives a driver restart without counting downtime between polls.
    id: "2026-11-30-merge-queue-checks-pending-ms",
    sql: `
      ALTER TABLE merge_queue_batch_members ADD COLUMN checks_pending_ms INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    // #413: what the driver waits on outside a queue run (a batch member's PR checks), so a
    // busy driver's health names it instead of "no live queue run found".
    id: "2026-12-02-merge-queue-lock-waiting-on",
    sql: `
      ALTER TABLE merge_queue_lock ADD COLUMN waiting_on TEXT;
      ALTER TABLE merge_queue_lock ADD COLUMN waiting_since INTEGER;
    `,
  },
];

/**
 * The ids above in their original PRAGMA user_version index order (0..8), used
 * only to bootstrap schema_migrations when opening a database that still carries
 * the old index-based user_version instead of the tracking table.
 */
export const LEGACY_ORDER: readonly string[] = Object.freeze([
  "2026-10-16-initial",
  "2026-10-16-attempts-nullable-launched-at",
  "2026-10-16-panes",
  "2026-10-16-panes-unique-claim",
  "2026-10-16-inbox",
  "2026-10-16-runs-worktree",
  "2026-10-16-port-assignments",
  "2026-10-16-task-trees",
  "2026-10-20-runs-tier-reason",
]);
