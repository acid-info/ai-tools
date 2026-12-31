import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeUsageLog } from '#core/usage.mjs';

import { DEFAULTS, pickModels } from '../src/config.mjs';
import { BOT_EMAIL, BOT_NAME, parseNameStatus } from '../src/git.mjs';
import { createRuntime } from '../src/runtime.mjs';
import { parseScreen, screenUser } from '../src/screen.mjs';
import { carryForward } from '../src/stages/carry-forward.mjs';
import { checkDocs } from '../src/stages/check-docs.mjs';
import { gateDocs } from '../src/stages/gate-docs.mjs';
import { publish } from '../src/stages/publish.mjs';
import { readChanges } from '../src/stages/read-changes.mjs';
import { readDocs } from '../src/stages/read-docs.mjs';
import { report } from '../src/stages/report.mjs';
import { screenDocs } from '../src/stages/screen-docs.mjs';
import { triageDocs } from '../src/stages/triage-docs.mjs';
import { writeDocs } from '../src/stages/write-docs.mjs';
import { cfg, tmpRepo } from './helpers.mjs';

const update = (path, reason = `guess about ${path}`) => ({ path, action: 'update', reason, source_files: ['src/a.js'] });
const answer = (docs) => JSON.stringify({ docs });
const keepAll = (paths) => answer(paths.map((path) => ({ path, evidence: '', keep: true })));

function setup({ docs, affected, screen = keepAll, ...over }) {
  const screened = [];
  const calls = [];
  const logs = [];
  const warnings = [];
  const moved = [];
  const diffs = [];
  const paths = Object.keys(docs);
  const ctx = {
    TRIAGE_ONLY: false,
    allMarkdown: paths,
    callModel: async (spec, label, { blocks }) => {
      calls.push({ label, spec });
      if (label === 'triage') return { text: JSON.stringify({ affected, unaffected_reason: 'nothing' }) };
      const batch = [...blocks[0].text.matchAll(/^<doc path="([^"]+)">$/gm)].map((m) => m[1]);
      screened.push(...batch);
      return { text: await screen(batch, blocks[0].text) };
    },
    carried: new Map(),
    cfg: DEFAULTS,
    classified: { code: [{ path: 'src/a.js' }], docs: [] },
    decisions: [],
    earlierPaths: new Set(),
    from: 'abc',
    git: (args) => {
      diffs.push(args);
      return '';
    },
    guidelineFiles: new Set(),
    guidelines: { text: 'be brief' },
    isEditableDoc: () => true,
    isEditableDocPath: () => true,
    log: (m) => logs.push(m),
    manifest: paths.map((path) => ({ path, bytes: docs[path].length, linkDirs: [] })),
    manifestText: 'MANIFEST',
    models: pickModels({ anthropic: 'a', openai: 'o' }),
    moveCursor: (why) => moved.push(why),
    mustRefresh: false,
    narrative: 'why',
    packed: { diff: 'code diff', omitted: [] },
    readCurrent: (p) => docs[p] ?? null,
    reviewerRemoved: new Map(),
    staleCarried: [],
    staleText: '',
    tombstones: new Set(),
    undeleted: new Set(),
    usage: makeUsageLog(),
    warn: (m) => warnings.push(m),
    ...over,
  };
  const run = async () => {
    const out = await triageDocs(ctx);
    return out.done ? out : { ...out, ...(await screenDocs({ ...ctx, ...out })) };
  };
  return { run, screened, calls, logs, warnings, moved, diffs };
}

describe('screen input and parser', () => {
  test('the input has the guidelines, narrative, diff and each doc with its own edits, and no manifest', () => {
    const docs = [
      { path: 'a.md', reason: 'r1', ownDiff: '+new line', current: '# A' },
      { path: 'b.md', reason: 'r2', ownDiff: '', current: '# B' },
    ];
    assert.equal(
      screenUser({ guidelines: 'g', narrative: 'n', diff: 'd', docs }),
      '<guidelines>\ng\n</guidelines>\n\n<narrative>\nn\n</narrative>\n\n<diff>\nd\n</diff>\n\n' +
        '<doc path="a.md">\n<reason>r1</reason>\n<already_changed>\n+new line\n</already_changed>\n<current>\n# A\n</current>\n</doc>\n\n' +
        '<doc path="b.md">\n<reason>r2</reason>\n<already_changed>\n(not touched by this change)\n</already_changed>\n<current>\n# B\n</current>\n</doc>'
    );
  });

  test('only a boolean keep is a verdict', () => {
    const r = parseScreen(answer([{ path: 'a.md', keep: false, evidence: ' fine ' }, { path: 'b.md', keep: 'false' }, { path: 'c.md' }, null, { path: '../x.md', keep: false }]));
    assert.deepEqual([...r], [['a.md', { keep: false, evidence: 'fine' }]]);
    assert.equal(parseScreen('garbage'), null);
    assert.equal(parseScreen('{"docs": {}}'), null);
  });
});

