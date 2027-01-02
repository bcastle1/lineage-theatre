import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../api/_lib/auth.mjs';
import { buildRunwayInput, createRunwayClient, runwayCredits, runwayMediaHosts, runwayMediaUrl, runwayRequestPath } from '../api/_lib/runway-kling.mjs';

const identity = digest('synthetic pac job and shot');
const requestId = 'dae013b4-fffb-4ba7-8ca0-b26278e270f1';
const otherId = '70baf36c-be3e-41a6-9565-adb25e78df0f';
const url = 'https://dnznrvs05pmza.cloudfront.net/output.mp4?_jwt=PRIVATE_DOWNLOAD';
const photo = 'data:image/png;base64,' + Buffer.from('PRIVATE_IMAGE').toString('base64');
const text = { promptText: 'PRIVATE_PROMPT. A fictional seaside scene.', duration: 10 };
const input = buildRunwayInput({ ...text, images: [photo] });
const req = { identity, input };
const allowed = async () => true;
const path = runwayRequestPath(identity);

function fixture() {
  const calls = [], records = new Map();
  let revision = 0;
  const deps = {
    env: { RUNWAYML_API_SECRET: 'offline-credential' },
    now: () => Date.parse('2027-01-01T12:00:00Z'),
    read: async key => structuredClone(records.get(key) ?? null),
    write: async (key, value, etag) => {
      if (etag !== records.get(key)?.etag) throw new Error('conditional write failed');
      records.set(key, { value: structuredClone(value), etag: String(++revision) });
    },
    fetchImpl: async (target, options) => {
      calls.push({ target, ...options });
      if (target.endsWith('/organization')) return Response.json({ creditBalance: 1491.5 });
      if (options.method === 'POST') return Response.json({ id: requestId, extra: 'PRIVATE_ECHO' });
      return Response.json({ id: requestId, ...deps.result });
    },
    result: { status: 'PENDING' },
  };
  return { records, calls, deps, client: () => createRunwayClient(deps) };
}

test('fixed Kling 4.0 text and image inputs preserve the prompt and use 1080p SDR with native sound', () => {
  assert.deepEqual(input, { ...text, model: 'kling_4', ratio: '1920:1080', references: [{ uri: photo }] });
  assert.deepEqual(buildRunwayInput(text), { ...text, model: 'kling_4', ratio: '1920:1080' });
  assert.equal(runwayCredits(3), 71);
  assert.equal(runwayCredits(10), 235);
  assert.equal(runwayCredits(30), 705);
  for (const options of [{ duration: 2 }, { duration: 31 }, { duration: 4.5 }, { duration: '3' },
    { promptText: ' ' }, { promptText: 'x'.repeat(26_001) }, { promptText: 'a\0b' },
    { images: [photo.repeat(2)] }, { images: [photo + '='] }, { images: Array(11).fill(photo) },
    { images: ['data:image/png;base64,' + 'A'.repeat(5_000_000)] }, { images: ['https://example.com/image.jpg'] },
    { images: ['data:text/html;base64,QUJD'] }, { images: [null] }, { images: new Array(1) }])
    assert.throws(() => buildRunwayInput({ ...text, ...options }));
});

test('requests are pinned to the provider API and completed receipts omit personal inputs and expiring URLs', async () => {
  const h = fixture(), client = h.client();
  assert.equal(await client.balance(), 1491.5);
  const submitted = await client.submit(req, async () => {
    assert.equal(h.records.get(path).value.state, 'submitting');
    assert.equal(h.calls.length, 1);
    return true;
  });
  assert.equal(submitted.state, 'queued');
  assert.equal(submitted.requestId, requestId);
  assert.deepEqual(JSON.parse(h.calls[1].body), input);
  assert.deepEqual(await h.client().submit(req, allowed), submitted);
  for (const [status, expected] of [['PENDING', 'queued'], ['THROTTLED', 'queued'], ['RUNNING', 'processing']]) {
    h.deps.result = { status };
    assert.equal((await client.poll(identity)).state, expected);
  }
  h.deps.result = { status: 'SUCCEEDED', output: [url] };
  const completed = await client.poll(identity);
  assert.equal(completed.state, 'completed');
  assert.equal(completed.result.video.url, url);
  assert.equal(h.records.get(path).value.state, 'completed');
  h.deps.result.output = [url + '_REFRESHED'];
  assert.equal((await h.client().poll(identity)).result.video.url, url + '_REFRESHED');
  assert.doesNotMatch(JSON.stringify([...h.records]), /PRIVATE_|offline-credential|data:image|https:/);
  assert.deepEqual(h.calls.map(call => call.method), ['GET', 'POST', 'GET', 'GET', 'GET', 'GET', 'GET']);
  assert.deepEqual(h.calls.map(call => call.target.replace('https://api.dev.runwayml.com/v1/', '')),
    ['organization', 'text_to_video', ...Array(5).fill('tasks/' + requestId)]);
  for (const call of h.calls) {
    assert.equal(call.headers.Authorization, 'Bearer offline-credential');
    assert.equal(call.headers['X-Runway-Version'], '2024-11-06');
    assert.equal(call.redirect, 'error');
    assert.equal(call.credentials, 'omit');
    assert.equal(call.cache, 'no-store');
  }
});

