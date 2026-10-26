#!/usr/bin/env node
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
const root = process.env.MAESTRO_QA_ROOT;
if (!root) throw new Error('MAESTRO_QA_ROOT is required');
const args = process.argv.slice(2);
appendFileSync(`${root}/gh-calls.jsonl`, JSON.stringify(args) + '\n');
const statePath = `${root}/gh-state.json`;
const state = JSON.parse(readFileSync(statePath, 'utf8'));
const endpoint = args.find(x => x.startsWith('repos/'));
const methodIndex = args.indexOf('--method');
const method = methodIndex < 0 ? 'GET' : args[methodIndex + 1];
const pr = Number(endpoint?.match(/\/(?:pulls|issues)\/(\d+)/)?.[1]);
const pull = state.pulls.find(x => x.number === pr);
let result;
if (args.includes('graphql')) {
  const number = Number(args.find(x => x.startsWith('number='))?.split('=')[1]);
  const target = state.pulls.find(x => x.number === number);
  result = { data: { repository: { pullRequest: { reviewDecision: target?.review_decision || null } } } };
} else if (endpoint === 'repos/fixture/merge-queue-signoff/labels' && method === 'POST') {
  result = { name: JSON.parse(readFileSync(0, 'utf8')).name };
} else if (endpoint?.endsWith('/labels') && pull) {
  if (method === 'POST') {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    pull.labels = [...new Set([...pull.labels, ...(input.labels || [])])];
  }
  result = pull.labels.map(name => ({ name }));
} else if (endpoint?.includes('/labels/') && pull && method === 'DELETE') {
  pull.labels = pull.labels.filter(x => x !== decodeURIComponent(endpoint.split('/').at(-1)));
  result = {};
} else if (endpoint?.match(/\/pulls\/\d+$/) && pull) {
  result = { number: pr, state: pull.state, merged: pull.merged, merge_commit_sha: pull.mergeSha || null,
    draft: false, mergeable: true, mergeable_state: 'clean', head: { sha: pull.sha, ref: pull.head },
    base: { ref: 'main' }, html_url: `https://github.com/fixture/merge-queue-signoff/pull/${pr}` };
} else if (endpoint?.match(/\/pulls\/\d+\/merge$/) && pull && method === 'PUT') {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  if (input.sha !== pull.sha || input.merge_method !== 'merge') {
    console.error('fake gh: merge head or method mismatch');
    process.exit(1);
  }
  pull.state = 'closed';
  pull.merged = true;
  result = { merged: true, sha: pull.mergeSha };
} else if (endpoint?.match(/\/commits\/[^/]+\/check-runs$/)) {
  const sha = endpoint.match(/\/commits\/([^/]+)\/check-runs$/)[1];
  const matching = state.pulls.find(x => x.sha === sha);
  result = { check_runs: [{ name: 'fixture-check', status: 'completed', conclusion: matching?.checks || 'success' }] };
  if (args.includes('--slurp')) result = [result];
} else if (endpoint?.match(/\/commits\/[^/]+\/status$/)) {
  result = { statuses: [] };
} else if (endpoint === 'repos/fixture/merge-queue-signoff') {
  result = { default_branch: 'main' };
} else {
  console.error(`fake gh: unsupported ${method} ${endpoint || args.join(' ')}`);
  process.exit(2);
}
writeFileSync(statePath, JSON.stringify(state, null, 2));
process.stdout.write(JSON.stringify(result) + '\n');
