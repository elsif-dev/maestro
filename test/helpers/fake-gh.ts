import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FakeGhIssue = {
  id: number; number: number; title: string; body: string; state: "open" | "closed";
  labels: string[]; type: string | null; pull_request?: true; html_url: string;
  parent?: number | null; blockedBy?: number[];
  assignees?: string[]; comments?: string[];
};
export type FakeGhPull = {
  number: number; head: string; base: string; title: string; body: string | null;
  state: "open" | "closed"; merged: boolean; sha: string; review_decision?: string | null; mergeSha?: string | null;
  draft?: boolean; mergeable?: boolean | null; mergeable_state?: string;
  labels?: string[];
  threads?: { resolved: boolean; path?: string }[];
};
export type FakeGhCheckRun = {
  name: string; status: string; conclusion: string | null; details_url: string | null; html_url: string; started_at?: string | null;
};
export type FakeGhState = {
  owner: "User" | "Organization";
  issueTypes: { name: string; isEnabled: boolean }[] | null;
  labels: { name: string; color: string; description: string }[];
  issues: FakeGhIssue[];
  nextNumber: number;
  loggedOut?: boolean; rateLimitOnce?: boolean; dropType?: boolean; lastSearch?: string;
  duplicateResponse?: "malformed" | "empty";
  linkLimitOnce?: boolean;
  assigneeFailureOnce?: boolean;
  login?: string;
  defaultBranch?: string;
  pulls?: FakeGhPull[];
  checks?: Record<string, FakeGhCheckRun[][]>;
  statuses?: Record<string, { context: string; state: string; target_url: string | null }[]>;
  jobLogs?: Record<string, string>;
  reruns?: number[];
  fullReruns?: number[];
  runs?: Record<string, { status: string; conclusion: string | null }>;
  cancelled?: number[];
  forceCancelled?: number[];
  cancelFailure?: { status: 502 | 504; force?: boolean };
  failOnce?: { path: string; stderr: string; exit: number };
  refs?: Record<string, string>;
};

type Call = { argv: string[]; stdin: string };
function locked<T>(path: string, fn: () => T): T {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    try { mkdirSync(path); break; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; Atomics.wait(wait, 0, 0, 10); }
  }
  try { return fn(); } finally { rmSync(path, { recursive: true, force: true }); }
}

export function fakeGh(dir: string, init: Partial<FakeGhState> = {}): {
  bin: string; state(): FakeGhState; calls(): Call[]; set(patch: Partial<FakeGhState>): void;
} {
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "gh"), statePath = join(dir, "state.json"), lockPath = join(dir, "state.lock"), callsPath = join(dir, "calls.jsonl");
  if (!existsSync(statePath)) writeFileSync(statePath, JSON.stringify({ owner: "User", issueTypes: null, labels: [], issues: [], nextNumber: 1, login: "me", ...init } satisfies FakeGhState));
  if (!existsSync(callsPath)) writeFileSync(callsPath, "");
  const script = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const statePath = ${JSON.stringify(statePath)}, lockPath = ${JSON.stringify(lockPath)}, callsPath = ${JSON.stringify(callsPath)};
