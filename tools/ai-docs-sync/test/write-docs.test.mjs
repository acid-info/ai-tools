import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { sleep } from '#core/http.mjs';

import { DEFAULTS, pickModels } from '../src/config.mjs';
import { checkDocs } from '../src/stages/check-docs.mjs';
import { gateDocs } from '../src/stages/gate-docs.mjs';
import { writeDocs } from '../src/stages/write-docs.mjs';
import { WRITER_SYSTEM } from '../src/writer.mjs';

const WRITER = DEFAULTS.writer_model;
const CREATOR = DEFAULTS.create_model;
const task = (path, action = 'update') => ({ path, action, reason: 'r', source_files: [] });
const indexTask = (path, createPath) => ({ ...task(path), dependsOn: [createPath], links: [{ path: createPath, why: 'r' }] });

const edit = (find, replace) => `<edit>\n<find>\n${find}\n</find>\n<replace>\n${replace}\n</replace>\n</edit>`;
const fenced = (content) => `\`\`\`\`markdown\n${content}\`\`\`\``;

function setup({ tasks, indexTasks = [], cfg = DEFAULTS, answer }) {
  const calls = [];
  const warnings = [];
  const checked = [];
  const events = [];
  let inFlight = 0;
  const stats = { peak: 0 };
  const ctx = {
    callModel: async (spec, label, { system, blocks }) => {
      if (label.startsWith('checker')) {
        checked.push(...[...blocks[0].text.matchAll(/<doc path="([^"]+)"/g)].map((m) => m[1]));
        const files = tasks.map((t) => ({ path: t.path, verdict: 'revise', issues: [{ severity: 'must', note: 'wrong' }] }));
        return { text: JSON.stringify({ files }) };
      }
      const path = label.replace('writer ', '').replace(' (whole-file retry)', '');
      const call = { path, label, system, text: blocks[1].text, model: spec.model, cache: blocks[0].cache, correction: blocks[1].text.includes('<checker_issues>') };
      calls.push(call);
      events.push(`start ${path}`);
      stats.peak = Math.max(stats.peak, ++inFlight);
      await sleep(5);
      inFlight--;
      events.push(`end ${path}`);
      const text = answer?.(call) ?? fenced(`# ${path}\n`);
      return typeof text === 'string' ? { text } : text;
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
    warn: (m) => warnings.push(m),
  };
  return { ctx, calls, checked, events, stats, warnings };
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

describe('update output', () => {
  const one = [task('a.md')];
  const fails = (answers) => {
    const queue = [...answers];
    return () => queue.shift();
  };

  test('edits become a full draft in one call, and every call has the same system prompt', async () => {
    const { ctx, calls, warnings } = setup({
      tasks: [task('a.md'), task('new.md', 'create')],
      answer: ({ path }) => (path === 'a.md' ? edit('# Old', '# New') : undefined),
    });
    const { drafts } = await writeDocs(ctx);
    assert.deepEqual(drafts.map((d) => [d.path, d.content]), [['a.md', '# New\n'], ['new.md', '# new.md\n']]);
    assert.equal(calls.length, 2);
    assert.ok(calls.every((c) => c.system === WRITER_SYSTEM));
    assert.deepEqual(warnings, []);
  });

  test('edits that do not apply cost one labelled call for the whole file', async () => {
    const { ctx, calls, warnings } = setup({ tasks: one, answer: fails([edit('# Gone', 'x'), fenced('# Whole\n')]) });
    const { drafts } = await writeDocs(ctx);
    assert.deepEqual(drafts.map((d) => d.content), ['# Whole\n']);
    assert.deepEqual(calls.map((c) => c.label), ['writer a.md', 'writer a.md (whole-file retry)']);
    assert.equal(calls[1].system, WRITER_SYSTEM);
    assert.match(calls[1].text, /do not output edit blocks\. Output the complete new content of the file/);
    assert.deepEqual(warnings, ['writer a.md: edits not applied (not found: "# Gone"); asking for the whole file']);
  });

  test('truncated output is never applied, for an update or a create', async () => {
    const cut = { text: edit('# Old', '# New'), truncated: true };
    const update = setup({ tasks: one, answer: fails([cut, { text: fenced('# Cut\n'), truncated: true }]) });
    assert.deepEqual((await writeDocs(update.ctx)).drafts, []);
    assert.match(update.warnings[0], /edits not applied \(output cut off by the token budget\)/);
    assert.deepEqual(update.ctx.heldBack, [{ path: 'a.md', reason: 'writer output could not be parsed as a fenced file' }]);

    const create = setup({ tasks: [task('new.md', 'create')], answer: () => ({ text: fenced('# Cut\n'), truncated: true }) });
    assert.deepEqual((await writeDocs(create.ctx)).drafts, []);
    assert.equal(create.calls.length, 1);
  });

  test('a failed whole-file retry holds the doc back', async () => {
    const { ctx, calls } = setup({ tasks: one, answer: () => 'sorry' });
    assert.deepEqual((await writeDocs(ctx)).drafts, []);
    assert.equal(calls.length, 2);
    assert.equal(ctx.heldBack.length, 1);
  });

  test('a doc with nothing to change skips the checker and is listed as a "no change" drop', async () => {
    const deletes = [{ path: 'gone.md', action: 'delete', reason: 'r', source_files: [], current: '# Gone\n' }];
    const tasks = [task('a.md'), { ...task('fix.md'), dependsOn: ['gone.md'] }, task('new.md', 'create')];
    const { ctx, checked } = setup({
      tasks,
      indexTasks: [indexTask('README.md', 'new.md')],
      answer: ({ path }) => (path === 'new.md' ? undefined : path === 'a.md' ? edit('# Old', '# New') : '<no_change/>'),
    });
    Object.assign(ctx, { deletes });
    Object.assign(ctx, await writeDocs(ctx));
    assert.deepEqual(ctx.unchanged.map((u) => u.path), ['fix.md', 'README.md']);
    Object.assign(ctx, await checkDocs(ctx));
    assert.deepEqual(checked, ['a.md', 'new.md', 'gone.md']);
    const files = { 'a.md': '# Old\n', 'fix.md': '[g](gone.md)\n', 'README.md': '# Old\n', 'gone.md': '# Gone\n' };
    const out = await gateDocs({
      ...ctx,
      ROOT: '/nonexistent',
      allMarkdown: Object.keys(files),
      carried: new Map(),
      guidelineFiles: new Set(),
      isEditableDoc: () => true,
      isNewDoc: () => false,
      makeFormatter: () => ({ mode: 'off' }),
      readCheckout: (p) => files[p] ?? null,
      readCurrent: (p) => files[p] ?? null,
      tombstones: new Set(),
    });
    assert.deepEqual(out.dropped, [
      { path: 'fix.md', gate: 1, reason: 'no change' },
      { path: 'README.md', gate: 1, reason: 'no change' },
    ]);
    assert.deepEqual(out.kept.map((k) => k.path).sort(), ['a.md', 'new.md']);
    assert.deepEqual(out.kept.find((k) => k.path === 'new.md').flags.map((f) => f.kind), ['unlinked_new_doc']);
    assert.deepEqual(out.keptDeletes.map((d) => [d.path, d.flags]), [['gone.md', [{ kind: 'broken_inbound_links', detail: ['fix.md'] }]]]);
  });

  test('a correction applies to the draft, and so does its whole-file retry', async () => {
    const { ctx, calls } = setup({ tasks: one, answer: fails([edit('# Old', '# Draft'), edit('# Draft', '# Fixed')]) });
    const { candidates } = await checkDocs({ ...ctx, ...(await writeDocs(ctx)) });
    assert.deepEqual(candidates.map((c) => [c.content, c.corrected, c.declined]), [['# Fixed\n', true, false]]);
    assert.equal(calls.length, 2);

    const retried = setup({ tasks: one, answer: fails([edit('# Old', '# Draft'), edit('# Old', 'x'), fenced('# Whole\n')]) });
    const out = await checkDocs({ ...retried.ctx, ...(await writeDocs(retried.ctx)) });
    assert.deepEqual(out.candidates.map((c) => [c.content, c.corrected]), [['# Whole\n', true]]);
    assert.match(retried.calls[2].text, /<checker_issues>[^]*do not output edit blocks/);
  });

  test('a correction that changes nothing or fails keeps the draft and is not reported as corrected', async () => {
    const run = async (...answers) => {
      const { ctx } = setup({ tasks: one, answer: fails([edit('# Old', '# Draft'), ...answers]) });
      const { candidates } = await checkDocs({ ...ctx, ...(await writeDocs(ctx)) });
      return candidates.map((c) => [c.content, c.corrected, c.declined]);
    };
    assert.deepEqual(await run('<no_change/>'), [['# Draft\n', false, true]]);
    assert.deepEqual(await run('sorry', 'sorry'), [['# Draft\n', false, false]]);
  });
});