test('one conditional claim handles racing workers and rejects changed inputs under the same identity', async () => {
  const h = fixture();
  const attempts = await Promise.all(Array.from({ length: 12 }, () => h.client().submit(req, allowed)));
  assert(attempts.some(receipt => receipt.state === 'queued'));
  assert.equal(h.calls.length, 1);
  await assert.rejects(h.client().submit({ identity, input: { ...input, duration: 8 } }, allowed),
    { code: 'RUNWAY_IDEMPOTENCY_CONFLICT' });
  assert.equal(h.calls.length, 1);
});

test('unknown account, model, HDR, URL, identity, malformed image and missing authorization never reach Runway', async () => {
  const h = fixture(), client = h.client();
  for (const patch of [{ model: 'kling_4_5' }, { ratio: '1280:720' }, { hdr: true }, { endpoint: 'https://example.com' },
    { referenceVideos: [] }, { references: [{ uri: photo, tag: 'extra' }] }, { references: [{ uri: 'file:///tmp/input' }] },
    { references: 'not references' }, { references: [null] }, { images: [photo] }])
    await assert.rejects(client.submit({ identity, input: { ...input, ...patch } }, allowed));
  await assert.rejects(client.submit({ identity: '../other', input }, allowed), { code: 'RUNWAY_IDENTITY_INVALID' });
  await assert.rejects(client.submit(req), { code: 'RUNWAY_AUTHORIZATION_REQUIRED' });
  delete h.deps.env.RUNWAYML_API_SECRET;
  await assert.rejects(client.submit(req, allowed), { code: 'RUNWAY_KEY_REQUIRED' });
  await assert.rejects(client.balance(), { code: 'RUNWAY_KEY_REQUIRED' });
  assert.equal(h.calls.length + h.records.size, 0);
});

test('withdrawn authorization before dispatch is resumable only with fresh affirmative authorization', async () => {
  const h = fixture();
  for (const callback of [() => false, () => 'yes', () => { throw new Error('PRIVATE_ECHO'); }]) {
    await assert.rejects(h.client().submit(req, callback), { code: 'RUNWAY_AUTHORIZATION_REQUIRED' });
    assert.equal(h.records.get(path).value.state, 'awaiting-authorization');
    assert.equal(h.calls.length, 0);
  }
  assert.equal((await h.client().submit(req, allowed)).state, 'queued');
  assert.equal(h.calls.length, 1);
});

test('a lost POST or invalid receipt survives a restart without a second paid request', async () => {
  for (const result of [() => { throw new Error('PRIVATE_ECHO'); }, () => Response.json({ id: '../other' }),
    () => new Response('PRIVATE_ECHO', { status: 503 }), () => new Response('not JSON'),
    () => Response.json({ id: requestId, extra: 'X'.repeat(256_000) })]) {
    const h = fixture();
    let calls = 0;
    h.deps.fetchImpl = async () => { calls++; return result(); };
    const first = await h.client().submit(req, allowed);
    assert.equal(first.state, 'uncertain');
    assert.deepEqual(await h.client().submit(req, allowed), first);
    assert.deepEqual(await h.client().poll(identity), first);
    assert.equal(calls, 1);
    assert.doesNotMatch(JSON.stringify([...h.records]), /PRIVATE_/);
  }
});

test('lost receipt write confirmation and storage outages never repeat a paid POST', async () => {
  for (const committed of [false, true]) {
    const h = fixture(), write = h.deps.write;
    h.deps.write = async (key, value, etag) => {
      if (value.state !== 'queued') return write(key, value, etag);
      if (committed) await write(key, value, etag);
      throw new Error('lost acknowledgement');
    };
    if (committed) assert.equal((await h.client().submit(req, allowed)).state, 'queued');
    else await assert.rejects(h.client().submit(req, allowed), { code: 'RUNWAY_RECEIPT_UNCONFIRMED' });
    await h.client().submit(req, allowed);
    assert.equal(h.calls.length, 1);
  }
});