function locked(fn) { const wait = new Int32Array(new SharedArrayBuffer(4)); while (true) { try { fs.mkdirSync(lockPath); break; } catch (e) { if (e.code !== 'EEXIST') throw e; Atomics.wait(wait, 0, 0, 10); } } try { const s = JSON.parse(fs.readFileSync(statePath, 'utf8')); const result = fn(s); fs.writeFileSync(statePath, JSON.stringify(s)); return result; } finally { fs.rmSync(lockPath, { recursive: true, force: true }); } }
const argv = process.argv.slice(2), args = argv.slice(1), stdin = fs.readFileSync(0, 'utf8');
const opt = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const field = name => { for (const flag of ['-f', '-F']) for (let i = 0; i < args.length - 1; i++) if (args[i] === flag && args[i + 1].startsWith(name + '=')) return args[i + 1].slice(name.length + 1); };
const body = () => stdin ? JSON.parse(stdin) : {};
const ok = value => ({ value });
const fail = (status, stderr, value) => ({ status, stderr, value });
const notFound = () => fail(1, 'gh: Not Found (HTTP 404)');
const json = issue => ({ ...issue, labels: issue.labels.map(name => ({ name })), assignees: (issue.assignees || []).map(login => ({ login })), type: issue.type ? { name: issue.type } : null });
const same = (a,b) => a.toLowerCase() === b.toLowerCase();
function route(s) {
  if (s.loggedOut) return fail(4, 'To get started with GitHub CLI, please run:  gh auth login');
  if (s.rateLimitOnce) { s.rateLimitOnce = false; return fail(1, 'gh: API rate limit exceeded (HTTP 403)'); }
  if (argv[0] !== 'api') return notFound();
  const method = opt('--method') || 'GET';
  const path = args.find(a => a === 'graphql' || a === 'user' || a === 'search/issues' || a.startsWith('repos/'));
  if (s.failOnce && path && path.startsWith(s.failOnce.path)) { const f = s.failOnce; s.failOnce = undefined; return fail(f.exit, f.stderr); }
  if (path === 'user' && method === 'GET') return ok({ login: s.login || 'me' });
  if (path === 'graphql' && method === 'GET' && (field('query') || '').includes('reviewDecision')) {
    const pull = (s.pulls || []).find(p => p.number === Number(field('number')));
    return ok({ data: { repository: { pullRequest: { reviewDecision: pull ? (pull.review_decision ?? null) : null } } } });
  }
  if (path === 'graphql' && method === 'GET' && (field('query') || '').includes('reviewThreads')) {
    const pull = (s.pulls || []).find(p => p.number === Number(field('number'))); if (!pull) return notFound();
    const threads = pull.threads || [], start = Number(field('cursor') || 0), end = Math.min(start + 2, threads.length);
    const nodes = threads.slice(start, end).map((t, i) => ({ isResolved: t.resolved, path: t.path ?? null, comments: { nodes: [{ url: 'https://github.com/' + field('owner') + '/' + field('name') + '/pull/' + pull.number + '#discussion_r' + (start + i + 1) }] } }));
    return ok({ data: { repository: { pullRequest: { reviewThreads: { nodes, pageInfo: { hasNextPage: end < threads.length, endCursor: end < threads.length ? String(end) : null } } } } } });
  }
  if (path === 'graphql' && method === 'GET' && (field('query') || '').includes('repository')) return ok({ data: { repository: { owner: { __typename: s.owner }, issueTypes: s.issueTypes === null ? null : { nodes: s.issueTypes } } } });
  const repo = /^repos\/([^/]+)\/([^/]+)(?=\/|\?|$)/.exec(path || '');
  const root = repo ? 'repos/' + repo[1] + '/' + repo[2] : '';
  if (repo && path === root && method === 'GET') return ok({ default_branch: s.defaultBranch || 'main' });
  const commit = /^repos\/[^/]+\/[^/]+\/commits\/([^/?]+)$/.exec(path || '');
  if (commit && method === 'GET') {
    const sha = s.refs && s.refs[commit[1]];
    return sha ? ok({ sha }) : notFound();
  }
  const checkRuns = /^repos\/[^/]+\/[^/]+\/commits\/([^/]+)\/check-runs$/.exec(path || '');
  if (checkRuns && method === 'GET') {
    const sha = checkRuns[1];
    const scripts = (s.checks && s.checks[sha]) || [];
    s.checksIndex = s.checksIndex || {};
    const idx = s.checksIndex[sha] || 0;
    const snapshot = scripts.length ? scripts[Math.min(idx, scripts.length - 1)] : [];
    if (scripts.length) s.checksIndex[sha] = idx + 1;
    const page = { check_runs: snapshot };
    return ok(args.includes('--slurp') ? [page] : page);
  }
  const status = /^repos\/[^/]+\/[^/]+\/commits\/([^/]+)\/status$/.exec(path || '');
  if (status && method === 'GET') return ok({ statuses: (s.statuses && s.statuses[status[1]]) || [] });
  const pullJson = p => ({ number: p.number, html_url: 'https://github.com/' + repo[1] + '/' + repo[2] + '/pull/' + p.number, state: p.state, merged: p.merged, merge_commit_sha: p.mergeSha ?? null, draft: p.draft ?? false, mergeable: p.mergeable === undefined ? true : p.mergeable, mergeable_state: p.mergeable_state ?? 'clean', head: { sha: p.sha, ref: p.head }, base: { ref: p.base }, title: p.title, body: p.body });
  const issueLabels = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/labels(?:\/([^/]+))?$/.exec(path || '');
  if (issueLabels) {
    const number = Number(issueLabels[1]), pull = (s.pulls || []).find(p => p.number === number), issue = s.issues.find(i => i.number === number);
    if (!pull && !issue) return notFound();
    const labels = pull ? (pull.labels ||= []) : issue.labels;
    if (!issueLabels[2] && method === 'GET') return ok(labels.map(name => ({ name })));
    if (!issueLabels[2] && method === 'POST') {
      for (const name of body().labels || []) if (!labels.some(l => same(l, name))) labels.push(name);
      return ok(labels.map(name => ({ name })));
    }
    if (issueLabels[2] && method === 'DELETE') {
      const name = decodeURIComponent(issueLabels[2]);
      if (!labels.some(l => same(l, name))) return fail(1, 'gh: Label does not exist (HTTP 404)');
      if (pull) pull.labels = labels.filter(l => !same(l, name)); else issue.labels = labels.filter(l => !same(l, name));
      return { silent: true };
    }
  }
  if (path === root + '/pulls' && method === 'POST') {
    const b = body(), number = s.nextNumber++;
    const pull = { number, head: b.head, base: b.base, title: b.title, body: b.body || '', state: 'open', merged: false, sha: 'sha-' + number, review_decision: null, draft: b.draft ?? false };
    s.pulls = s.pulls || []; s.pulls.push(pull);
    return ok(pullJson(pull));
  }
  const pullsQuery = /^repos\/[^/]+\/[^/]+\/pulls\?head=([^&]+)&state=open$/.exec(path || '');
  if (pullsQuery && method === 'GET') {
    const headParam = decodeURIComponent(pullsQuery[1]);
    const branch = headParam.includes(':') ? headParam.split(':').slice(1).join(':') : headParam;
    const matches = (s.pulls || []).filter(p => p.state === 'open' && p.head === branch).map(pullJson);
    return ok(args.includes('--slurp') ? [matches] : matches);
  }
  const pullMatch = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/.exec(path || '');
  if (pullMatch) {
    const pull = (s.pulls || []).find(p => p.number === Number(pullMatch[1])); if (!pull) return notFound();
    if (method === 'GET') return ok(pullJson(pull));
    if (method === 'PATCH') { const b = body(); if (b.title !== undefined) pull.title = b.title; if (b.body !== undefined) pull.body = b.body; return ok(pullJson(pull)); }
  }
  const mergeMatch = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/merge$/.exec(path || '');
  if (mergeMatch && method === 'PUT') {
    const pull = (s.pulls || []).find(p => p.number === Number(mergeMatch[1])); if (!pull) return notFound();
    const b = body();
    if (b.sha !== pull.sha) return fail(1, 'gh: Head branch was modified (HTTP 409)');
    if (pull.mergeable === false) return fail(1, 'gh: Pull Request is not mergeable (HTTP 405)');
    if (b.merge_method !== 'merge') return fail(1, 'gh: Invalid merge method (HTTP 422)');
    pull.state = 'closed'; pull.merged = true; pull.mergeSha = 'merge-' + pull.sha;
    return ok({ sha: pull.mergeSha, merged: true });
  }
  const jobLog = /^repos\/[^/]+\/[^/]+\/actions\/jobs\/(\d+)\/logs$/.exec(path || '');
  if (jobLog && method === 'GET') {
    const text = s.jobLogs && s.jobLogs[jobLog[1]];
    return text !== undefined ? { raw: text } : notFound();
  }
  const rerun = /^repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/rerun-failed-jobs$/.exec(path || '');
  if (rerun && method === 'POST') { s.reruns = s.reruns || []; s.reruns.push(Number(rerun[1])); return { silent: true }; }
  const fullRerun = /^repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/rerun$/.exec(path || '');
  if (fullRerun && method === 'POST' && s.runs && s.runs[fullRerun[1]] && s.runs[fullRerun[1]].status !== 'completed') return fail(1, 'gh: This workflow is already running (HTTP 403)');
  if (fullRerun && method === 'POST') { s.fullReruns = s.fullReruns || []; s.fullReruns.push(Number(fullRerun[1])); return { silent: true }; }
  const cancel = /^repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/(cancel|force-cancel)$/.exec(path || '');
  if (cancel && method === 'POST') {
    const force = cancel[2] === 'force-cancel';
    if (s.cancelFailure && (s.cancelFailure.force ?? false) === force) return fail(1, 'gh: Bad Gateway (HTTP ' + s.cancelFailure.status + ')');
    const key = force ? 'forceCancelled' : 'cancelled'; s[key] = s[key] || []; s[key].push(Number(cancel[1]));
    s.runs = s.runs || {}; if (!s.runs[cancel[1]]) s.runs[cancel[1]] = { status: 'completed', conclusion: 'cancelled' };
    return { silent: true };
  }
  const run = /^repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)$/.exec(path || '');
  if (run && method === 'GET') return ok((s.runs && s.runs[run[1]]) || { status: 'in_progress', conclusion: null });
  if (path === root + '/labels?per_page=100' && method === 'GET') return ok(args.includes('--slurp') ? [s.labels] : s.labels);
  if (path === root + '/labels' && method === 'POST') {
    const b = body();
    if (s.labels.some(l => same(l.name, b.name))) {
      if (s.duplicateResponse) return { status: 1, stderr: 'gh: Validation Failed (HTTP 422)', raw: s.duplicateResponse === 'malformed' ? 'not-json' : '' };
      return fail(1, 'gh: Validation Failed (HTTP 422)', { errors: [{ code: 'already_exists' }] });
    }
    const label = { name: b.name, color: b.color || 'ededed', description: b.description || '' }; s.labels.push(label); return ok(label);
  }
  if (path === root + '/issues' && method === 'POST') {
    const b = body(), number = s.nextNumber++;
    const issue = { id: number + 1000, number, title: b.title, body: b.body || '', state: 'open', labels: b.labels || [], type: s.dropType ? null : b.type || null, html_url: 'https://github.com/' + repo[1] + '/' + repo[2] + '/issues/' + number };
    s.issues.push(issue); return ok(json(issue));
  }
  const relation = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/(parent|sub_issues|sub_issue|dependencies\/(?:blocked_by|blocking))(?:\/(\d+))?(?:\?per_page=100)?$/.exec(path || '');
  if (relation) {
    const source = s.issues.find(i => i.number === Number(relation[1])); if (!source) return notFound();
    const route = relation[2], byId = id => s.issues.find(i => i.id === Number(id));
    const list = issues => ok(args.includes('--slurp') ? [issues.map(json)] : issues.map(json));
    if (route === 'parent' && method === 'GET') {
      const parent = s.issues.find(i => i.number === source.parent); return parent ? ok(json(parent)) : notFound();
    }
    if (route === 'sub_issues' && method === 'GET') return list(s.issues.filter(i => i.parent === source.number));
    if (route === 'dependencies/blocked_by' && method === 'GET') return list(s.issues.filter(i => (source.blockedBy || []).includes(i.number)));
    if (route === 'dependencies/blocking' && method === 'GET') return list(s.issues.filter(i => (i.blockedBy || []).includes(source.number)));
    if (method === 'POST' && (route === 'sub_issues' || route === 'dependencies/blocked_by')) {
      if (s.linkLimitOnce) { s.linkLimitOnce = false; return fail(1, 'gh: Validation Failed: maximum number of sub-issues reached (HTTP 422)'); }
      const target = byId(route === 'sub_issues' ? body().sub_issue_id : body().issue_id); if (!target) return notFound();
      if (route === 'sub_issues') {
        if (target.parent != null) return fail(1, 'gh: Validation Failed (HTTP 422)');
        target.parent = source.number; return ok(json(target));
      }
      source.blockedBy ||= [];
      if (!source.blockedBy.includes(target.number)) source.blockedBy.push(target.number);
      return ok(json(target));
    }
    if (method === 'DELETE' && route === 'sub_issue') {
      const child = byId(body().sub_issue_id); if (!child) return notFound();
      if (child.parent !== source.number) return notFound();
      child.parent = null; return ok(json(source));
    }
    if (method === 'DELETE' && route === 'dependencies/blocked_by') {
      const blocker = byId(relation[3]); if (!blocker) return notFound();
      source.blockedBy = (source.blockedBy || []).filter(n => n !== blocker.number); return { silent: true };
    }
  }
  const comment = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments(?:\?per_page=100)?$/.exec(path || '');
  if (comment && method === 'GET') {
    const issue = s.issues.find(i => i.number === Number(comment[1])); if (!issue) return notFound();
    const comments = (issue.comments || []).map((body, index) => ({ id: index + 1, body }));
    return ok(args.includes('--slurp') ? [comments] : comments);
  }
  if (comment && method === 'POST') {
    const issue = s.issues.find(i => i.number === Number(comment[1])); if (!issue) return notFound();
    const posted = body(); issue.comments ||= []; issue.comments.push(posted.body);
    return ok({ id: issue.comments.length, body: posted.body });
  }
  const assignees = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/assignees$/.exec(path || '');
  if (assignees && (method === 'POST' || method === 'DELETE')) {
    const issue = s.issues.find(i => i.number === Number(assignees[1])); if (!issue) return notFound();
    if (s.assigneeFailureOnce) { s.assigneeFailureOnce = false; return fail(1, 'gh: injected assignee failure (HTTP 422)'); }
    issue.assignees ||= [];
    for (const name of body().assignees || []) {
      if (method === 'POST' && !issue.assignees.some(a => same(a, name))) issue.assignees.push(name);
      if (method === 'DELETE') issue.assignees = issue.assignees.filter(a => !same(a, name));
    }
    return ok(json(issue));
  }
  const match = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)(?:\/labels(?:\/(.+))?)?$/.exec(path || '');
  if (match) {
    const issue = s.issues.find(i => i.number === Number(match[1])); if (!issue) return notFound();
    if (!path.includes('/labels')) {
      if (method === 'GET') return ok(json(issue));
      if (method === 'PATCH') { const b = body(); if (s.dropType && b.type) delete b.type; Object.assign(issue, b); return ok(json(issue)); }
    } else if (match[2] === undefined && method === 'POST') {
      for (const name of body().labels || []) if (!issue.labels.some(l => same(l, name))) issue.labels.push(name);
      return ok(issue.labels.map(name => ({ name })));
    } else if (match[2] !== undefined && method === 'DELETE') {
      const name = decodeURIComponent(match[2]);
      if (!issue.labels.some(l => same(l, name))) return fail(1, 'gh: Label does not exist (HTTP 404)');
      issue.labels = issue.labels.filter(l => !same(l, name)); return { silent: true };
    }
  }
  if (path === 'search/issues' && method === 'GET') {
    const q = field('q') || ''; s.lastSearch = q;
    const isPr = /\bis:pr\b/i.test(q);
    const state = /\bstate:(open|closed)\b/i.exec(q)?.[1] || (/\bis:open\b/i.test(q) ? 'open' : /\bis:closed\b/i.test(q) ? 'closed' : undefined);
    const label = /\blabel:"([^"]+)"/i.exec(q)?.[1] || /\blabel:(\S+)/i.exec(q)?.[1];
    const type = /\btype:"([^"]+)"/i.exec(q)?.[1];
    if (isPr) {
      const matches = (s.pulls || []).filter(p => (!state || p.state === state) && (!/\bis:merged\b/i.test(q) || p.merged) && (!label || (p.labels || []).some(l => same(l, label))));
      const perPage = Number(field('per_page') || 10), page = Number(field('page') || 1);
      const items = matches.slice((page - 1) * perPage, page * perPage).map(p => ({ number: p.number }));
      return ok({ items, total_count: matches.length });
    }
    const words = q.replace(/\b(?:repo|org|user|state|label|type):(?:"[^"]+"|\S+)/gi, '').replace(/\bis:\w+\b/gi, '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    const items = s.issues.filter(i => (!state || i.state === state) && (!label || i.labels.some(l => same(l,label))) && (!type || (i.type && same(i.type,type))) && words.every(w => (i.title + ' ' + i.body).toLowerCase().includes(w))).slice(0, Number(field('per_page') || 10)).map(json);
    return ok({ items });
  }
  return notFound();
}
try {
  const result = locked(s => { fs.appendFileSync(callsPath, JSON.stringify({ argv, stdin }) + '\n'); return route(s); });
  if (result.value !== undefined) process.stdout.write(JSON.stringify(result.value) + '\n');
  if (result.raw) process.stdout.write(result.raw);
  if (result.stderr) process.stderr.write(result.stderr + '\n');
  process.exitCode = result.status || 0;
} catch (e) { process.stderr.write(String(e) + '\n'); process.exitCode = 1; }
`;
  writeFileSync(bin, script); chmodSync(bin, 0o755);
  const state = () => locked(lockPath, () => JSON.parse(readFileSync(statePath, "utf8")) as FakeGhState);
  const calls = () => locked(lockPath, () => readFileSync(callsPath, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Call));
  const set = (patch: Partial<FakeGhState>) => locked(lockPath, () => { writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), ...patch })); });
  return { bin, state, calls, set };
}
