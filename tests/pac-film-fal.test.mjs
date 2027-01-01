import assert from 'node:assert/strict';
import test from 'node:test';
import { digest } from '../api/_lib/auth.mjs';
import { falRequestPath, FAL_MODELS, ROUTED_ENDPOINTS } from '../api/_lib/fal-client.mjs';
import { policyMemoryPath, seedancePolicyBinding } from '../api/_lib/fal-policy-cutaway.mjs';
import { createPacProviders, priceFilm } from '../api/_lib/pac-film-providers.mjs';
import { testSeedanceQualification } from './fixtures/seedance-qualification.mjs';

const account = 'offline-pac';
const provider = 'fal';
const photoId = '00000000-0000-4000-8000-000000000001';
const photo = 'data:image/jpeg;base64,cHJpdmF0ZQ==';
const motion = { visual: 'A train pulls away.', dialogue: '', narration: '', duration: 4 };
const speech = { ...motion, dialogue: 'Wait for me!', duration: 5 };
const requestId = 'offline-fal-request';
const video = 'https://v3.fal.media/offline.mp4';

// Exercise the production adapters with isolated, conditional storage and synthetic HTTP responses.
function fixture({ username = account, actionPrice = 0.246, policyError, mismatched, lostPost } = {}) {
  const proof = { version: 1, account, commercialUse: true, source: 'production-account',
    reviewedAt: '2027-01-01T00:00:00Z', samples: ROUTED_ENDPOINTS.map((endpoint, index) => ({
      ...testSeedanceQualification().technicalSamples[0], endpoint,
      requestId: 'offline-proof-' + index, mediaSha256: digest(endpoint),
    })) };
  const env = { PAC_FILM_ACCOUNT_EMAIL: 'studio@example.invalid', FAL_BILLING_ACCOUNT: 'offline-customer',
    PAC_FILM_FAL_BILLING_ACCOUNT: account, PAC_FILM_FAL_BILLING_KEY: 'offline-billing-only',
    PAC_FILM_FAL_KEY: 'offline-generation-only', PAC_FILM_FAL_QUALIFICATION: JSON.stringify(proof) };
  const records = new Map(), calls = [], posts = [];
  let revision = 0, polls = 0, resultUrl;
  const read = async path => structuredClone(records.get(path) || null);
  async function write(path, value, etag) {
    assert.equal(etag, records.get(path)?.etag);
    records.set(path, { value: structuredClone(value), etag: String(++revision) });
  }
  async function fetchImpl(url, init) {
    calls.push(url);
    assert.equal(init.redirect, 'error');
    const billing = url === 'https://api.fal.ai/v1/account/billing?expand=credits';
    assert.equal(init.headers.Authorization, 'Key ' + (billing ? env.PAC_FILM_FAL_BILLING_KEY : env.PAC_FILM_FAL_KEY));
    if (billing) return Response.json({ username, credits: { currency: 'USD', current_balance: 40.129 } });
    if (url.startsWith('https://api.fal.ai/v1/models/pricing?')) {
      const ids = new URL(url).searchParams.getAll('endpoint_id');
      assert.deepEqual(ids.sort(), [...ROUTED_ENDPOINTS].sort());
      return Response.json({ prices: ids.map(endpoint_id => ({ endpoint_id, currency: 'USD',
        ...(endpoint_id.startsWith('kling/') ? { unit: 'seconds', unit_price: actionPrice }
          : { unit: '1000 tokens', unit_price: 0.0234 }) })) });
    }
    if (init.method === 'POST') {
      posts.push({ url, input: JSON.parse(init.body) });
      if (lostPost) throw new Error('Lost acknowledgement');
      resultUrl = url + '/requests/' + requestId;
      return Response.json({ request_id: requestId, response_url: resultUrl, status_url: resultUrl + '/status' });
    }
    assert.equal(init.method, 'GET');
    if (url === resultUrl + '/status') return Response.json({ request_id: mismatched ? 'another-request' : requestId,
      status: ++polls === 1 ? 'IN_PROGRESS' : 'COMPLETED' });
    assert.equal(url, resultUrl);
    if (policyError) return Response.json({ detail: [{ type: 'content_policy_violation', loc: ['body'],
      msg: 'PRIVATE_ECHO' }] }, { status: 422 });
    return Response.json({ video: { url: video } });
  }
  const create = () => createPacProviders({ env, read, write, fetchImpl });
  return { env, proof, calls, posts, records, create, ...create() };
}

test('fal checks PAC billing and all four live prices, then rounds the hybrid quote once', async () => {
  const h = fixture();
  const state = await h.snapshot(provider);
  assert.equal(state.budgetCents, 4012);
  assert.equal(h.calls.length, 2);
  assert.equal(h.posts.length, 0);
  assert.match(state.fingerprint, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(state), /offline-/);
  // 8 seconds of Kling at $0.246 and 5 seconds of Seedance at the $1.30 allowance.
  assert.deepEqual(priceFilm(provider, [motion, { ...motion, photoId }, speech], state.rates),
    { estimatedCostCents: 847 });
  h.env.PAC_FILM_FAL_KEY = 'offline-rotated';
  assert.notEqual((await h.create().snapshot(provider)).fingerprint, state.fingerprint);
  await assert.rejects(fixture({ username: 'offline-customer' }).snapshot(provider));
  await assert.rejects(fixture({ actionPrice: 0.247 }).snapshot(provider));
});