test('terminal failures record only the safe rejection stage and actual charge without hidden retries', async () => {
  for (const [status, failureCode, expected, stage] of [
    ['FAILED', 'INPUT_PREPROCESSING.SAFETY.THIRD_PARTY', 'RUNWAY_CONTENT_POLICY_VIOLATION', 'input'],
    ['FAILED', 'SAFETY.INPUT.TEXT', 'RUNWAY_CONTENT_POLICY_VIOLATION', 'input'],
    ['FAILED', 'SAFETY.OUTPUT.THIRD_PARTY', 'RUNWAY_CONTENT_POLICY_VIOLATION', 'output'],
    ['FAILED', 'SAFETY.PRIVATE_ECHO', 'RUNWAY_CONTENT_POLICY_VIOLATION', 'unspecified'],
    ['FAILED', 'PRIVATE_ECHO', 'RUNWAY_RENDER_FAILED'], ['CANCELLED', '', 'RUNWAY_CANCELLED']]) {
    const h = fixture();
    await h.client().submit(req, allowed);
    const credits = stage === 'input' ? 94.5 : 0;
    h.deps.result = { status, failureCode, failure: 'PRIVATE_ECHO', output: [url],
      cost: { credits, metadata: 'PRIVATE_ECHO' }, estimatedCost: { credits: 235 } };
    const failure = await h.client().poll(identity);
    assert.equal(failure.state, 'failed');
    assert.equal(failure.failureCode, expected);
    assert.equal(failure.rejectionStage, stage);
    assert.equal(failure.failureType, stage ? 'content_policy_violation' : undefined);
    assert.equal(failure.chargedCredits, credits);
    assert.deepEqual(h.records.get(path).value, failure);
    assert.deepEqual(await h.client().submit(req, allowed), failure);
    assert.deepEqual(await h.client().poll(identity), failure);
    assert.equal(h.calls.length, 2);
    assert.doesNotMatch(JSON.stringify([...h.records]), /PRIVATE_|THIRD_PARTY|estimatedCost/);
  }
});

test('estimates, in-progress costs and malformed final charges never stand in for actual credits', async () => {
  for (const credits of [undefined, null, false, -1, '0', {}, [0], 100_001, 1e20]) {
    const h = fixture();
    await h.client().submit(req, allowed);
    h.deps.result = { status: 'RUNNING', cost: { credits: 33 } };
    assert.equal(Object.hasOwn(await h.client().poll(identity), 'chargedCredits'), false);
    h.deps.result = { status: 'FAILED', cost: { credits }, estimatedCost: { credits: 235 } };
    assert.equal(Object.hasOwn(await h.client().poll(identity), 'chargedCredits'), false);
    assert.equal(Object.hasOwn(h.records.get(path).value, 'chargedCredits'), false);
  }
});

test('a refreshed success can fill a missing charge and cannot lose or change a confirmed cost', async () => {
  const h = fixture();
  await h.client().submit(req, allowed);
  h.deps.result = { status: 'SUCCEEDED', output: [url] };
  assert.equal((await h.client().poll(identity)).chargedCredits, undefined);
  h.deps.result.cost = { credits: 117.5 };
  assert.equal((await h.client().poll(identity)).chargedCredits, 117.5);
  const saved = structuredClone(h.records.get(path));
  delete h.deps.result.cost;
  h.deps.result.output = [url + '_FRESH'];
  const repeat = await h.client().poll(identity);
  assert.equal(repeat.result.video.url, url + '_FRESH');
  assert.equal(repeat.chargedCredits, 117.5);
  h.deps.result.cost = { credits: 0 };
  await assert.rejects(h.client().poll(identity), { code: 'RUNWAY_RECEIPT_CONFLICT' });
  assert.deepEqual(h.records.get(path), saved);
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_/);
});

test('concurrent failure polls reconcile one charge and rejection after lost storage acknowledgement', async () => {
  const h = fixture(), write = h.deps.write;
  await h.client().submit(req, allowed);
  let commits = 0;
  h.deps.write = async (...args) => {
    await write(...args);
    commits++;
    throw new Error('lost acknowledgement');
  };
  h.deps.result = { status: 'FAILED', failureCode: 'SAFETY.OUTPUT.THIRD_PARTY', cost: { credits: 0 } };
  const polls = await Promise.all([h.client().poll(identity), h.client().poll(identity)]);
  for (const receipt of polls) {
    assert.equal(receipt.rejectionStage, 'output');
    assert.equal(receipt.chargedCredits, 0);
    assert.deepEqual(receipt, h.records.get(path).value);
  }
  assert.equal(commits, 1);
  assert.equal(h.calls.filter(call => call.method === 'POST').length, 1);
});