describe('which docs are screened', () => {
  test('a plain update is read with its own diff of the range, by the screen model', async () => {
    const s = setup({ docs: { 'a.md': '# A' }, affected: [update('a.md')] });
    await s.run();
    assert.deepEqual(s.screened, ['a.md']);
    assert.deepEqual(s.diffs, [['diff', '-M', 'abc..HEAD', '--', 'a.md']]);
    assert.deepEqual(s.calls.at(-1), { label: 'screen', spec: { provider: 'openai', model: DEFAULTS.screen_model, effort: DEFAULTS.screen_effort } });
  });

  test('a renamed doc shows only its edits, and a pure rename counts as not touched', async (t) => {
    const text = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join('');
    const root = tmpRepo({ 'old-pure.md': `# Pure\n${text}`, 'old-edited.md': `# Edited\n${text}` });
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const git = (args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: root, encoding: 'utf8' }).trim();
    const commit = () => {
      git(['add', '-A']);
      git(['commit', '-q', '-m', 'change']);
      return git(['rev-parse', 'HEAD']);
    };
    git(['init', '-q']);
    const from = commit();
    renameSync(join(root, 'old-pure.md'), join(root, 'pure.md'));
    renameSync(join(root, 'old-edited.md'), join(root, 'edited.md'));
    const docs = { 'pure.md': `# Pure\n${text}`, 'edited.md': `# Edited\n${text}added\n` };
    writeFileSync(join(root, 'edited.md'), docs['edited.md']);
    commit();
    const changes = parseNameStatus(git(['diff', '--name-status', '-z', '-M', `${from}..HEAD`]));
    let input = '';
    const screen = (paths, sent) => {
      input = sent;
      return keepAll(paths);
    };
    const s = setup({ docs, affected: [update('pure.md'), update('edited.md')], screen, git, from, classified: { code: [{ path: 'src/a.js' }], docs: changes } });
    await s.run();
    const [pure, edited] = [...input.matchAll(/<already_changed>\n([^]*?)\n<\/already_changed>/g)].map((m) => m[1]);
    assert.equal(pure, '(not touched by this change)');
    assert.match(edited, /^rename from old-edited\.md$/m);
    assert.deepEqual(edited.split('\n').filter((l) => /^[+-](?![+-])/.test(l)), ['+added']);
  });

  test('creates, deletes, link fix-ups and index updates are not', async () => {
    const docs = { 'docs/plain.md': '# P', 'docs/gone.md': '# G', 'docs/linker.md': '[g](gone.md)', 'docs/both.md': '[g](gone.md)', 'docs/README.md': '# Index' };
    const affected = [update('docs/plain.md'), update('docs/both.md'), { ...update('docs/new.md'), action: 'create' }, { ...update('docs/gone.md'), action: 'delete' }];
    const s = setup({ docs, affected });
    const out = await s.run();
    assert.deepEqual(s.screened, ['docs/plain.md']);
    assert.deepEqual(out.tasks.map((t) => t.path), ['docs/plain.md', 'docs/both.md', 'docs/new.md', 'docs/linker.md']);
    assert.match(out.tasks[1].reason, /Also remove or retarget the link/);
    assert.deepEqual(out.indexTasks.map((t) => t.path), ['docs/README.md']);
  });

  test('an update that must also link a new doc is not', async () => {
    const s = setup({ docs: { 'docs/README.md': '# Index' }, affected: [update('docs/README.md'), { ...update('docs/new.md'), action: 'create' }] });
    const out = await s.run();
    assert.deepEqual(s.screened, []);
    assert.match(out.tasks[0].reason, /Also link the new doc docs\/new\.md/);
  });

  test('stale, deleted by the rolling branch and oversized docs are not', async () => {
    const docs = { 'stale.md': '# S', 'restore.md': '# R', 'big.md': 'x'.repeat(DEFAULTS.max_doc_tokens * 4 + 1), 'fits.md': 'x'.repeat(DEFAULTS.max_doc_tokens * 4) };
    const affected = Object.keys(docs).map((p) => update(p));
    const s = setup({ docs, affected, staleCarried: [{ path: 'stale.md', kind: 'edit' }], tombstones: new Set(['restore.md']) });
    const out = await s.run();
    assert.deepEqual(s.screened, ['fits.md']);
    assert.deepEqual(out.tasks.map((t) => [t.path, t.reason]), affected.map((a) => [a.path, a.reason]));
  });
});

