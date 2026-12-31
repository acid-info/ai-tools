import { test } from 'node:test';
import assert from 'node:assert/strict';

import { report } from '../src/stages/report.mjs';

test('the log says when a correction changed nothing, with the issue it left', async () => {
  const lines = [];
  const check = { action: 'correct', issues: [{ severity: 'must', note: 'wrong port' }] };
  await report({
    TARGET_BRANCH: 'develop',
    carried: new Map(),
    cfg: { branch: 'docs/repo/sync' },
    decisions: [],
    delPlan: { suggested: [] },
    discardedReviewer: [],
    dropped: [],
    from: 'a'.repeat(40),
    head: 'b'.repeat(40),
    heldBack: [],
    kept: [{ path: 'a.md', action: 'update', reason: 'r', check, corrected: false, declined: true, flags: [] }],
    keptDeletes: [],
    log: (m) => lines.push(m),
    obsolete: [],
    packed: { omitted: [] },
    staleCarried: [],
    tombstones: new Set(),
    usage: { total: () => 0, unpriced: () => [] },
  });
  assert.ok(lines.includes('KEEP update a.md -- r\n     correction pass changed nothing, first draft kept despite: [must] wrong port'), lines.join('\n'));
});
