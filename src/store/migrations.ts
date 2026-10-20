/** Ordered migrations; index i upgrades user_version i to i+1. */
export const migrations: string[] = [
  `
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
  // v2: launched_at becomes nullable. NULL marks an attempt recorded but not yet
  // hosted; claiming it (NULL -> now) is the compare-and-set that hosts it once.
  `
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
  `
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
  `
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
  `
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
  `ALTER TABLE runs ADD COLUMN worktree TEXT;`,
  `
  CREATE TABLE port_assignments (
    branch      TEXT NOT NULL,
    service     TEXT NOT NULL,
    port        INTEGER NOT NULL UNIQUE,
    assigned_at INTEGER NOT NULL,
    PRIMARY KEY (branch, service)
  );
  `,
  `ALTER TABLE runs ADD COLUMN tier_reason TEXT;`,
];
