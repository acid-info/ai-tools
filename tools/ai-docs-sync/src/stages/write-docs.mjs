import { isTransientError } from '#core/http.mjs';
import { approxTokens, mapConcurrent } from '#core/text.mjs';

import { gateNonEmpty } from '../gates.mjs';
import { renderManifest } from '../manifest.mjs';
import { finaliseIndexTasks } from '../plan.mjs';
import { renderReviewerBlock } from '../triage.mjs';
import { WHOLE_FILE_REQUEST, WRITER_SYSTEM, correctionPart, parseUpdateOutput, parseWriterOutput, writerDocPart, writerPrefix } from '../writer.mjs';

export async function writeDocs(ctx) {
  const { callModel, cfg, decisions, deletedPaths, deletes, earlierByPath, guidelines, heldBack, indexTasks, log, manifest, models, narrative, packed, patches, readCurrent, reviewerRemoved, staleText, tasks, warn } = ctx;
  // 5.8 writer, one call per doc, a shared prefix, concurrency of three
  const prefix = writerPrefix({
    guidelines: guidelines.text,
    narrative,
    diff: packed.diff,
    manifest: renderManifest(manifest.filter((m) => !deletedPaths.has(m.path))),
    stale: staleText,
    reviewer: renderReviewerBlock(decisions),
    deleted: [
      ...deletes.map((d) => ({ path: d.path, reason: d.reason })),
      ...[...reviewerRemoved.values()].map((d) => ({ path: d.path, reason: d.kind === 'renamed' ? `renamed by a reviewer to ${d.to}; link there instead` : 'deleted by a reviewer' })),
    ],
  });
  const patchByPath = new Map(patches.map((p) => [p.path, p]));
  const fits = (a) => {
    const current = readCurrent(a.path);
    if (current == null || approxTokens(current) <= cfg.max_doc_tokens) return true;
    heldBack.push({ path: a.path, reason: 'too large for a full rewrite in v1' });
    return false;
  };
  const writable = tasks.filter(fits);
  log(`Writer: ${writable.length} call(s) planned` + (indexTasks.length ? `, then up to ${indexTasks.length} index update(s)` : '') + (heldBack.length ? `, ${heldBack.length} held back` : ''));
  const docPart = (a) =>
    writerDocPart({
      path: a.path,
      action: a.action,
      reason: a.reason,
      sourcePatches: a.source_files.flatMap((f) => [earlierByPath.get(f)?.patch, patchByPath.get(f)?.patch]).filter(Boolean).join('\n\n'),
      current: readCurrent(a.path) ?? '',
      exemplar: a.exemplar ? { path: a.exemplar.path, content: readCurrent(a.exemplar.path) } : null,
      exemplarTokens: cfg.max_doc_tokens / 2,
    });
  const specFor = (a) => (a.action === 'create' ? models.creator : models.writer);
  const planned = [...writable, ...indexTasks].map((a) => specFor(a).model);
  const cached = new Set(planned.filter((model, i) => planned.indexOf(model) !== i));
  // { content } with content null when unparseable, or { error } once the call's retries are spent.
  // An update whose edits do not apply gets one more call, for the whole file.
  const writeDoc = async (a, correction) => {
    const spec = specFor(a);
    const source = correction?.draft ?? readCurrent(a.path) ?? '';
    const ask = async (label, text) => {
      const r = await callModel(spec, label, {
        system: WRITER_SYSTEM,
        blocks: [{ text: prefix, cache: cached.has(spec.model) }, { text }],
        maxTokens: cfg.writer_max_tokens,
        stream: spec.provider === 'anthropic',
      });
      if (r.truncated) return { content: null, reason: 'output cut off by the token budget' };
      return a.action === 'create' ? { content: parseWriterOutput(r.text) } : parseUpdateOutput(r.text, source);
    };
    try {
      const text = docPart(a) + (correction ? `\n\n${correctionPart({ action: a.action, ...correction })}` : '');
      const first = await ask(`writer ${a.path}`, text);
      if (first.content != null || a.action === 'create') return first;
      warn(`writer ${a.path}: edits not applied (${first.reason}); asking for the whole file`);
      return await ask(`writer ${a.path} (whole-file retry)`, text + WHOLE_FILE_REQUEST);
    } catch (error) {
      warn(`writer ${a.path} failed (${error.message})`);
      return { error };
    }
  };
  const warmed = new Set();
  const writeWave = async (wave) => {
    const first = wave.filter((a) => {
      const { model } = specFor(a);
      return !warmed.has(model) && warmed.add(model);
    });
    const results = new Map();
    for (const batch of [first, wave.filter((a) => !first.includes(a))])
      await mapConcurrent(batch, cfg.writer_concurrency, async (a) => results.set(a, await writeDoc(a)));
    return wave.map((a) => results.get(a));
  };
  const drafts = [];
  const unchanged = [];
  const collect = (wave, written) =>
    wave.forEach((a, i) => {
      if (written[i].error) heldBack.push({ path: a.path, reason: `writer call failed: ${written[i].error.message}` });
      else if (written[i].content == null) heldBack.push({ path: a.path, reason: 'writer output could not be parsed as a fenced file' });
      else {
        const draft = { ...a, content: written[i].content, current: readCurrent(a.path) };
        const { reason } = gateNonEmpty(draft, draft);
        if (reason === 'no change') unchanged.push({ path: a.path, gate: 1, reason });
        else drafts.push(draft);
      }
    });
  // Wave 1, every task but the index updates. The first call of each model warms its cached
  // prefix; the rest run three at a time against it.
  const written = await writeWave(writable);
  // Nothing written and an outage among the causes: fail so the cursor stays put and a later run
  // retries. A request-specific failure (a 400, a timeout) would fail every run, so it is held back.
  if (written.length && written.every((w) => w.error) && written.some((w) => isTransientError(w.error)))
    throw written.find((w) => isTransientError(w.error)).error;
  collect(writable, written);
  // Wave 2, index updates, which need the drafted title of the doc they link.
  const wave2 = finaliseIndexTasks(indexTasks, new Map(drafts.filter((d) => d.action === 'create').map((d) => [d.path, d.content])));
  heldBack.push(...wave2.orphaned);
  const writable2 = wave2.tasks.filter(fits);
  if (writable2.length) {
    log(`Writer: ${writable2.length} index update(s)`);
    collect(writable2, await writeWave(writable2));
  }
  log(`Writer: ${drafts.length} draft(s)` + (unchanged.length ? `, ${unchanged.length} with nothing to change` : '') + (heldBack.length ? `, ${heldBack.length} held back` : ''));
  return { writeDoc, drafts, unchanged };
}
