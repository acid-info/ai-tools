import { approxTokens } from '#core/text.mjs';

import { DEFAULTS } from './config.mjs';
import { DOC_STYLE, UNTRUSTED } from './prompting.mjs';
import { triageUser } from './triage.mjs';

export const WRITER_SYSTEM = `You keep documentation in step with code. You are given the repository guidelines, the change
narrative (why the code changed), the code diff (what changed), the manifest of editable docs,
and then one doc to bring up to date with the reason it was selected. Nobody is there to answer
questions, so work only from what you are given.

Rules for every doc:
- When the narrative and the diff disagree, the diff wins. Mention the disagreement in the doc
  only if it describes current behaviour.
- When the diff makes a statement unknowable (a value now comes from the environment, say), say
  so instead of guessing.
- Keep every relative link that still resolves. Use the manifest for cross-references.
- <earlier_diff>, when present, is code already on the target branch that a discarded edit of
  this doc documented. It is as much ground truth as the diff.
- Never link to a doc listed in <deleted_this_run>. When the task says to remove a link to one,
  remove the link or retarget it to a surviving doc from the manifest.
- <reviewer_decisions>, when present, are a human reviewer's calls on this pull request. Never
  link to a doc a reviewer declined, and keep every existing link to a doc whose delete a
  reviewer reverted: the reviewer wants that doc kept and reachable.
- For a secret (API key, token, signing key, password), name the variable and its requirements
  (length, format, where it is used), never the command or snippet that generates its value
  (\`openssl rand -hex 32\`, say), and no sample secret values. Point the reader to
  \`.env.example\` or their own tooling instead. This holds for every line you add or rewrite,
  even when the old line showed the command.

Updating a doc (Action: update):
- Change only what the diff invalidates. Do not restyle, reorder or "improve" untouched sections.
- Text you add or change follows the writing style below.
- When you have to edit a paragraph, rewrite it around its main point instead of patching words
  one at a time.
- Keep every true fact, command, path and link target, except a command that generates a secret
  on a line you rewrite: drop it.
- Leave passages that already read well alone.

Creating a doc (Action: create):
- Give the page one job: a how-to, a reference or an explanation.
- A README answers these questions in this order, and skips any with nothing specific to say:
  what this is and who it is for; how to run it, with exact commands; where things are, if the
  layout is not obvious; what usually trips people up; where to go next.
- Take the structure and heading depth from the doc in <exemplar> when one is given, else from
  comparable docs in the manifest. Do not copy the exemplar's content, nor its habits: if it uses
  bold-label bullets or hype words, write without them.
- Document only what the diff and the narrative support.

Link fix-ups and index updates (the reason only asks you to add, remove or retarget a link):
- Change only the sentence that holds the link, and keep it reading as a sentence.

${DOC_STYLE}

${UNTRUSTED}

Output for "Action: update": only the passages you change, as one or more edit blocks and nothing
else. No explanation before, between or after them.

<edit>
<find>
the exact current text, copied character for character from <current>
</find>
<replace>
the new text
</replace>
</edit>

- Copy whole lines into <find>, with their indentation, line breaks and markup. Take as few lines
  as you can while the text still appears only once in the doc; add a neighbouring line when it
  would appear twice.
- To insert text, find the line it goes next to and repeat that line in <replace>. To delete text,
  leave <replace> empty.
- Edits must not overlap. Each one is applied to <current>, not to the result of another edit.
- When nothing in the doc needs to change, output only <no_change/>.

Output for "Action: create": the complete new file content, nothing else, inside one fenced block
that opens with four backticks on its own line (\`\`\`\`markdown) and closes with four backticks on
its own line. No explanation before or after the fence. Not a patch.`;

export function renderDeletedBlock(deleted = []) {
  if (!deleted.length) return '';
  return `<deleted_this_run>\n${deleted.map((d) => `- ${d.path}: ${d.reason}`).join('\n')}\n</deleted_this_run>`;
}

// Byte-identical across every writer call of a run; the cache breakpoint, when set, sits after it.
export function writerPrefix({ guidelines, narrative, diff, manifest, stale = '', reviewer = '', deleted = [] }) {
  return [triageUser({ guidelines, narrative, diff, manifest, stale, reviewer }), renderDeletedBlock(deleted)].filter(Boolean).join('\n\n');
}

function truncateTokens(text, tokens) {
  if (approxTokens(text) <= tokens) return text;
  const cut = text.slice(0, tokens * 4);
  return `${cut.slice(0, cut.lastIndexOf('\n') + 1)}[truncated]\n`;
}

export function writerDocPart({ path: p, action, reason, sourcePatches, current, exemplar = null, exemplarTokens = DEFAULTS.max_doc_tokens / 2 }) {
  const parts = [`<task>\nFile: ${p}\nAction: ${action}\nReason selected: ${reason}\n</task>`];
  if (sourcePatches) parts.push(`<source_patches>\n${sourcePatches}\n</source_patches>`);
  parts.push(action === 'create' ? '<current>\n(file does not exist yet)\n</current>' : `<current path="${p}">\n${current}\n</current>`);
  if (action === 'create' && exemplar?.content != null)
    parts.push(`<exemplar path="${exemplar.path}">\n${truncateTokens(exemplar.content, exemplarTokens).replace(/\n$/, '')}\n</exemplar>`);
  return parts.join('\n\n');
}