test('fal requires a separate known customer account and native audio qualification before lookup', async () => {
  for (const invalid of [undefined, '', account]) {
    const h = fixture();
    h.env.FAL_BILLING_ACCOUNT = invalid;
    await assert.rejects(h.snapshot(provider));
    assert.deepEqual(h.calls, []);
  }
  const h = fixture();
  h.proof.samples[2].nativeAudio = false;
  h.env.PAC_FILM_FAL_QUALIFICATION = JSON.stringify(h.proof);
  await assert.rejects(h.snapshot(provider));
  assert.deepEqual(h.calls, []);
});

test('fal routes motion and speech with and without photos, and polls the same authorized request', async () => {
  for (const [endpoint, scene] of [
    [FAL_MODELS.kling45, { ...motion, photoId }], [FAL_MODELS.kling45Text, motion],
    [FAL_MODELS.seedance26Text, speech], [FAL_MODELS.seedance26, { ...motion, photoId, narration: 'The train left.' }],
  ]) {
    const h = fixture(), identity = digest(endpoint), path = falRequestPath(identity);
    let approvals = 0, lookups = 0;
    const request = { provider, identity, scene,
      getPhoto: async id => { lookups++; assert.equal(id, photoId); return photo; },
      authorize: async () => {
        approvals++;
        assert.equal(h.records.get(path).value.state, 'submitting');
        assert.equal(h.posts.length, 0);
        return true;
      } };
    assert.deepEqual(await h.advance(request), { state: 'processing' });
    const restarted = h.create();
    assert.deepEqual(await restarted.advance(request), { state: 'completed', url: video });
    assert.deepEqual(await restarted.advance(request), { state: 'completed', url: video });
    assert.equal(approvals, 1);
    assert.equal(lookups, scene.photoId ? 1 : 0);
    assert.equal(h.posts.length, 1);
    const [{ url, input }] = h.posts;
    assert.equal(url, 'https://queue.fal.run/' + endpoint);
    assert.equal(input.resolution, '1080p');
    assert.equal(input.aspect_ratio, '16:9');
    assert.ok(input.prompt.includes(scene.visual));
    assert.deepEqual(input.image_urls, scene.photoId ? [photo] : undefined);
    if (scene.dialogue || scene.narration) {
      assert.equal(input.generate_audio, true);
      assert.equal(input.duration, String(scene.duration));
      assert.equal(input.codec, 'H264');
      assert.equal(input.task, scene.photoId ? 'reference' : undefined);
      assert.ok(input.prompt.includes(scene.dialogue || scene.narration));
    } else {
      // The qualified Kling routes supply their own audio without Seedance controls.
      assert.equal(input.duration, scene.duration);
      assert.match(input.prompt, /ambient sound/i);
      for (const key of ['generate_audio', 'codec', 'task', 'seed']) assert.ok(!Object.hasOwn(input, key));
    }
    const receipt = h.records.get(path).value;
    assert.equal(receipt.requestId, requestId);
    assert.deepEqual(receipt.policy, seedancePolicyBinding(h.env.PAC_FILM_ACCOUNT_EMAIL, endpoint, input));
    assert.doesNotMatch(JSON.stringify(receipt), /data:image|offline-generation-only|Wait for me!/);
  }
});

test('a confirmed fal policy refusal blocks a new request for the same input without another charge', async () => {
  const h = fixture({ policyError: true });
  const request = { provider, scene: speech, identity: digest('first'), authorize: async () => true };
  assert.equal((await h.advance(request)).state, 'processing');
  assert.equal((await h.advance(request)).state, 'failed');
  const { policy } = h.records.get(falRequestPath(request.identity)).value;
  assert.equal(h.records.get(policyMemoryPath(policy.ownerHash, policy.fingerprint)).value.sourceRequestId, requestId);
  const identity = digest('second');
  assert.equal((await h.create().advance({ ...request, identity })).state, 'failed');
  assert.equal(h.records.get(falRequestPath(identity)).value.blockedBy.sourceIdentity, request.identity);
  assert.equal(h.posts.length, 1);
  assert.doesNotMatch(JSON.stringify([...h.records]), /PRIVATE_ECHO/);
});

test('fal denies withdrawn approval, lost POST replies and mismatched status without replacements', async () => {
  const request = { provider, scene: motion, identity: digest('offline-motion'), authorize: async () => true };
  const denied = fixture();
  await assert.rejects(denied.advance({ ...request, authorize: async () => false }), { code: 'FAL_AUTHORIZATION_REQUIRED' });
  assert.deepEqual(denied.calls, []);
  const lost = fixture({ lostPost: true });
  assert.equal((await lost.advance(request)).state, 'uncertain');
  assert.equal((await lost.create().advance(request)).state, 'uncertain');
  assert.equal(lost.posts.length, 1);
  const mismatch = fixture({ mismatched: true });
  await assert.rejects(mismatch.advance(request), { code: 'FAL_RECEIPT_CONFLICT' });
  await assert.rejects(mismatch.create().advance(request), { code: 'FAL_RECEIPT_CONFLICT' });
  assert.equal(mismatch.posts.length, 1);
});
