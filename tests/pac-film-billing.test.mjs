import test from 'node:test';
import assert from 'node:assert/strict';
import { ROUTED_ENDPOINTS } from '../api/_lib/fal-client.mjs';
import { falSceneCharges } from '../api/_lib/pac-film-billing.mjs';

const env = { PAC_FILM_FAL_EVENTS_KEY: 'offline-events', PAC_FILM_FAL_BILLING_KEY: 'offline-balance',
  PAC_FILM_FAL_KEY: 'offline-generation' };
const receipt = i => ({ identity: i.toString(16).padStart(64, '0'), requestId: 'request-' + i,
  endpoint: ROUTED_ENDPOINTS[i % 4], state: i % 2 ? 'failed' : 'completed' });
const event = (i, nanos) => ({ request_id: receipt(i).requestId, endpoint_id: receipt(i).endpoint,
  cost_estimate_nano_usd: nanos, cost_total: nanos / 1e9 });
const page = (events, extra) => Response.json({ billing_events: events, next_cursor: null, has_more: false, ...extra });

test('delayed lookup includes the earliest dispatch even after the default 24-hour window', async () => {
  const input = [2, 1].map(i => ({ ...receipt(i), createdAt: '2025-01-0' + i + 'T00:05:00Z' }));
  let params;
  const result = await falSceneCharges(input, { env, fetchImpl: async url => {
    params = new URL(url).searchParams;
    return page([event(1, 1), event(2, 2)]);
  } });
  assert.equal(params.get('start'), '2025-01-01T00:00:00.000Z');
  assert.equal(params.get('end'), '2025-03-31T00:00:00.000Z');
  assert.deepEqual(result, [2, 1]);
});

test('one restricted billing GET matches terminal requests in scene order and preserves free and sub-cent events', async () => {
  const calls = [];
  const result = await falSceneCharges([receipt(0), null, receipt(1), receipt(2), receipt(3)], {
    env, fetchImpl: async (url, options) => {
      calls.push({ url: new URL(url), ...options });
      return page([event(3, 1), event(1, 0), event(0, 1_345_678_901), event(2, 45_000_000)]);
    },
  });
  assert.deepEqual(result, [1_345_678_901, null, 0, 45_000_000, 1]);
  assert.equal(calls.length, 1);
  const [c] = calls;
  assert.equal(c.url.origin + c.url.pathname, 'https://api.fal.ai/v1/models/billing-events');
  assert.deepEqual(Object.fromEntries(c.url.searchParams), { limit: '30', request_id: 'request-0,request-1,request-2,request-3' });
  assert.equal(c.headers.Authorization, 'Key offline-events');
  assert.equal(c.method, 'GET');
  assert.equal(c.redirect, 'error');
  assert.equal(c.cache, 'no-store');
  assert.equal(c.credentials, 'omit');
  assert.ok(c.signal instanceof AbortSignal);
});

test('unsupported, blocked, malformed and ambiguous receipts cannot send an account lookup', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return page([]); };
  const a = receipt(1);
  const bad = [null, ...['uncertain', 'processing', 'queued'].map(state => ({ ...a, state, requestId: null })),
    ...['submitting', 'awaiting-authorization', 'other'].map(state => ({ ...a, state })),
    { ...a, blockedBy: {} }, { ...a, requestId: undefined }, { ...a, requestId: 'request-1,request-2' },
    { ...a, identity: 'invalid' }, { ...a, endpoint: 'invalid' }];
  for (const records of [[], ...bad.map(r => [r]), [a, a], [a, { ...receipt(2), identity: a.identity }],
    [a, { ...receipt(2), requestId: a.requestId }], Array.from({ length: 31 }, (_, i) => receipt(i))])
    assert.deepEqual(await falSceneCharges(records, { env, fetchImpl }), Array(records.length).fill(null));
  for (const key of [undefined, '', 'a\nb'])
    assert.deepEqual(await falSceneCharges([a], { env: { ...env, PAC_FILM_FAL_EVENTS_KEY: key }, fetchImpl }), [null]);
  assert.equal(calls, 0);
});

test('absent, duplicate, mismatched and invalid costs stay unknown without spoiling unrelated matches', async () => {
  for (const missing of [[], [event(6, 4)], [event(0, 0), event(0, 0)], [{ ...event(0, 1), endpoint_id: receipt(1).endpoint }],
    [{ ...event(0, 100), cost_total: 2 }], [{ ...event(0, 2), cost_estimate_nano_usd: undefined }],
    ...[null, false, '0', -1, 0.5, 1e21].map(n => [event(0, n)])]) {
    const result = await falSceneCharges([receipt(0), receipt(1)], {
      env, fetchImpl: async () => page([...missing, event(1, 55)]),
    });
    assert.deepEqual(result, [null, 55]);
  }
});

test('incomplete pages, invalid bodies, timeouts and permission errors leave charges unknown with no retries', async () => {
  const valid = [event(1, 0)];
  for (const response of [() => page(valid, { has_more: true }), () => page(valid, { next_cursor: 'opaque' }),
    () => Response.json({ billing_events: valid }), () => page(valid, { metadata: 'X'.repeat(65536) }),
    () => new Response('bad json'), () => new Response(null, { status: 403 }),
    () => new Response(null, { status: 429 }), () => { throw Error('timeout'); }]) {
    let calls = 0;
    const result = await falSceneCharges([receipt(1)], { env, fetchImpl: async () => { calls++; return response(); } });
    assert.deepEqual(result, [null]);
    assert.equal(calls, 1);
  }
});
