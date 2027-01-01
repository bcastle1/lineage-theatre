import test from 'node:test';
import assert from 'node:assert/strict';
import { createFalPricing, hybridCostCents } from '../api/_lib/fal-pricing.mjs';
import { FAL_MODELS } from '../api/_lib/fal-client.mjs';

const speech = [FAL_MODELS.seedance26, FAL_MODELS.seedance26Text];
const action = [FAL_MODELS.kling45, FAL_MODELS.kling45Text];
const prices = () => [
  ...speech.map(endpoint_id => ({ endpoint_id, currency: 'USD', unit: '1000 tokens', unit_price: 0.0234 })),
  ...action.map(endpoint_id => ({ endpoint_id, currency: 'USD', unit: 'seconds', unit_price: 0.246 })),
];
const rates = { videoMicroUsdPerSecond: 1_300_000, actionMicroUsdPerSecond: 246_000, referenceMicroUsd: 0 };

test('hybrid pricing uses the production account and never falls back to the historical Kling account', async t => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { FAL_KLING_KEY: 'fixture-historical' };
  const read = createFalPricing({ fetchImpl: async (url, options) => {
    assert.equal(options.headers.Authorization, 'Key fixture-production');
    return Response.json({ prices: prices() });
  } });
  await assert.rejects(read('hybrid'), /not configured/);
  process.env.FAL_KEY = 'fixture-production';
  assert.equal((await read('hybrid')).actionMicroUsdPerSecond, rates.actionMicroUsdPerSecond);
});

test('hybrid pricing checks all four endpoints together and refreshes after one minute', async () => {
  let now = Date.parse('2027-01-01T00:00:00Z'), calls = 0, changed = false;
  const read = createFalPricing({ key: model => 'fixture-' + model, now: () => now, fetchImpl: async (url, options) => {
    calls++;
    const endpoints = new URL(url).searchParams.getAll('endpoint_id');
    assert.deepEqual(endpoints.sort(), [
      'bytedance/seedance-2.6/reference-to-video', 'bytedance/seedance-2.6/text-to-video',
      'kling/v4.5-preview/reference-to-video', 'kling/v4.5-preview/text-to-video',
    ]);
    assert.equal(options.headers.Authorization, 'Key fixture-hybrid');
    assert.equal(options.redirect, 'error');
    const rows = prices();
    if (changed) rows[3].unit_price += 0.01;
    return Response.json({ prices: rows.reverse() });
  } });
  const { pricingVersion, expiresAt, ...quote } = await read('hybrid');
  assert.deepEqual(quote, rates);
  assert.match(pricingVersion, /seedance-2\.6-kling-4\.5-preview/);
  assert.equal(Date.parse(expiresAt), now + 86_400_000);
  now += 59_999;
  await read('hybrid');
  assert.equal(calls, 1);
  now++;
  changed = true;
  await assert.rejects(read('hybrid'), /pricing changed/);
  changed = false;
  assert.equal(Date.parse((await read('hybrid')).expiresAt), now + 86_400_000);
  assert.equal(calls, 3);
});

test('a missing, duplicated or changed price on any hybrid endpoint blocks the quote', async () => {
  for (const i of prices().keys()) {
    for (const mutate of [rows => rows.splice(i, 1), rows => rows.push(rows[i]), rows => { rows[i].unit_price += 0.001; },
      rows => { rows[i].currency = 'EUR'; }, rows => { rows[i].unit = 'minutes'; },
      rows => { rows[i].endpoint_id = FAL_MODELS.seedance; }]) {
      const rows = prices();
      mutate(rows);
      const read = createFalPricing({ key: 'fixture', fetchImpl: async () => Response.json({ prices: rows }) });
      await assert.rejects(read('hybrid'), /pricing changed/);
    }
  }
});

test('hybrid totals use generated seconds on each route and round up once per film', () => {
  const spoken = speech.map(endpoint => ({ endpoint, seconds: 5, targetDurationMs: 4100 }));
  const wordless = action.map(endpoint => ({ endpoint, seconds: 4, targetDurationMs: 3200 }));
  assert.equal(hybridCostCents(spoken, rates), 1_300);
  assert.equal(hybridCostCents(wordless, rates), 197);
  assert.equal(hybridCostCents([...spoken, ...wordless], rates), 1_497);
  assert.equal(hybridCostCents([{ endpoint: speech[0], seconds: 10 }, { endpoint: action[1], seconds: 10 }], rates), 1_546);
});

test('hybrid totals reject unknown routes, invalid durations, invalid rates and unsafe costs', () => {
  for (const endpoint of [undefined, 'unknown', FAL_MODELS.seedance, FAL_MODELS.seedanceText, FAL_MODELS.kling, FAL_MODELS.reference])
    assert.throws(() => hybridCostCents([{ endpoint, seconds: 5 }], rates), /shot/);
  for (const shots of [null, [], [null], [undefined]]) assert.throws(() => hybridCostCents(shots, rates), /shot/);
  for (const seconds of [0, -1, 0.5, '5', NaN, Infinity, undefined])
    assert.throws(() => hybridCostCents([{ endpoint: action[0], seconds }], rates), /shot/);
  for (const bad of [undefined, 0, -1, 0.5, '246000', NaN, Infinity]) {
    assert.throws(() => hybridCostCents([{ endpoint: action[1], seconds: 4 }], { ...rates, actionMicroUsdPerSecond: bad }), /rate/);
    assert.throws(() => hybridCostCents([{ endpoint: speech[1], seconds: 4 }], { ...rates, videoMicroUsdPerSecond: bad }), /rate/);
  }
  assert.throws(() => hybridCostCents([{ endpoint: speech[0], seconds: Number.MAX_SAFE_INTEGER }], rates), /cost/);
});
