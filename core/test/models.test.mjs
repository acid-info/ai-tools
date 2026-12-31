import { test } from 'node:test';
import assert from 'node:assert/strict';

import { EXPLICIT_CACHE_MODELS, costOf, effortConfig, isAnthropicModel } from '../models.mjs';
import { parseJsonObject } from '../text.mjs';
import { usageTable } from '../usage.mjs';

test('effort goes where each provider accepts it, and nowhere else', () => {
  assert.deepEqual(effortConfig('claude-opus-5-5', 'medium'), { output_config: { effort: 'medium' } });
  assert.deepEqual(effortConfig('claude-haiku-5-5', 'low'), { output_config: { effort: 'low' } });
  assert.deepEqual(effortConfig('claude-haiku-4-5', 'low'), {});
  assert.deepEqual(effortConfig('claude-haiku-4-5-20251001', 'low'), {});
  assert.deepEqual(effortConfig('gpt-6-luna', 'low'), { reasoning: { effort: 'low' } });
  assert.deepEqual(effortConfig('gpt-4.1', 'low'), {});
  assert.deepEqual(effortConfig('claude-opus-5-5', undefined), {});
  assert.ok(isAnthropicModel('claude-x') && !isAnthropicModel('gpt-6-sol'));
});

test('cost counts cached reads and cache writes at their own rates', () => {
  const usage = { input: 1e6, cacheRead: 1e6, cacheWrite: 1e6, output: 1e6 };
  assert.equal(costOf('claude-opus-5-5', usage), 4 + 0.2 + 5 + 20);
  assert.equal(costOf('no-such-model', usage), null);
});

test('a prompt over the threshold, cached tokens included, is billed at the long rates', () => {
  const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
  const at = (input) => ({ input, cacheRead: 40_000, cacheWrite: 40_000, output: 1e6 });
  close(costOf('claude-haiku-5-5', at(20_000)), 0.002 + 0.0004 + 0.005 + 0.5);
  close(costOf('claude-haiku-5-5', at(20_001)), 5 * (0.0020001 + 0.0004 + 0.005 + 0.5));
  for (const [model, input, cacheRead, output] of [
    ['gpt-6-luna', 0.1, 0.01, 0.5],
    ['gpt-6-sol', 2, 0.2, 10],
    ['gpt-6.1-terra', 1, 0.05, 5],
    ['gpt-6.2-sol', 2, 0.1, 10],
  ]) {
    const prompt = (n) => (n * input + 40_000 * cacheRead + 40_000 * input * 1.25) / 1e6;
    close(costOf(model, at(192_000)), prompt(192_000) + output);
    close(costOf(model, at(192_001)), 2 * prompt(192_001) + 1.5 * output);
  }
});

test('explicit cache mode is for gpt-5.6 and later', () => {
  for (const m of ['gpt-5.6-terra', 'gpt-6-luna', 'gpt-6.2-sol', 'gpt-7', 'gpt-10-x']) assert.ok(EXPLICIT_CACHE_MODELS.test(m), m);
  for (const m of ['gpt-5.3-codex', 'gpt-5.4-2026-03-05', 'gpt-5', 'gpt-4.1', 'o3']) assert.ok(!EXPLICIT_CACHE_MODELS.test(m), m);
});

test('JSON is found in fenced or prose-wrapped answers; inner fences are content', () => {
  assert.deepEqual(parseJsonObject('```json\n{"a":"```x```"}\n```'), { a: '```x```' });
  assert.deepEqual(parseJsonObject('Sure:\n{"a":1}\nDone.'), { a: 1 });
  assert.equal(parseJsonObject('no json here'), null);
  assert.equal(parseJsonObject(undefined), null);
});

test('usage table rows, escaped labels and the unpriced note', () => {
  const lines = usageTable(
    { entries: [{ label: 'a|b', model: 'm', input: 1, cacheRead: 2, output: 3, cost: null }], total: 0.5, unpriced: ['m'] },
    { label: (l) => l.replace('|', '/') }
  );
  assert.equal(lines[2], '| a/b | m | 1 | 2 | 3 | ? |');
  assert.equal(lines.at(-1), 'Total ~$0.5000 (excludes unpriced: m)');
});
