import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { triageUser } from '../src/triage.mjs';
import { WRITER_SYSTEM, parseUpdateOutput, parseWriterOutput, writerPrefix } from '../src/writer.mjs';

describe('writer output parser', () => {
  test('takes the outer four-backtick fence even with inner code fences', () => {
    const out = 'Sure.\n````markdown\n# Title\n\n```bash\nnpm test\n```\n\nEnd.\n````\nDone.';
    assert.equal(parseWriterOutput(out), '# Title\n\n```bash\nnpm test\n```\n\nEnd.\n');
  });
  test('tolerates a three-backtick fence by taking the last closing fence', () => {
    const out = '```md\n# T\n```js\nx\n```\ntail\n```';
    assert.equal(parseWriterOutput(out), '# T\n```js\nx\n```\ntail\n');
  });
  test('rejects output with no fence or no closing fence', () => {
    assert.equal(parseWriterOutput('# Just prose'), null);
    assert.equal(parseWriterOutput('````\nunclosed'), null);
  });
});

const edit = (find, replace) => `<edit>\n<find>\n${find}\n</find>\n<replace>\n${replace}\n</replace>\n</edit>`;

describe('update output parser', () => {
  const source = '# T\n\nPort 3000.\n\n- a\n- b\n- c\n\nEnd.\n';
  const apply = (text, src = source) => parseUpdateOutput(text, src).content;
  const refused = (text, reason, src = source) => {
    const r = parseUpdateOutput(text, src);
    assert.equal(r.content, null);
    assert.match(r.reason, reason);
  };

  test('applies edits in any order to the source and ignores text around them', () => {
    const out = `Here.\n\n${edit('End.', 'Port 3000.')}\nand\n${edit('Port 3000.', 'Port $& 4000.')}\nDone.`;
    assert.equal(apply(out), '# T\n\nPort $& 4000.\n\n- a\n- b\n- c\n\nPort 3000.\n');
  });
  test('accepts tags on the same line as the text', () => {
    assert.equal(apply('<edit>\n<find>- b</find>\n<replace>- B</replace>\n</edit>'), source.replace('- b', '- B'));
    assert.equal(apply('<edit>\n<find>\n- b\n</find>\n<replace></replace>\n</edit>'), source.replace('- b\n', ''));
  });
  test('an empty replace takes the line break of whole lines only', () => {
    assert.equal(apply(edit('- a\n- b', '')), source.replace('- a\n- b\n', ''));
    assert.equal(apply('<edit>\n<find>\n- b\n</find>\n<replace>\n</replace>\n</edit>'), source.replace('- b\n', ''));
    assert.equal(apply(edit(' 3000.', '')), source.replace(' 3000.', ''));
  });
  test('refuses a find that is missing, repeated or empty, and overlapping edits', () => {
    refused(edit('Port 1.', 'x'), /^not found: "Port 1\."/);
    refused(edit('- ', 'x'), /^not unique/);
    refused(edit('aa', 'x'), /^not unique/, 'aaa\n');
    refused(edit('', 'x'), /^empty find/);
    refused(edit('- a\n- b', 'x') + '\n' + edit('- b\n- c', 'y'), /^overlapping/);
    refused(edit('- a', 'x') + '\n' + edit('Port 1.', 'y'), /^not found/);
  });
  test('a blank line at the edge of a find has to exist, so no two lines are joined', () => {
    refused(edit('- a\n', 'x'), /^not found/);
    refused(edit('\n- b', 'x'), /^not found/);
    assert.equal(apply(edit('Port 3000.\n', 'x\n')), source.replace('Port 3000.', 'x'));
  });
  test('refuses a find without its indentation when the edit adds or removes lines', () => {
    const nested = '- a\n  - b\n';
    refused(edit('- b', '- b\n- c'), /^indentation left out: "- b"/, nested);
    refused(edit('- b', ''), /^indentation left out/, nested);
    assert.equal(apply(edit('  - b', '  - b\n  - c'), nested), '- a\n  - b\n  - c\n');
    assert.equal(apply(edit('- b', '- B'), nested), '- a\n  - B\n');
  });
  test('keeps the line endings of the doc', () => {
    const crlf = source.replaceAll('\n', '\r\n');
    assert.equal(apply(edit('- a\n- b', '- a\n- x\n- b'), crlf), crlf.replace('- a\r\n', '- a\r\n- x\r\n'));
    assert.equal(apply(edit('- a\n- b', ''), crlf), crlf.replace('- a\r\n- b\r\n', ''));
    assert.equal(apply(edit('- b', '- B').replaceAll('\n', '\r\n')), source.replace('- b', '- B'));
    assert.equal(apply(edit('b', 'x\ny'), 'a\r\nb\nc\r\n'), 'a\r\nx\ny\nc\r\n');
  });
  test('matches a backslash followed by n literally', () => {
    assert.equal(apply(edit('split("\\n")', 'lines()'), 'Use split("\\n").\n'), 'Use lines().\n');
  });
  test('<no_change/> returns the source, and is refused next to edits', () => {
    assert.equal(apply('Nothing to do.\n<no_change/>\n'), source);
    assert.equal(apply('````\n<no_change/>\n````'), source);
    refused(`${edit('- a', 'x')}\n<no_change/>`, /^malformed/);
  });
  test('accepts a whole file in a four-backtick fence, even one that documents edit blocks', () => {
    const doc = `# New\n\n\`\`\`\n${edit('a', 'b')}\n\`\`\`\n`;
    assert.equal(apply(`\`\`\`\`markdown\n${doc}\`\`\`\``), doc);
  });
  test('never takes a fence inside or before the edits for the whole file', () => {
    assert.equal(apply(edit('End.', '````md\nx\n````')), source.replace('End.', '````md\nx\n````'));
    assert.equal(apply(`\`\`\`\`\nquoted\n\`\`\`\`\n${edit('- a', 'x')}`), source.replace('- a', 'x'));
    assert.equal(apply(`\`\`\`\`\n${edit('- a', 'x')}\n\`\`\`\``), source.replace('- a', 'x'));
    assert.equal(apply('````\nquoted\n````\n<no_change/>'), source);
    refused('```bash\nnpm test\n```', /^no edit block/);
  });
  test('edit tags in the text or in the doc make the edits unusable', () => {
    refused(edit('End.', edit('a', 'b')), /^malformed/);
    refused(edit('End.', 'x\n</replace>'), /^malformed/);
    const doc = `old\n\n${edit('one', 'two')}\n\n${edit('three', 'four')}\n`;
    refused(edit('two\n</replace>\n</edit>\n\n<edit>\n<find>\nthree', 'x'), /./, doc);
    refused(edit('old', 'new'), /^the doc itself contains edit tags/, doc);
    assert.equal(apply(edit('Old.', 'New.'), 'The `<edit>` and `</find>` tags.\nOld.\n'), 'The `<edit>` and `</find>` tags.\nNew.\n');
  });
  test('refuses blocks cut in the middle', () => {
    refused(`${edit('- a', 'x')}\n<edit>\n<find>\n- b`, /^malformed/);
    refused('', /^no edit block/);
    refused(undefined, /^no edit block/);
  });
});

describe('writer prefix and deletes', () => {
  test('the prefix lists deletes after everything triage saw, and nothing when there are none', () => {
    const base = { guidelines: 'g', narrative: 'n', diff: 'd', manifest: 'm' };
    const prefix = writerPrefix({ ...base, deleted: [{ path: 'docs/gone.md', reason: 'app removed' }] });
    assert.ok(prefix.startsWith(triageUser(base)));
    assert.ok(prefix.endsWith('<deleted_this_run>\n- docs/gone.md: app removed\n</deleted_this_run>'));
    assert.equal(writerPrefix({ ...base, deleted: [] }), triageUser(base));
    assert.match(WRITER_SYSTEM, /Never link to a doc listed in <deleted_this_run>/);
  });
});
