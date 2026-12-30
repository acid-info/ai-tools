import { canonicalise } from '#core/paths.mjs';
import { parseJsonObject } from '#core/text.mjs';

import { UNTRUSTED } from './prompting.mjs';

export const SCREEN_SYSTEM = `You decide whether documentation files still need an edit after a code change. An earlier step
picked these docs without reading them, so many are fine as they are. You are given the
repository's guidelines, the change narrative, the code diff and, for each doc, why it was picked,
its full current text in <current>, and in <already_changed> the edits the same change already made
to it.

When <already_changed> shows edits, the author has updated this doc for this change. Keep it only
when <current> still states something the diff makes false, or leaves out something the diff adds to
a list, table or set of steps that the doc gives in full. Never keep it to add detail or to say the
same thing better.

When the change did not touch the doc, keep it when <current>:
- states something the diff makes false,
- lacks a fact that its scope covers: it lists the variables, endpoints, commands, files or steps
  of a kind and the diff adds one, or
- explains the area the diff changes and does not mention new behaviour, configuration or a
  consequence (a failure mode, a limit, a step that cannot be undone, a new requirement) that
  someone relying on this doc to run, change or debug that area would need.

Skip a doc when the subject belongs to another doc or the doc points elsewhere for it, and when the
change has no effect a reader of this doc would notice (tests, formatting, a refactor). Judge the
text, not the reason: the reason is a guess.
${UNTRUSTED}

Respond with only a JSON object, no markdown fences:
{ "docs": [ { "path": "docs/x.md", "evidence": "the wrong line quoted, or the missing fact and the section it belongs in, or why nothing is missing", "keep": true | false } ] }`;

export const screenDocBlock = (d) =>
  `<doc path="${d.path}">\n<reason>${d.reason}</reason>\n<already_changed>\n${d.ownDiff || '(not touched by this change)'}\n</already_changed>\n<current>\n${d.current}\n</current>\n</doc>`;

export function screenUser({ guidelines = '', narrative, diff, docs }) {
  return [
    guidelines ? `<guidelines>\n${guidelines}\n</guidelines>` : '',
    `<narrative>\n${narrative}\n</narrative>`,
    `<diff>\n${diff}\n</diff>`,
    ...docs.map(screenDocBlock),
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function parseScreen(text) {
  const parsed = parseJsonObject(text);
  if (!Array.isArray(parsed?.docs)) return null;
  const docs = new Map();
  for (const d of parsed.docs) {
    const p = canonicalise(d?.path);
    if (p && typeof d.keep === 'boolean') docs.set(p, { keep: d.keep, evidence: String(d.evidence ?? '').trim() });
  }
  return docs;
}