test('terminal receipt recovery checks the final write and never guesses an unpersisted charge', async () => {
  for (const commitLast of [false, true]) {
    const h = fixture(), write = h.deps.write;
    await h.client().submit(req, allowed);
    let attempts = 0;
    h.deps.write = async (...args) => {
      if (++attempts === 3 && commitLast) await write(...args);
      throw new Error('lost acknowledgement');
    };
    h.deps.result = { status: 'FAILED', failureCode: 'SAFETY.INPUT.TEXT', cost: { credits: 12.5 } };
    if (commitLast) assert.equal((await h.client().poll(identity)).chargedCredits, 12.5);
    else await assert.rejects(h.client().poll(identity), { code: 'RUNWAY_RECEIPT_UNCONFIRMED' });
    assert.equal(h.records.get(path).value.chargedCredits, commitLast ? 12.5 : undefined);
    assert.equal(attempts, 3);
    assert.equal(h.calls.filter(call => call.method === 'POST').length, 1);
  }
});

test('a mismatched task, untrusted output or malformed response cannot supply a film', async () => {
  const h = fixture();
  await h.client().submit(req, allowed);
  for (const value of ['https://example.com/x', 'https://other.cloudfront.net/x', 'https://x@dnznrvs05pmza.cloudfront.net/x',
    url.replace('https:', 'http:'), url.replace('.net/', '.net:8443/'), url + '#secret', url.replace('.net/', '.net.example.org/')])
    assert.throws(() => runwayMediaUrl(value), { code: 'RUNWAY_MEDIA_INVALID' });
  for (const result of [{ status: 'SUCCEEDED', output: ['https://example.com/x'] },
    { status: 'SUCCEEDED', id: otherId, output: [url] }, { status: 'SUCCEEDED', output: [url, url] },
    { status: 'SUCCEEDED', output: [url], failure: 'PRIVATE_ECHO' }, { status: 'unknown' }]) {
    h.deps.result = result;
    await assert.rejects(h.client().poll(identity));
    assert.equal(h.records.get(path).value.state, 'queued');
  }
  h.records.get(path).value.requestId = '../untrusted';
  await assert.rejects(h.client().poll(identity), { code: 'RUNWAY_RECEIPT_INVALID' });
  h.deps.fetchImpl = async () => Response.json({ creditBalance: 'unavailable' });
  await assert.rejects(h.client().balance(), { code: 'RUNWAY_BALANCE_INVALID' });
});

test('worker-only CDN overrides allow only exact reviewed hosts and fail before a paid submission', async () => {
  const h = fixture();
  const distribution = 'd0000000example.cloudfront.net';
  const alternate = 'https://' + distribution + '/generation.mp4?PRIVATE_DOWNLOAD';
  assert.throws(() => runwayMediaUrl(alternate, {}), { code: 'RUNWAY_MEDIA_INVALID' });
  for (const forbidden of ['*.cloudfront.net', 'cloudfront.net', 'localhost', '127.0.0.1', 'https://' + distribution,
    distribution + ':8080', distribution + '/unsafe', distribution + ',evil.example', 'api.dev.runwayml.com',
    'cdn.runwayml.com.example.com', 'cdn.runwayml.com,', distribution + '#fragment']) {
    h.deps.env.RUNWAY_ADDITIONAL_MEDIA_HOSTS = forbidden;
    await assert.rejects(h.client().submit(req, allowed), { code: 'RUNWAY_MEDIA_CONFIG_INVALID' });
  }
  assert.equal(h.calls.length + h.records.size, 0);
  h.deps.env.RUNWAY_ADDITIONAL_MEDIA_HOSTS = distribution + ', cdn.runwayml.com';
  const hosts = runwayMediaHosts(h.deps.env);
  assert(Object.isFrozen(hosts) && hosts.includes(distribution));
  await h.client().submit(req, allowed);
  h.deps.result = { status: 'SUCCEEDED', output: [alternate] };
  assert.equal((await h.client().poll(identity)).result.video.url, alternate);
  assert.throws(() => runwayMediaUrl('https://other.' + distribution + '/video', h.deps.env), { code: 'RUNWAY_MEDIA_INVALID' });
});