export function correctionPart({ action, draft, issues }) {
  const list = issues.map((i) => `- [${i.severity}] ${i.note}`).join('\n');
  const output = action === 'create' ? 'Output the complete corrected file as before.' : 'Output edit blocks as before, except that each <find> is copied from <draft> and applied to it.';
  return `<draft>\n${draft}\n</draft>\n\n<checker_issues>\n${list}\n</checker_issues>\n\nRevise your draft to address every "must" issue and any "should" issue you agree with. Apply "should" style notes only to lines you already changed. ${output}`;
}

export const WHOLE_FILE_REQUEST = `\n\nFor this answer, do not output edit blocks. Output the complete new content of the file instead, in the fenced block described under 'Output for "Action: create"'.`;

// Takes the first opening fence and the last closing fence of the same kind and at least the
// same length, so fences inside the doc do not end the block early.
export function parseWriterOutput(text) {
  const src = (text ?? '').replace(/\r\n/g, '\n');
  const open = src.match(/^(`{3,}|~{3,})[^\n]*\n/m);
  if (!open) return null;
  const fenceChar = open[1][0];
  const minLen = open[1].length;
  const bodyStart = open.index + open[0].length;
  const closeRe = new RegExp(`^${fenceChar === '`' ? '`' : '~'}{${minLen},}[ \\t]*$`, 'gm');
  let last = null;
  for (const m of src.slice(bodyStart).matchAll(closeRe)) last = m;
  if (!last) return null;
  const content = src.slice(bodyStart, bodyStart + last.index);
  return content.replace(/\n?$/, '\n');
}

const TAG_RE = /^<(?:edit|find|replace)>|<\/(?:edit|find|replace)>[ \t]*$|^<no_change\/>[ \t]*$/gm;
const EDIT_TAGS = '<edit><find></find><replace></replace></edit>';

function parseWholeFile(out, tags) {
  const open = out.search(/^`{4,}[^`\n]*$/m);
  const close = [...out.matchAll(/^`{4,}[ \t]*$/gm)].at(-1)?.index;
  if (open < 0 || tags[0]?.index < open || tags.at(-1)?.index > close) return null;
  const content = parseWriterOutput(out.slice(open));
  return content != null && content.trimStart().search(TAG_RE) !== 0 ? content : null;
}

function locate(find, source) {
  const lines = find.split('\n').map((l) => RegExp.escape(l)).join('\\r?\\n');
  const re = new RegExp(`${find.startsWith('\n') ? '(?<=^|\\n)' : ''}${lines}${find.endsWith('\n') ? '(?=\\r?\\n)' : ''}`, 'g');
  const first = re.exec(source);
  if (!first) return { reason: 'not found' };
  re.lastIndex = first.index + 1;
  return re.test(source) ? { reason: 'not unique' } : { start: first.index, end: first.index + first[0].length };
}

// The answer to an update, as { content }, or { content: null, reason } when it cannot be applied
// to `source` with certainty: a tag that is also doc text makes the blocks ambiguous.
export function parseUpdateOutput(text, source) {
  const fail = (reason) => ({ content: null, reason });
  const out = (text ?? '').replace(/\r\n/g, '\n');
  const tags = [...out.matchAll(TAG_RE)];
  const whole = parseWholeFile(out, tags);
  if (whole != null) return { content: whole };
  const names = tags.map((t) => t[0].trimEnd()).join('');
  if (names === '<no_change/>') return { content: source };
  if (!tags.length) return fail('no edit block');
  if (names !== EDIT_TAGS.repeat(tags.length / 6)) return fail('malformed edit blocks');
  if (source.search(TAG_RE) >= 0) return fail('the doc itself contains edit tags');
  const body = (i) => out.slice(tags[i].index + tags[i][0].length, tags[i + 1].index).replace(/^\n/, '').replace(/\n$/, '');
  const edits = [];
  for (let i = 0; i < tags.length; i += 6) {
    const find = body(i + 1);
    const replace = body(i + 3);
    const at = find.trim() ? locate(find, source) : { reason: 'empty find' };
    if (at.reason) return fail(`${at.reason}: ${JSON.stringify(find.slice(0, 120))}`);
    const wholeLines = at.start === 0 || source[at.start - 1] === '\n';
    if (!replace && wholeLines) at.end += source.slice(at.end).match(/^\r?\n/)?.[0].length ?? 0;
    const eol = (source.slice(at.start).match(/\r?\n/) ?? source.match(/\r?\n/))?.[0] ?? '\n';
    edits.push({ ...at, replace: replace.replaceAll('\n', eol) });
  }
  edits.sort((a, b) => a.start - b.start);
  if (edits.some((e, i) => i && e.start < edits[i - 1].end)) return fail('overlapping edits');
  let content = '';
  let pos = 0;
  for (const e of edits) {
    content += source.slice(pos, e.start) + e.replace;
    pos = e.end;
  }
  return { content: content + source.slice(pos) };
}
