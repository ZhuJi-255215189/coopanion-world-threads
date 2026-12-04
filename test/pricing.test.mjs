import test from 'node:test';
import assert from 'node:assert/strict';
import { chargeFor, isPeak } from '../src/pricing.ts';

test('DeepSeek 非峰时价格与 Core 的 Charge 结构', () => {
  // 2026-11-28 是周六，任何时刻都是非峰时。
  const at = new Date('2026-11-28T12:00:00Z');
  const charge = chargeFor('deepseek-flash', {
    promptTokens: 2_000_000,
    cacheHitTokens: 1_000_000,
    cacheMissTokens: 1_000_000,
    completionTokens: 500_000,
  }, at);
  assert.ok(charge);
  assert.equal(charge.quote.currency, 'USD');
  assert.equal(charge.quote.basis, 'marginal');
  assert.equal(charge.meaning, undefined);
  assert.ok(Math.abs(charge.amount - 0.453) < 1e-12, `amount=${charge.amount}`);
  assert.equal(charge.knownAmount, charge.amount);
  assert.deepEqual(charge.missing, []);
  assert.equal(charge.quote.capturedAt, at.toISOString());
  assert.equal(charge.lines.find((line) => line.meter === 'cachedInput').amount, 0.003);
  assert.equal(charge.lines.find((line) => line.meter === 'uncachedInput').amount, 0.15);
  assert.equal(charge.lines.find((line) => line.meter === 'output').amount, 0.3);
});

test('DeepSeek 峰时（UTC 工作日 01:00–04:00 / 06:00–10:00）双倍', () => {
  // 2026-11-27 是周五。
  assert.equal(isPeak(new Date('2026-11-27T02:00:00Z')), true);
  assert.equal(isPeak(new Date('2026-11-27T07:30:00Z')), true);
  assert.equal(isPeak(new Date('2026-11-27T04:00:00Z')), false);
  assert.equal(isPeak(new Date('2026-11-28T02:00:00Z')), false); // 周六
  const peak = chargeFor('deepseek-flash', {
    promptTokens: 1_000_000, cacheHitTokens: 0, cacheMissTokens: 1_000_000, completionTokens: 1_000_000,
  }, new Date('2026-11-27T02:00:00Z'));
  assert.ok(peak);
  assert.ok(Math.abs(peak.amount - (0.15 * 2 + 0.6 * 2)) < 1e-12, `amount=${peak.amount}`);
});

test('不认识的模型不报价', () => {
  const charge = chargeFor('some-other-model', {
    promptTokens: 100, cacheHitTokens: 0, cacheMissTokens: 100, completionTokens: 10,
  });
  assert.equal(charge, null);
});
