import { approxTokens } from '#core/text.mjs';
import { costLine } from '#core/usage.mjs';

import { checkInBatches } from '../checker.mjs';
import { SCREEN_SYSTEM, parseScreen, screenDocBlock, screenUser } from '../screen.mjs';

export async function screenDocs(ctx) {
  const { callModel, carried, cfg, classified, deletes, from, git, guidelines, log, models, moveCursor, mustRefresh, narrative, nominated, packed, readCurrent, staleCarried, tombstones, usage, warn } = ctx;
  const reasons = new Map(nominated.map((a) => [a.path, a.reason]));
  const stale = new Set(staleCarried.map((s) => s.path));
  const omitted = new Set(packed.omitted);
  const isScreened = (t) =>
    t.action === 'update' &&
    reasons.get(t.path) === t.reason &&
    !stale.has(t.path) &&
    !tombstones.has(t.path) &&
    !t.source_files.some((f) => omitted.has(f)) &&
    approxTokens(readCurrent(t.path)) <= cfg.max_doc_tokens;
  const oldPaths = new Map(classified.docs.map((c) => [c.path, c.oldPath]));
  const ownDiff = (path) => {
    const diff = git(['diff', '-M', `${from}..HEAD`, '--', ...[oldPaths.get(path), path].filter(Boolean)]);
    return /^@@ /m.test(diff) ? diff : '';
  };
  const docs = ctx.tasks.filter(isScreened).map((t) => ({ ...t, current: readCurrent(t.path), ownDiff: ownDiff(t.path) }));
  const { verdicts, failed } = await checkInBatches(docs, {
    budget: cfg.checker_batch_tokens,
    concurrency: cfg.writer_concurrency,
    block: screenDocBlock,
    check: async (batch, i, n) => {
      const res = await callModel(models.screener, n > 1 ? `screen ${i + 1}/${n}` : 'screen', {
        system: SCREEN_SYSTEM,
        blocks: [{ text: screenUser({ guidelines: guidelines.text, narrative, diff: packed.diff, docs: batch }) }],
        maxTokens: cfg.response_max_tokens,
      });
      return parseScreen(res.text);
    },
  });
  for (const f of failed) warn(`screen ${f.error ? `failed (${f.error.message})` : 'returned unparseable output'}; keeping ${f.paths.join(', ')}`);
  const unread = new Set(failed.flatMap((f) => f.paths));
  for (const d of docs) if (!verdicts.has(d.path) && !unread.has(d.path)) warn(`screen gave no verdict for ${d.path}; keeping it`);

  const tasks = [];
  const leftAsIs = [];
  for (const t of ctx.tasks) {
    const v = verdicts.get(t.path);
    if (v?.keep !== false) tasks.push({ ...t, reason: v?.evidence || t.reason });
    else if (!carried.has(t.path)) leftAsIs.push({ path: t.path, evidence: v.evidence });
  }
  if (docs.length) log(`Screen: ${docs.length} doc(s) read, ${ctx.tasks.length - tasks.length} left as they are`);
  for (const d of docs) {
    const v = verdicts.get(d.path);
    if (v) log(`  ${v.keep ? 'keep' : 'skip'} ${d.path}${carried.has(d.path) ? ' (carried)' : ''}: ${v.evidence || 'no evidence given'}`);
  }
  if (!tasks.length && !deletes.length && !mustRefresh) {
    log(costLine(usage));
    moveCursor('No docs affected; nothing to write');
    return { done: true };
  }
  return { tasks, leftAsIs };
}
