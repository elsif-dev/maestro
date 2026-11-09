# Spike #197: node:sqlite WAL sharing across Node builds and projects

Issue: [#197](https://github.com/elsif-dev/maestro/issues/197). Feeds the F1 design (#186), PRD risk "SQLite WAL across a shared, multi-project file (F1)" in `.maestro/docs/prd/2026-11-07-cpu-lease-broker.md`.

**Verdict: the assumption holds.** Processes on four different Node builds (three bundled SQLite versions) shared one WAL-mode `node:sqlite` file under heavy write contention. They used `BEGIN IMMEDIATE` with an application busy retry and opened a connection per operation. There were no lost updates, no over-admission, no corruption and no stuck locks. The WAL stayed bounded and was deleted when the last connection closed. Four design constraints come out of the spike (see [What F1 must do](#what-f1-must-do)).

## Harness

`scripts/spikes/sqlite-wal-sharing.ts`, a throwaway script that is not part of `npm test`. It works only in a fresh `mkdtemp` directory and never touches `~/.maestro`.

```sh
N=~/.local/share/mise/installs/node
node scripts/spikes/sqlite-wal-sharing.ts $N/24.16.0/bin/node $N/24.22.2/bin/node $N/26.8.2/bin/node $N/26.13.0/bin/node
```

For each Node binary it starts 3 worker processes (12 in total). Each worker gets its own temporary cwd, standing in for unrelated checkouts and projects. All workers hit one `<tmp>/.maestro/leases.db`. Each worker makes 300 admission attempts shaped like F1 admission; a denied attempt sleeps 2 ms and skips the acquire/release, so grants per worker are reported separately (roughly 70–125 of the 300):

- Open a new `DatabaseSync(path, { timeout: 0 })`, so SQLite's built-in busy handler is off and only the harness's retry handles contention.
- Run `PRAGMA journal_mode = WAL` and `BEGIN IMMEDIATE`.
- Check `PRAGMA user_version` (the format version) and fail closed on a mismatch.
- Read the distinct writer Node versions of the live lease rows and the 50 most recent release-log rows, and record every build other than its own (`readRowsFromOtherBuilds`).
- Re-read `sum(width)` of the reservations. If the new width still fits capacity 4, insert the lease row and bump a counter. Commit, then close.
- Hold for 0–3 ms, then release (delete the row and log it) in a second IMMEDIATE transaction, again on its own connection.
- On any `SQLITE_BUSY` (`errcode & 0xff === 5`) at open, pragma, `BEGIN` or `COMMIT`, close the connection and retry after a jittered 1–50 ms sleep.

Extra phases:

- **pinned-reader:** the same load while one long-lived connection holds an open read transaction. This is the contrast case that pins the WAL.
- **sigkill-holder:** a process on each Node build takes `BEGIN IMMEDIATE`, writes an uncommitted row and is `SIGKILL`ed. Another process then acquires the lock.
- **modes:** the file modes of the db, `-wal` and `-shm` under the default umask, and when the db file is pre-created as `0600`.

## Environment

| Node | Bundled SQLite |
|---|---|
| v24.16.0 (minimum supported, `engines: >=24.16`) | 3.53.0 |
| v24.22.2 (latest 24.x) | 3.53.4 |
| v26.8.2 | 3.53.4 |
| v26.13.0 | 3.54.0 |

The machine runs Linux 7.2 on 24 cores. The harness ran three times: on tmpfs (`/tmp`), again on tmpfs with 3× the operations, and on btrfs (the filesystem `~` and so `~/.maestro` live on, via `TMPDIR=~/.cache/...`).

## Results

### Mixed-version concurrent writes (per-operation open/close)

| Run | Grants (counter / workers' own count / releases logged) | Over-capacity grants | Leftover leases | `integrity_check` | Busy retries | Max attempts for one op | Admission p50 / worst p99 | Slowest single admission |
|---|---|---|---|---|---|---|---|---|
| tmpfs, 300 ops/worker | 1331 / 1331 / 1331 | 0 | 0 | ok | ~4,100 | 13 | ~1.5 ms / 63 ms | 125 ms |
| btrfs, 300 ops/worker | 1226 / 1226 / 1226 | 0 | 0 | ok | 10,846 (both phases) | 19 | — / 77 ms | not recorded |
| tmpfs, 900 ops/worker | 3381 / 3381 / 3381 | 0 | 0 | ok | — | — | — | — |

Cross-build reads were recorded directly in a separate tmpfs run of the same harness. In both phases, each of the 24 workers (12 per phase) reported reading rows written by all three other Node builds. Each worker also wrote its own rows, which every other worker counted: across all three runs, the grant counter, the sum of the workers' own grant counts and the release log agree exactly. No error other than `SQLITE_BUSY` came up. The `BEGIN IMMEDIATE` re-read plus insert never let two admissions both see spare capacity: the in-transaction post-insert check found `sum(width) > capacity` zero times.

This load is far hotter than a real broker sees. It is 12 processes doing back-to-back write transactions with no think time, at about 3.4 busy retries per operation. Even so, the worst single admission took 19 attempts. The slowest admission recorded was 125 ms on tmpfs, and the worst per-worker p99 was 77 ms on btrfs.

### WAL size: per-operation open/close does not pin the WAL

| Run | Max `-wal` size seen during run | `-wal` after all connections closed |
|---|---|---|
| per-op open, tmpfs, 300 ops | 4.16 MB | deleted |
| per-op open, tmpfs, 900 ops (3× the work) | 4.19 MB | deleted |
| per-op open, btrfs, 300 ops | 6.48 MB | deleted |
| **pinned reader**, tmpfs, 300 ops | 19.7 MB, still growing | deleted once the pin closed |
| **pinned reader**, tmpfs, 900 ops | 57.3 MB, still growing | deleted once the pin closed |

With per-operation connections, the WAL plateaus around the default auto-checkpoint size (1000 pages × 4 KiB) no matter how much work runs. It did not grow from 300 to 900 ops per worker. SQLite resets the WAL file in place without truncating it. On btrfs, slower fsyncs make passive checkpoints lag more under contention, so the plateau sits a little higher. Whenever the last connection closes, SQLite checkpoints and deletes the `-wal` file. The harness's own WAL-size sampler crashed on its first run because the file kept disappearing between its `existsSync` and `stat` calls.

A single long-lived open read transaction stops checkpoints from resetting the WAL, and the WAL then grows linearly with writes (57 MB at 3× load). That is the failure mode to design out.

### Crashed holder

On every Node build, a `SIGKILL`ed process holding `BEGIN IMMEDIATE` with an uncommitted insert did the following:

- It blocked other writers while alive: `BEGIN IMMEDIATE` returned `SQLITE_BUSY`.
- It released the lock the moment it died. The next writer got in on the first attempt, 14–71 ms after the kill, which includes process reap and WAL recovery.
- It left no trace: the uncommitted row was not visible, and `integrity_check` returned ok.

SQLite's locks are POSIX advisory locks, which the kernel drops when the process dies. So on a local Linux filesystem, a holder killed mid-write transaction does not leave the database locked; that is the case tested here. Network filesystems, where lock release depends on the server, were not tested. This settles the SQLite layer only. Lease rows that were *committed* by a crashed process still need F1's `(pid, procStart, boot id)` liveness reclaim.

### File modes

| Setup | dir | db | `-wal` | `-shm` |
|---|---|---|---|---|
| `node:sqlite` creates the db (umask 022) | 700 | **644** | **644** | **644** |
| db pre-created with `open(path, "a", 0o600)` before the first `DatabaseSync` | 700 | 600 | 600 | 600 |

`node:sqlite` has no file-mode option, and SQLite creates the db under the process umask. SQLite gives `-wal` and `-shm` the main db file's mode, so creating the db as `0600` first is enough to cover all three files.

## What F1 must do

1. **Pre-create the db file as `0600`** (`openSync(path, "a", 0o600)`) inside the `0700` directory before the first `DatabaseSync` open. Otherwise the PRD's `0600` requirement fails under a normal umask. Do not rely on a later `chmod`, because `-wal` and `-shm` take the db's mode when they are created.
2. **Open a connection per operation and never hold a read transaction across a wait.** Waiter polls, `status` and the `waiting_lease` loop must each open, read, commit and close. A long-lived connection is acceptable only if it never sits inside an open transaction. With autocommit, an idle connection does not pin the WAL. Still, per-operation open is the simpler rule, and the spike shows that rule works.
3. **Run your own busy retry around the whole open, `PRAGMA`, `BEGIN IMMEDIATE`, work and `COMMIT` sequence.** Match `errcode & 0xff === 5` so that extended codes such as `SQLITE_BUSY_RECOVERY` and `SQLITE_BUSY_SNAPSHOT` count too. Close the connection, then retry with jittered backoff. Setting `DatabaseSync`'s `timeout` (SQLite's busy handler) is an acceptable alternative, but it still needs an outer retry for a busy `COMMIT`, and the harness only exercised the explicit loop. Cap attempts by elapsed time, not count: the worst case seen was 19 attempts under synthetic contention.
4. **Limit the schema to SQL that SQLite 3.53.0 understands.** That is the oldest bundled version, in Node 24.16.0. The on-disk and WAL formats are compatible across every tested build. The real cross-version risk is a newer Maestro adding a schema feature an older SQLite cannot parse, and an older SQLite rejects the whole schema when it cannot parse part of it. The `user_version` format integer with fail-closed handling covers semantic changes. Schema syntax is a separate constraint.

## Not covered

- **Network filesystems (NFS, SMB) and containers that share `~/.maestro` across kernels.** WAL needs shared memory (`-shm`) on one host. A per-Unix-user `~/.maestro` on local disk is the supported case. F1 could check this and fail closed. That is a design choice, not tested here.
- **macOS.** Only Linux was run. SQLite's WAL locking behaves the same way on macOS, but this spike did not verify it.
- **Node 25.x** (not an LTS line) was not installed. 24.x and 26.x bracket it, and its bundled SQLite falls within the tested range.
- CI runs only `node-version: "24"`, so it picks up the latest 24.x, not 24.16.0. The harness needs several Node binaries and stays a manual spike, not a CI job.
