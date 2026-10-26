#!/usr/bin/env node
import { readFileSync, appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
const root = process.env.MAESTRO_QA_ROOT;
const source = process.env.MAESTRO_QA_SOURCE;
if (!root || !source || !process.env.MAESTRO_RUN_TOKEN) throw new Error('fixture root, source, and worker token are required');
const imp = async p => import(pathToFileURL(`${source}/${p}`).href);
const { buildCtx } = await imp('src/cli/context.ts');
const { resolveToken } = await imp('src/inbox/tokens.ts');
const { queueNext, queueUpdate } = await imp('src/queue/ops.ts');
const ctx = buildCtx(`${root}/main`, process.env, 'none');
const identity = resolveToken(ctx.store, process.env.MAESTRO_RUN_TOKEN);
if (identity.runId !== process.env.MAESTRO_RUN_ID || !identity.scopes.includes('queue')) throw new Error('invalid queue worker identity');
const session = identity.runId;
const replay = new Map(readFileSync(`${source}/scripts/qa/fixtures/merge-queue-replay.jsonl`, 'utf8').trim().split('\n').map(x => JSON.parse(x)).map(x => [x.pr, x]));
appendFileSync(`${root}/claude-launches.jsonl`, JSON.stringify({ run_id: session, args: process.argv.slice(2), settings: process.argv[process.argv.indexOf('--settings') + 1] }) + '\n');
let callNumber = 0;
const emitTool = (name, input, result) => {
  const id = `fixture_call_${++callNumber}`;
  process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } }) + '\n');
  process.stdout.write(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: result }] } }) + '\n');
};
const pauseForDisplay = () => new Promise(resolve => setTimeout(resolve, 2100));
try {
  for (;;) {
    const { entry } = await queueNext(ctx, { session });
    if (!entry) break;
    const row = replay.get(entry.pr);
    if (!row) throw new Error(`no replay for PR #${entry.pr}`);
    const manifest = JSON.parse(readFileSync(`${source}/scripts/qa/merge-queue-signoff-manifest.json`, 'utf8')).pulls.find(x => x.pr === entry.pr);
    const checks = JSON.parse(execFileSync('gh', ['api', `repos/fixture/merge-queue-signoff/commits/${manifest.head}/check-runs`], { encoding: 'utf8' }));
    const verdict = JSON.parse(execFileSync('gh', ['api', 'graphql', '-F', `number=${entry.pr}`, '-f', 'query=reviewDecision'], { encoding: 'utf8' }));
    if (checks.check_runs[0]?.conclusion !== row.checks || verdict.data.repository.pullRequest.reviewDecision !== row.review.toUpperCase()) {
      throw new Error(`fixture PR #${entry.pr} check or reviewer state mismatch`);
    }
    emitTool('mcp__maestro__merge_queue_next', { session }, JSON.stringify({ entry: { pr: entry.pr, state: entry.state } }));
    let currentState = entry.state;
    for (const step of row.steps) {
      const state = step.state;
      if (state !== currentState) {
        await queueUpdate(ctx, { pr: entry.pr, state, session,
          ...(state === 'testing' ? { tested_tree: `fixture-tree-${entry.pr}` } : {}),
          ...(state === 'merged' ? { merge_sha: manifest.merge_sha } : {}),
          ...(['bounced', 'failed'].includes(state) ? { reason: manifest.reason } : {}) });
        currentState = state;
        emitTool('mcp__maestro__merge_queue_update', { pr: entry.pr, state, session }, JSON.stringify({ entry: { pr: entry.pr, state } }));
      }
      for (const activity of step.activity) {
        if (activity === 'git_fetch' || activity === 'git_merge') {
          const args = activity === 'git_fetch' ? ['fetch', 'origin'] : ['merge', 'origin/main'];
          const result = execFileSync('git', ['-C', entry.worktree, ...args], { encoding: 'utf8' }).trim();
          emitTool('Bash', { command: `git -C ${entry.worktree} ${args.join(' ')}` }, result || 'clean');
        } else if (activity === 'qa_dispatch' || activity === 'reviewer_dispatch') {
          const role = activity === 'qa_dispatch' ? 'qa' : 'reviewer';
          emitTool('mcp__maestro__dispatch', { role, cwd: entry.worktree }, JSON.stringify({ run_id: `run_${role}_${entry.pr}`, tier: 'fixture' }));
        } else if (activity === 'qa_wait' || activity === 'reviewer_wait') {
          const role = activity === 'qa_wait' ? 'qa' : 'reviewer';
          emitTool('mcp__maestro__wait', { run_id: `run_${role}_${entry.pr}` }, role === 'qa' ? 'passed, 128/128' : row.review.replace('_', ' '));
        } else if (activity === 'pr_watch') {
          emitTool('mcp__maestro__pr_watch', { cwd: entry.worktree, pr: entry.pr },
            row.checks === 'success' && row.review === 'approved' ? 'green' : `red ${row.review.replace('_', ' ')}`);
        } else if (activity === 'pr_merge') {
          if (row.checks !== 'success' || row.review !== 'approved') throw new Error(`fixture PR #${entry.pr} lacks merge gates`);
          const merged = JSON.parse(execFileSync('gh', ['api', '--method', 'PUT', `repos/fixture/merge-queue-signoff/pulls/${entry.pr}/merge`, '--input', '-'],
            { input: JSON.stringify({ sha: manifest.head, merge_method: 'merge' }), encoding: 'utf8' }));
          if (merged.sha !== manifest.merge_sha) throw new Error(`fixture PR #${entry.pr} merge SHA mismatch`);
          emitTool('mcp__maestro__pr_merge', { cwd: entry.worktree, pr: entry.pr }, `merged at ${merged.sha}`);
        } else throw new Error(`unknown fixture activity ${activity}`);
      }
      appendFileSync(`${root}/replay-calls.jsonl`, JSON.stringify({ run_id: session, pr: entry.pr, state, checks: row.checks, review: row.review }) + '\n');
      await pauseForDisplay();
    }
  }
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'fixture queue empty', is_error: false }) + '\n');
} finally { ctx.store.close(); }