describe('a diff over budget', () => {
  test('a doc that rests on an omitted file goes to the writer unread', async () => {
    const affected = [{ ...update('a.md'), source_files: ['src/a.js', 'src/big.js'] }, update('b.md')];
    const screen = (paths) => answer(paths.map((path) => ({ path, keep: false, evidence: 'fine' })));
    const s = setup({ docs: { 'a.md': '# A', 'b.md': '# B' }, affected, screen, packed: { diff: 'code diff', omitted: ['src/big.js'] } });
    const out = await s.run();
    assert.deepEqual(s.screened, ['b.md']);
    assert.deepEqual(out.tasks, [affected[0]]);
    assert.deepEqual(s.warnings, []);
  });
});

describe('screen verdicts', () => {
  test('keep: false drops a doc, evidence replaces the reason, and empty evidence does not', async () => {
    const docs = { 'a.md': '# A', 'b.md': '# B', 'c.md': '# C' };
    const screen = () =>
      answer([
        { path: 'a.md', keep: true, evidence: '"Port 3000" is wrong' },
        { path: 'b.md', keep: false, evidence: 'already says 8080' },
        { path: 'c.md', keep: true, evidence: '' },
      ]);
    const s = setup({ docs, affected: Object.keys(docs).map((p) => update(p)), screen });
    const out = await s.run();
    assert.deepEqual(out.tasks, [update('a.md', '"Port 3000" is wrong'), update('c.md')]);
    assert.deepEqual(out.leftAsIs, [{ path: 'b.md', evidence: 'already says 8080' }]);
    assert.ok(s.logs.includes('  skip b.md: already says 8080'));
    assert.deepEqual([s.warnings, s.moved], [[], []]);
  });

  const outage = () => {
    throw Object.assign(new Error('HTTP 503'), { status: 503 });
  };
  for (const [name, screen, warning] of [
    ['an outage', outage, /screen failed \(HTTP 503\); keeping a\.md/],
    ['unparseable output', () => 'garbage', /screen returned unparseable output; keeping a\.md/],
    ['a doc missing from the answer', () => answer([]), /screen gave no verdict for a\.md; keeping it/],
  ])
    test(`${name} keeps the doc, with one warning`, async () => {
      const s = setup({ docs: { 'a.md': '# A' }, affected: [update('a.md')], screen });
      const out = await s.run();
      assert.deepEqual([out.tasks, out.leftAsIs], [[update('a.md')], []]);
      assert.equal(s.warnings.length, 1);
      assert.match(s.warnings[0], warning);
    });

  test('batches by tokens, and a failed batch keeps only its own docs', async () => {
    const docs = { 'a.md': 'a'.repeat(400), 'b.md': 'b'.repeat(400) };
    const screen = (batch) => (batch[0] === 'a.md' ? outage() : answer(Object.keys(docs).map((path) => ({ path, keep: false, evidence: 'fine' }))));
    const s = setup({ docs, affected: Object.keys(docs).map((p) => update(p)), screen, cfg: { ...DEFAULTS, checker_batch_tokens: 150 } });
    const out = await s.run();
    assert.deepEqual(s.calls.map((c) => c.label), ['triage', 'screen 1/2', 'screen 2/2']);
    assert.deepEqual(out.tasks.map((t) => t.path), ['a.md']);
    assert.deepEqual(out.leftAsIs.map((d) => d.path), ['b.md']);
  });
});

describe('ending the run', () => {
  const dropAll = (paths) => answer(paths.map((path) => ({ path, keep: false, evidence: 'fine' })));
  const one = { docs: { 'a.md': '# A' }, affected: [update('a.md')], screen: dropAll };

  for (const [name, over] of [['nothing affected', { ...one, affected: [] }], ['every doc dropped', one]])
    test(`${name}: logs the cost, moves the cursor and stops`, async () => {
      const s = setup(over);
      assert.equal((await s.run()).done, true);
      assert.deepEqual(s.moved, ['No docs affected; nothing to write']);
      assert.match(s.logs.at(-1), /cost/i);
      assert.equal(s.calls.length, over.affected.length + 1);
    });

  test('a delete or a PR that needs a refresh keeps the run going', async () => {
    const refresh = setup({ ...one, mustRefresh: true });
    const out = await refresh.run();
    assert.deepEqual([out.done, out.tasks, refresh.moved], [undefined, [], []]);
    const del = setup({ docs: { 'a.md': '# A', 'gone.md': '# G' }, affected: [update('a.md'), { ...update('gone.md'), action: 'delete' }], screen: dropAll });
    const kept = await del.run();
    assert.deepEqual([kept.done, kept.tasks, kept.deletes.length], [undefined, [], 1]);
  });

  test('TRIAGE_ONLY stops before any screen call', async () => {
    const s = setup({ ...one, TRIAGE_ONLY: true });
    assert.deepEqual(await s.run(), { done: true });
    assert.deepEqual([s.calls.map((c) => c.label), s.moved], [['triage'], []]);
  });
});

