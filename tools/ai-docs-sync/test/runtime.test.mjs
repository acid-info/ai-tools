import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { parseNameStatus } from '../src/git.mjs';
import { createRuntime } from '../src/runtime.mjs';

const TOKEN = 'test-token';
const base = mkdtempSync(join(tmpdir(), 'ai-docs-sync-partial-'));
after(() => rmSync(base, { recursive: true, force: true }));

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const lines = (tag) => Array.from({ length: 40 }, (_, i) => `${tag} ${i}`).join('\n') + '\n';

const server = join(base, 'server');
sh(base, 'init', '-q', '-b', 'develop', server);
for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false'], ['uploadpack.allowFilter', 'true'], ['uploadpack.allowAnySHA1InWant', 'true']]) sh(server, 'config', k, v);
function commit(files, message, remove = []) {
  for (const [p, content] of Object.entries(files)) writeFileSync(join(server, p), content);
  sh(server, 'add', '-A');
  if (remove.length) sh(server, 'rm', '-q', '-f', ...remove);
  sh(server, 'commit', '-q', '-m', message);
  return sh(server, 'rev-parse', 'HEAD');
}
const first = commit({ 'old.js': lines('code'), 'keep.js': lines('keep'), 'gone.bin': Buffer.from([0, 1, 2, 3]) }, 'one');
const middle = commit({ 'keep.js': lines('middle') }, 'two');
const head = commit({ 'new.js': `${lines('code')}extra\n`, 'keep.js': lines('last') }, 'three', ['old.js', 'gone.bin']);
const url = pathToFileURL(server).href;

function checkout(name, ...options) {
  const dir = join(base, name);
  sh(base, 'clone', '-q', ...options, url, dir);
  const logs = [];
  const rt = createRuntime({ root: dir, githubToken: TOKEN, usage: null, log: (m) => logs.push(m), warn: () => {}, debug: () => {} });
  return { dir, logs, ...rt };
}

const ranges = [
  ['diff', '--name-status', '-z', '-M', `${first}..HEAD`],
  ['diff', '-M', `${first}..HEAD`],
  ['diff', `${first}..HEAD`, '--', 'keep.js'],
  ['diff', '-M', `${first}..HEAD`, '--', 'old.js', 'new.js'],
];

test('a partial clone gives the same diffs as a full one once the range is fetched', () => {
  const full = checkout('full');
  const partial = checkout('partial', '--filter=blob:none');
  const config = readFileSync(join(partial.dir, '.git', 'config'), 'utf8');
  partial.fetchBlobs(url, [[first, 'HEAD']]);
  for (const args of ranges) assert.equal(partial.git(args), full.git(args));
  assert.ok(parseNameStatus(partial.git(ranges[0])).some((c) => c.status === 'R' && c.oldPath === 'old.js'));
  assert.deepEqual(partial.logs, ['Fetching 3 blob(s) the checkout left out']);
  assert.equal(readFileSync(join(partial.dir, '.git', 'config'), 'utf8'), config);
  partial.fetchBlobs(url, [[first, 'HEAD']]);
  assert.equal(partial.logs.length, 1);
});

test('a full clone fetches nothing', () => {
  const full = checkout('full-quiet');
  full.fetchBlobs('file:///nonexistent', [[first, 'HEAD']]);
  assert.deepEqual(full.logs, []);
});

test('git never fetches a missing object by itself', () => {
  const partial = checkout('partial-lazy', '--filter=blob:none');
  assert.throws(() => partial.git(['cat-file', 'blob', `${first}:keep.js`], { quiet: true }));
  sh(server, 'checkout', '-q', '--detach', first);
  const unreachable = commit({ 'side.js': 'side\n' }, 'side');
  sh(server, 'checkout', '-q', 'develop');
  assert.equal(partial.gitOk(['rev-parse', '--verify', '--quiet', `${unreachable}^{commit}`]), false);
});

test('a failed fetch throws instead of shortening the diff', () => {
  const partial = checkout('partial-offline', '--filter=blob:none');
  assert.throws(() => partial.fetchBlobs(pathToFileURL(join(base, 'nowhere')).href, [[first, 'HEAD']]));
});

test('the cursor push works from a partial clone when the remote lacks part of the history', () => {
  const partial = checkout('partial-push', '--filter=blob:none');
  const target = join(base, 'target.git');
  sh(base, 'init', '-q', '--bare', target);
  sh(server, 'push', '-q', target, `${first}:refs/heads/old`);
  sh(target, 'config', 'uploadpack.allowFilter', 'true');
  sh(target, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  sh(target, 'fetch', '-q', server, middle);
  const targetUrl = pathToFileURL(target).href;
  partial.pushWithToken(targetUrl, `${head}:refs/ai-docs-sync/cursor`);
  assert.equal(sh(target, 'rev-parse', 'refs/ai-docs-sync/cursor'), head);
});

test('a commit made on the remote is pushed to the rolling branch from a partial clone', () => {
  const partial = checkout('partial-publish', '--filter=blob:none');
  const target = join(base, 'publish.git');
  sh(base, 'clone', '-q', '--bare', server, target);
  sh(target, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  sh(target, 'config', 'user.name', 'T');
  sh(target, 'config', 'user.email', 't@example.com');
  const remoteCommit = sh(target, 'commit-tree', '-p', head, '-m', 'docs', `${first}^{tree}`);
  partial.pushWithToken(pathToFileURL(target).href, `${remoteCommit}:refs/heads/docs/repo/sync`, { force: '--force-with-lease=refs/heads/docs/repo/sync:', fetch: remoteCommit });
  assert.equal(sh(target, 'rev-parse', 'refs/heads/docs/repo/sync'), remoteCommit);
});
