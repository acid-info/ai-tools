import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { sleep } from '#core/http.mjs';

import { DEFAULTS, pickModels } from '../src/config.mjs';
import { checkDocs } from '../src/stages/check-docs.mjs';
import { writeDocs } from '../src/stages/write-docs.mjs';

const WRITER = DEFAULTS.writer_model;
const CREATOR = DEFAULTS.create_model;
const task = (path, action = 'update') => ({ path, action, reason: 'r', source_files: [] });
const indexTask = (path, createPath) => ({ ...task(path), dependsOn: [createPath], links: [{ path: createPath, why: 'r' }] });

function setup({ tasks, indexTasks = [], cfg = DEFAULTS }) {
  const calls = [];
  const events = [];
  let inFlight = 0;
  const stats = { peak: 0 };
  const ctx = {
    callModel: async (spec, label, { blocks }) => {
      if (label.startsWith('checker')) {
        const files = tasks.map((t) => ({ path: t.path, verdict: 'revise', issues: [{ severity: 'must', note: 'wrong' }] }));
        return { text: JSON.stringify({ files }) };
      }
      const path = label.replace('writer ', '');
      calls.push({ path, model: spec.model, cache: blocks[0].cache, correction: blocks[1].text.includes('<checker_issues>') });
      events.push(`start ${path}`);
      stats.peak = Math.max(stats.peak, ++inFlight);
      await sleep(5);
      inFlight--;
      events.push(`end ${path}`);
      return { text: `\`\`\`\`markdown\n# ${path}\n\`\`\`\`` };
    },
    cfg,
    decisions: [],
    deletedPaths: new Set(),
    deletes: [],
    earlierByPath: new Map(),
    guidelines: { text: '' },
    heldBack: [],
    indexTasks,
    log: () => {},
    manifest: [],
    manifestText: '',
    models: pickModels({ anthropic: 'a', openai: 'o' }),
    narrative: '',
    packed: { diff: '' },
    patches: [],
    readCurrent: (p) => (tasks.some((t) => t.path === p && t.action === 'create') ? null : '# Old\n'),
    reviewerRemoved: new Map(),
    staleText: '',
    tasks,
    warn: () => {},
  };
  return { ctx, calls, events, stats };
}

describe('writer calls', () => {
  test('a create and its correction use the creator, an update and its correction the writer', async () => {
    const { ctx, calls } = setup({ tasks: [task('a.md'), task('new.md', 'create')] });
    await checkDocs({ ...ctx, ...(await writeDocs(ctx)) });
    const models = (correction) => Object.fromEntries(calls.filter((c) => c.correction === correction).map((c) => [c.path, c.model]));
    assert.deepEqual(models(false), { 'a.md': WRITER, 'new.md': CREATOR });
    assert.deepEqual(models(true), { 'a.md': WRITER, 'new.md': CREATOR });
    assert.ok(calls.every((c) => !c.cache), 'one planned call per model sets no breakpoint, corrections included');
  });

  test('only a model with several planned calls caches, and its corrections read that cache', async () => {
    const { ctx, calls } = setup({ tasks: [task('a.md'), task('new.md', 'create'), task('b.md')] });
    await checkDocs({ ...ctx, ...(await writeDocs(ctx)) });
    assert.equal(calls.length, 6);
    for (const c of calls) assert.equal(c.cache, c.model === WRITER, `${c.path} ${c.model}`);
  });

  test('index updates count as planned calls', async () => {
    const { ctx, calls } = setup({ tasks: [task('a.md'), task('new.md', 'create')], indexTasks: [indexTask('README.md', 'new.md')] });
    await writeDocs(ctx);
    assert.deepEqual(calls.map((c) => [c.path, c.model, c.cache]), [
      ['a.md', WRITER, true],
      ['new.md', CREATOR, false],
      ['README.md', WRITER, true],
    ]);
  });

  test('the first call of each model ends before its others start; limit and order hold', async () => {
    const tasks = [task('a.md'), task('b.md'), task('n1.md', 'create'), task('c.md'), task('n2.md', 'create'), task('d.md')];
    const { ctx, events, stats } = setup({ tasks, cfg: { ...DEFAULTS, writer_concurrency: 2 } });
    const { drafts } = await writeDocs(ctx);
    for (const p of ['b.md', 'c.md', 'd.md']) assert.ok(events.indexOf('end a.md') < events.indexOf(`start ${p}`), p);
    assert.ok(events.indexOf('end n1.md') < events.indexOf('start n2.md'));
    assert.equal(stats.peak, 2);
    assert.deepEqual(drafts.map((d) => [d.path, d.content]), tasks.map((t) => [t.path, `# ${t.path}\n`]));
  });

  test('index updates warm the writer prefix when the first wave held only creates', async () => {
    const tasks = [task('n1.md', 'create'), task('n2.md', 'create')];
    const { ctx, events } = setup({ tasks, indexTasks: [indexTask('x/README.md', 'n1.md'), indexTask('y/README.md', 'n2.md')] });
    await writeDocs(ctx);
    assert.ok(events.indexOf('end x/README.md') < events.indexOf('start y/README.md'));
  });
});