describe('a doc the rolling branch already edits', () => {
  async function runStages(t, keep) {
    const root = tmpRepo({ 'docs/carried.md': '# Carried\n\nPort 3000.\n', 'docs/other.md': '# Other\n\nPort 3000.\n', 'docs/fine.md': '# Fine\n', 'a.js': 'port 3000\n' });
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const sh = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }).trim();
    const commit = (name, email) => {
      sh('add', '-A');
      sh('-c', `user.name=${name}`, '-c', `user.email=${email}`, 'commit', '-q', '-m', 'change');
      return sh('rev-parse', 'HEAD');
    };
    sh('init', '-q', '-b', 'develop');
    const from = commit('T', 't@example.com');
    writeFileSync(join(root, 'docs/carried.md'), '# Carried\n\nPort 8080.\n');
    sh('update-ref', 'refs/remotes/origin/docs/repo/sync', commit(BOT_NAME, BOT_EMAIL));
    sh('reset', '-q', '--hard', from);
    writeFileSync(join(root, 'a.js'), 'port 8080\n');
    const head = commit('T', 't@example.com');

    const rt = createRuntime({ root, githubToken: 't', usage: null, log: () => {}, warn: () => {}, debug: () => {} });
    const paths = ['docs/carried.md', 'docs/other.md', 'docs/fine.md'];
    const writes = [];
    const moved = [];
    const logs = [];
    let screenInput = '';
    let tree;
    const ctx = {
      ...rt,
      git: (args, opts) => {
        const out = rt.git(args, opts);
        if (args[0] === 'write-tree') tree = out;
        return out;
      },
      gh: async (path, { method = 'GET', body } = {}) => {
        if (method === 'GET') return path.includes('/pulls?') ? [{ number: 7, body: '' }] : [];
        writes.push({ path, body });
        if (path.endsWith('/git/blobs')) return { sha: rt.git(['hash-object', '--stdin'], { input: Buffer.from(body.content, 'base64') }) };
        return { sha: path.endsWith('/git/trees') ? tree : 'c'.repeat(40) };
      },
      callModel: async (spec, label, { blocks }) => {
        if (label === 'triage') return { text: JSON.stringify({ affected: paths.map((p) => update(p)) }) };
        if (label === 'checker') return { text: '{"files": []}' };
        if (label.startsWith('writer')) return { text: '````markdown\n# Other\n\nPort 9090.\n````' };
        screenInput = blocks[0].text;
        return { text: answer(paths.map((path) => ({ path, keep: keep.includes(path), evidence: `read ${path}` }))) };
      },
      pushWithToken: () => writes.push({ path: 'push' }),
      moveCursor: (why) => moved.push(why),
      log: (m) => logs.push(m),
      warn: () => {},
      REPO: 'o/r',
      TARGET_BRANCH: 'develop',
      ROOT: root,
      cfg: { ...cfg(), label: '' },
      models: pickModels({ anthropic: 'a', openai: 'o' }),
      usage: makeUsageLog(),
      isEditableDocPath: (p) => p.endsWith('.md'),
      isEditableDoc: (p) => p.endsWith('.md'),
      isIgnored: () => false,
      isAncestor: () => true,
      pushUrl: 'unused',
      head,
      from,
      count: 1,
      capped: false,
    };
    for (const stage of [readChanges, carryForward, readDocs, triageDocs, screenDocs, writeDocs, checkDocs, gateDocs, report, publish]) {
      const out = await stage(ctx);
      if (out?.done) break;
      Object.assign(ctx, out);
    }
    return { screenInput, writes, moved, logs, show: (p) => sh('show', `${tree}:${p}`) };
  }

  test('is read in its rolling-branch version and, when dropped, stays in the commit and the carried section', async (t) => {
    const r = await runStages(t, ['docs/other.md']);
    assert.match(r.screenInput, /<doc path="docs\/carried\.md">[^]*?<current>\n# Carried\n\nPort 8080\./);
    assert.equal(r.show('docs/carried.md'), '# Carried\n\nPort 8080.');
    assert.equal(r.show('docs/other.md'), '# Other\n\nPort 9090.');
    const { body } = r.writes.find((w) => w.path === '/repos/o/r/pulls/7').body;
    assert.match(body, /#### Carried forward from earlier runs \(unchanged this run\)\n- `docs\/carried\.md`\n/);
    assert.match(body, /#### Read and left as they are\n- `docs\/fine\.md`: read docs\/fine\.md\n\n/);
    assert.equal(body.split('\n').filter((l) => l.startsWith('- `docs/carried.md`')).length, 1);
    assert.ok(r.logs.includes('  skip docs/carried.md (carried): read docs/carried.md'));
  });

  test('leaves the open PR alone when every doc is dropped', async (t) => {
    const r = await runStages(t, []);
    assert.deepEqual([r.writes, r.moved], [[], ['No docs affected; nothing to write']]);
  });
});
