import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import { digest, userPath } from '../api/_lib/auth.mjs';
import { falRequestPath, FAL_MODELS, ROUTED_ENDPOINTS } from '../api/_lib/fal-client.mjs';
import { FAL_FUNDING_PATH } from '../api/_lib/fal-funding.mjs';
import { policyMemoryPath, seedancePolicyBinding } from '../api/_lib/fal-policy-cutaway.mjs';
import { createPacFilmService } from '../api/_lib/pac-film.mjs';
import { falSceneCharges } from '../api/_lib/pac-film-billing.mjs';
import { createPacProviders, priceFilm } from '../api/_lib/pac-film-providers.mjs';
import { testSeedanceQualification } from './fixtures/seedance-qualification.mjs';
import { runPacFilmOnce } from '../scripts/pac-film-worker.mjs';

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
  const wallet = { username, balance: 40.129 }, postLedgers = [];
  let revision = 0, polls = 0, resultUrl, currentId;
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
    if (billing) return Response.json({ username: wallet.username, credits: { currency: 'USD', current_balance: wallet.balance } });
    if (url.startsWith('https://api.fal.ai/v1/models/pricing?')) {
      const ids = new URL(url).searchParams.getAll('endpoint_id');
      assert.deepEqual(ids.sort(), [...ROUTED_ENDPOINTS].sort());
      return Response.json({ prices: ids.map(endpoint_id => ({ endpoint_id, currency: 'USD',
        ...(endpoint_id.startsWith('kling/') ? { unit: 'seconds', unit_price: actionPrice }
          : { unit: '1000 tokens', unit_price: 0.0234 }) })) });
    }
    if (init.method === 'POST') {
      postLedgers.push(structuredClone(records.get(FAL_FUNDING_PATH)?.value));
      posts.push({ url, input: JSON.parse(init.body) });
      if (lostPost) throw new Error('Lost acknowledgement');
      polls = 0;
      currentId = posts.length === 1 ? requestId : requestId + '-' + posts.length;
      resultUrl = url + '/requests/' + currentId;
      return Response.json({ request_id: currentId, response_url: resultUrl, status_url: resultUrl + '/status' });
    }
    assert.equal(init.method, 'GET');
    if (url === resultUrl + '/status') return Response.json({ request_id: mismatched ? 'another-request' : currentId,
      status: ++polls === 1 ? 'IN_PROGRESS' : 'COMPLETED' });
    assert.equal(url, resultUrl);
    if (policyError) return Response.json({ detail: [{ type: 'content_policy_violation', loc: ['body'],
      msg: 'PRIVATE_ECHO' }] }, { status: 422 });
    return Response.json({ video: { url: video } });
  }
  const listBlobs = async ({ prefix }) => ({ hasMore: false,
    blobs: [...records.keys()].filter(path => path.startsWith(prefix)).map(pathname => ({ pathname })) });
  const create = () => createPacProviders({ env, read, write, fetchImpl, listBlobs });
  return { env, proof, calls, posts, records, create, wallet, postLedgers, read, write, ...create() };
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

const plan = { filmId: '00000000-0000-4000-8000-000000000002', requestId: '00000000-0000-4000-8000-000000000003',
  title: 'The station', scenes: [motion, speech] };
const customers = [3000, 200].map((maximumCostCents, i) => ({
  orderId: digest('order-' + i), ownerHash: digest('customer-' + i), preparedId: photoId,
  manifestHash: digest('manifest-' + i), quoteId: digest('quote-' + i), maximumCostCents,
  createdAt: '2027-01-01T00:00:00Z',
}));

async function sharedFixture(options) {
  const h = fixture(options);
  const { env, read, write } = h;
  Object.assign(env, { FAL_BILLING_ACCOUNT: account, PAC_FILM_FAL_FUNDING: 'shared-ledger-v1',
    PAC_FILM_ENABLED: 'true', PAC_FILM_MAX_COST_CENTS: '5532' });
  const actor = { email: env.PAC_FILM_ACCOUNT_EMAIL, status: 'active', approvedBy: 'owner@example.invalid',
    approvedAt: '2027-01-01T00:00:00Z' };
  await write(userPath(actor.email), actor);
  await write(FAL_FUNDING_PATH, { version: 1, account, revision: 1, entries: customers });
  const ledger = () => h.records.get(FAL_FUNDING_PATH).value;
  const providers = h.create(), blobs = new Map();
  const service = createPacFilmService({ env, read, write, providers, now: options?.now,
    async putBlob(path, stream) { blobs.set(path, await buffer(stream)); },
    async getBlob(pathname) {
      const bytes = blobs.get(pathname);
      return { blob: { pathname, contentType: 'video/mp4', size: bytes.length }, stream: new Response(bytes).body };
    } });
  const run = (action, input = {}) => service.execute(actor, { action, provider, input });
  async function queue() {
    const ready = await service.heartbeat();
    assert.deepEqual(ready, [provider]);
    const quote = await run('quote', plan);
    assert.equal(quote.estimatedCostCents, 749);
    const approved = { ...plan, quoteId: quote.quoteId, consent: true, maxCostCents: 800 };
    assert.equal((await run('start', approved)).status, 'queued');
    assert.equal(h.posts.length, 0);
    assert.deepEqual(ledger().entries, customers);
    return service.claim(ready);
  }
  return { ...h, providers, service, blobs, ledger, run, queue };
}

test('shared fal heartbeat and quotes exclude every customer hold without modifying the ledger', async () => {
  const h = await sharedFixture();
  const original = await h.read(FAL_FUNDING_PATH);
  const state = await h.providers.snapshot(provider);
  assert.equal(state.sharedFunding, true);
  assert.equal(state.budgetCents, 812);
  await h.service.heartbeat();
  assert.equal((await h.run('capabilities')).available, true);
  const { quoteId } = await h.run('quote', plan);
  await assert.rejects(h.run('start', { ...plan, quoteId, consent: true, maxCostCents: 813 }),
    { code: 'PAC_FILM_UNAVAILABLE' });
  h.wallet.balance = 39.48;
  await h.service.heartbeat();
  await assert.rejects(h.run('quote', plan), { code: 'PAC_FILM_UNAVAILABLE' });
  h.wallet.balance = 32;
  await h.service.heartbeat();
  assert.equal((await h.run('capabilities')).available, false);
  assert.deepEqual(await h.read(FAL_FUNDING_PATH), original);
  assert.equal(h.posts.length, 0);
});

test('shared fal refuses a mismatched account, unknown funding mode or missing customer ledger', async () => {
  for (const change of [
    h => { h.env.FAL_BILLING_ACCOUNT = 'different-account'; },
    h => { h.env.PAC_FILM_FAL_FUNDING = 'unknown'; },
    h => { h.records.delete(FAL_FUNDING_PATH); },
    h => { h.ledger().account = 'different-account'; },
    h => { h.wallet.username = 'different-account'; },
  ]) {
    const h = await sharedFixture();
    change(h);
    await assert.rejects(h.create().snapshot(provider));
    assert.equal(h.posts.length, 0);
  }
});

test('shared fal reserves the ceiling once before POST and releases only after verified completion', async () => {
  const h = await sharedFixture(), job = await h.queue();
  const orderId = digest('pac-film-funding-v1:' + job.quoteId);
  // The quote still fits, but the approved ceiling is now one cent short.
  h.wallet.balance = 39.999;
  await assert.rejects(h.service.advance(job, 0), { code: 'FAL_AUTHORIZATION_REQUIRED' });
  assert.equal(h.posts.length, 0);
  assert.deepEqual(h.ledger().entries, customers);
  h.wallet.balance = 40;
  assert.equal((await h.service.advance(job, 0)).state, 'processing');
  assert.equal((await h.service.advance(job, 0)).state, 'completed');
  const held = h.postLedgers[0];
  assert.equal(held.revision, 2);
  assert.equal(held.entries.length, 3);
  const entry = held.entries.find(e => e.orderId === orderId);
  assert.equal(entry.quoteId, job.quoteId);
  assert.equal(entry.maximumCostCents, 800);
  for (const customer of customers) assert.deepEqual(held.entries.find(e => e.orderId === customer.orderId), customer);
  // The first debit reduces available funds. Only the $6.50 spoken shot remains.
  h.wallet.balance = 38.49;
  await assert.rejects(h.service.advance(job, 1), { code: 'FAL_AUTHORIZATION_REQUIRED' });
  assert.equal(h.posts.length, 1);
  h.wallet.balance = 38.50;
  assert.equal((await h.service.advance(job, 1)).state, 'processing');
  assert.equal((await h.service.advance(job, 1)).state, 'completed');
  assert.deepEqual(h.postLedgers, [held, held]);
  // Use local fixture bytes for the storage checksum. No encoder or network is needed.
  const file = new URL('./fixtures/seedance-qualification.mjs', import.meta.url), bytes = await readFile(file);
  const report = { width: 1920, height: 1080, hasAudio: true, durationSeconds: 9,
    sizeBytes: bytes.length, sha256: digest(bytes) };
  await assert.rejects(h.service.complete(job, file, { ...report, sha256: digest('wrong') }), { code: 'PAC_FILM_CONFLICT' });
  assert.deepEqual(h.ledger(), held);
  await h.service.complete(job, file, report);
  assert.equal((await h.run('status', { id: job.id })).mediaSha256, report.sha256);
  assert.deepEqual(h.ledger().entries, held.entries.filter(e => e.orderId !== orderId));
});

async function completeFilm(h, job) {
  for (let i = 0; i < plan.scenes.length; i++) {
    assert.equal((await h.service.advance(job, i)).state, 'processing');
    assert.equal((await h.service.advance(job, i)).state, 'completed');
  }
  const file = new URL('./fixtures/seedance-qualification.mjs', import.meta.url), bytes = await readFile(file);
  const report = { width: 1920, height: 1080, hasAudio: true, durationSeconds: 9,
    sizeBytes: bytes.length, sha256: digest(bytes) };
  await h.service.complete(job, file, report);
  return report;
}

const afterDay = 25 * 60 * 60 * 1000;

test('idle worker checks billing after restart even when a film has left recent history', async () => {
  const h = await sharedFixture(), job = await h.queue();
  await completeFilm(h, job);
  const prefix = 'pac-films/' + digest(h.env.PAC_FILM_ACCOUNT_EMAIL) + '/';
  const index = h.records.get(prefix + 'index.json').value;
  index.recent.fal = [];
  index.billing.unshift({ id: digest('missing billing job'), due: 0, tries: 0 });
  const released = await h.read(FAL_FUNDING_PATH);
  assert.deepEqual(new Set(released.value.entries), new Set(customers));
  const restarted = createPacFilmService({ env: h.env, read: h.read, write: h.write,
    providers: { ...h.providers, falCharges: async () => [1, 0] } });
  // The unreadable entry is deferred without blocking the next film.
  assert.deepEqual(await runPacFilmOnce({ service: restarted }), { status: 'idle' });
  assert.match((await h.run('status', { id: job.id })).message, /Film total pending/);
  assert.deepEqual(await runPacFilmOnce({ service: restarted }), { status: 'idle' });
  assert.match((await h.run('status', { id: job.id })).message, /Film total \$0\.000000001 USD/);
  assert.equal(h.posts.length, 2);
  assert.deepEqual(await h.read(FAL_FUNDING_PATH), released);
});

async function billingView(h, job) {
  const status = await h.run('status', { id: job.id });
  const history = await h.run('history');
  assert.equal(history.jobs.length, 1);
  assert.deepEqual(status, { action: 'status', source: history.source, ...history.jobs[0] });
  assert.doesNotMatch(JSON.stringify(status), /falBilling|offline-|PRIVATE_ECHO|Wait for me!/);
  return status;
}

test('completed fal billing reconciles delayed items and a later adjustment without touching media or funding', async () => {
  let now = Date.now();
  const h = await sharedFixture({ now: () => now }), job = await h.queue();
  const lookups = [], ids = [requestId, requestId + '-2'];
  const answers = [[0, null], [0, 1_234_567_891], [984_000_000, 1_234_567_891]];
  h.providers.falCharges = async receipts => {
    lookups.push(receipts.map(r => r.requestId));
    return answers.shift();
  };
  const report = await completeFilm(h, job);
  const released = await h.read(FAL_FUNDING_PATH), calls = h.calls.length;
  assert.deepEqual(new Set(released.value.entries), new Set(customers));
  const media = [...h.blobs].map(([path, bytes]) => [path, Buffer.from(bytes)]);
  const first = await billingView(h, job);
  assert.equal(first.status, 'completed');
  assert.equal(first.mediaSha256, report.sha256);
  assert.match(first.message, /1 pending\n2 pending\nFilm total pending\./);
  assert.deepEqual(lookups, []);

  await h.service.reconcileBilling();
  const partial = await billingView(h, job);
  assert.match(partial.message, /1 \$0\.00\n2 pending\nConfirmed subtotal \$0\.00 USD\.\nFilm total pending\./);
  await h.service.reconcileBilling();
  assert.deepEqual(lookups, [ids]);
  now += afterDay;
  await h.service.reconcileBilling();
  assert.match((await billingView(h, job)).message, /1 \$0\.00\n2 \$1\.234567891\nFilm total \$1\.234567891 USD\./);
  await h.service.reconcileBilling();
  assert.deepEqual(lookups, [ids, ids]);
  now += afterDay;
  await h.service.reconcileBilling();
  const adjusted = await billingView(h, job);
  assert.match(adjusted.message, /1 \$0\.984\n2 \$1\.234567891\nFilm total \$2\.218567891 USD\./);
  assert.deepEqual(adjusted, { ...first, message: adjusted.message });
  now += afterDay;
  await h.service.reconcileBilling();
  assert.deepEqual(lookups, [ids, ids, ids]);
  assert.equal(h.calls.length, calls);
  assert.equal(h.posts.length, 2);
  assert.deepEqual([...h.blobs], media);
  assert.deepEqual(await h.read(FAL_FUNDING_PATH), released);
});

test('a failed fal scene retries billing after an outage and keeps its rejection guidance without a new POST', async () => {
  let now = Date.now();
  const h = await sharedFixture({ policyError: true, now: () => now }), job = await h.queue();
  const lookups = [];
  h.providers.falCharges = async receipts => {
    lookups.push(receipts.map(r => r.requestId));
    if (lookups.length === 1) throw Error('Billing unavailable');
    return [12_345];
  };
  assert.equal((await h.service.advance(job, 0)).state, 'processing');
  assert.equal((await h.service.advance(job, 0)).state, 'failed');
  await h.service.failed(job, false, { sceneNumber: 1, phase: 'generation' });
  const held = await h.read(FAL_FUNDING_PATH), calls = h.calls.length;
  const first = await billingView(h, job);
  assert.equal(first.status, 'failed');
  assert.match(first.message, /Scene 1 of 2\..*rejected.*Do not retry unchanged\./);
  assert.match(first.message, /1 pending\nScene 2 was not submitted\.\nFilm total pending\./);
  assert.deepEqual(lookups, [[requestId]]);
  now += afterDay;
  await h.service.reconcileBilling();
  const updated = await billingView(h, job);
  assert.equal(updated.message, first.message.replace('1 pending', '1 $0.000012345')
    .replace('Film total pending', 'Film total $0.000012345 USD'));
  assert.deepEqual(lookups, [[requestId], [requestId]]);
  assert.equal(h.calls.length, calls);
  assert.equal(h.posts.length, 1);
  assert.equal(h.blobs.size, 0);
  assert.deepEqual(await h.read(FAL_FUNDING_PATH), held);
});

test('a timed-out film can recover the exact bill of an accepted, still-processing scene without a retry', async () => {
  const h = await sharedFixture(), job = await h.queue();
  assert.equal((await h.service.advance(job, 0)).state, 'processing');
  const held = await h.read(FAL_FUNDING_PATH);
  let gets = 0;
  h.providers.falCharges = receipts => falSceneCharges(receipts, {
    env: { PAC_FILM_FAL_EVENTS_KEY: 'offline' },
    fetchImpl: async (url, init) => {
      assert.equal(init.method, 'GET');
      assert.equal(new URL(url).searchParams.get('request_id'), requestId);
      const event = { request_id: requestId, endpoint_id: receipts[0].endpoint,
        cost_total: 0.50, cost_estimate_nano_usd: 500_000_000 };
      return Response.json({ billing_events: gets++ ? [event] : [], has_more: false, next_cursor: null });
    },
  });
  await h.service.failed(job, true, { sceneNumber: 1, phase: 'generation', reason: 'timeout' });
  assert.match((await billingView(h, job)).message, /Film total pending/);
  await h.service.reconcileBilling();
  const status = await billingView(h, job);
  assert.equal(status.status, 'failed');
  assert.match(status.message, /timed out.*Do not resubmit/);
  assert.match(status.message, /Film total \$0\.50 USD/);
  assert.equal(gets, 2);
  assert.equal(h.posts.length, 1);
  assert.deepEqual(await h.read(FAL_FUNDING_PATH), held);
});

async function completedDuringReleaseOutage() {
  const h = await sharedFixture(), job = await h.queue();
  h.providers.sharedFunding.releasePac = async () => { throw Error('Ledger unavailable'); };
  await completeFilm(h, job);
  const prefix = 'pac-films/' + digest(h.env.PAC_FILM_ACCOUNT_EMAIL) + '/';
  const pending = () => h.records.get(prefix + 'index.json').value.pending;
  const stored = h.records.get(prefix + 'jobs/' + job.id + '.json').value;
  const restart = () => createPacFilmService({ env: h.env, read: h.read, write: h.write, providers: h.create() });
  assert.deepEqual(pending(), [job.id]);
  assert.deepEqual(h.ledger(), h.postLedgers[0]);
  return { ...h, job, pending, stored, restart };
}

test('a completed shared fal film retries only its release after restart, even after a replayed start', async () => {
  const h = await completedDuringReleaseOutage();
  const { id, quoteId, maxCostCents } = h.job;
  const replay = await h.run('start', { ...plan, quoteId, consent: true, maxCostCents });
  assert.equal(replay.status, 'completed');
  assert.equal(replay.falReleaseProof, undefined);
  assert.deepEqual(h.pending(), [id]);
  const worker = h.restart();
  assert.equal(await worker.claim(await worker.heartbeat()), null);
  assert.deepEqual(h.pending(), []);
  assert.deepEqual(h.ledger().entries, h.postLedgers[0].entries.filter(e => e.quoteId !== quoteId));
  const released = structuredClone(h.ledger());
  assert.equal(await worker.claim([provider]), null);
  assert.deepEqual(h.ledger(), released);
  assert.equal((await h.run('status', { id })).mediaSha256, replay.mediaSha256);
  assert.equal(h.posts.length, 2);
});

test('a changed media or reservation binding keeps the completed fal film held without another submission', async () => {
  for (const change of [job => job.media.sizeBytes++, job => job.maxCostCents++, job => job.scenes[0].visual += ' changed']) {
    const h = await completedDuringReleaseOutage();
    change(h.stored);
    assert.equal(await h.restart().claim([provider]), null);
    assert.deepEqual(h.pending(), [h.job.id]);
    assert.deepEqual(h.ledger(), h.postLedgers[0]);
    assert.equal(h.posts.length, 2);
  }
});

test('a lost release acknowledgment retries idempotently and leaves the next film eligible', async () => {
  const h = await completedDuringReleaseOutage();
  const nextPlan = { ...plan, requestId: '00000000-0000-4000-8000-000000000004' };
  const quote = await h.run('quote', nextPlan);
  const next = await h.run('start', { ...nextPlan, quoteId: quote.quoteId, maxCostCents: 800, consent: true });
  const release = h.create().sharedFunding.releasePac;
  h.providers.sharedFunding.releasePac = async input => {
    await release(input);
    throw Error('Lost acknowledgement');
  };
  assert.equal((await h.service.claim([provider])).id, next.id);
  assert.deepEqual(h.pending(), [h.job.id, next.id]);
  const released = structuredClone(h.ledger());
  assert.deepEqual(released.entries, h.postLedgers[0].entries.filter(e => e.quoteId !== h.job.quoteId));
  assert.equal(await h.restart().claim([provider]), null);
  assert.deepEqual(h.pending(), [next.id]);
  assert.deepEqual(h.ledger(), released);
  assert.equal(h.posts.length, 2);
});

test('shared fal rechecks the billing identity and open production orders after quoting', async () => {
  const h = await sharedFixture(), job = await h.queue();
  h.wallet.username = 'different-account';
  await assert.rejects(h.service.advance(job, 0), { code: 'FAL_AUTHORIZATION_REQUIRED' });
  h.wallet.username = account;
  const id = digest('open-order');
  const path = 'payments/orders/' + id + '.json';
  await h.write(path, { id, customerEmail: 'customer@example.invalid', preparedId: photoId,
    manifestHash: digest('open-preparation'), quoteId: digest('open-quote'), providerCostCents: 13,
    merchantBinding: { environment: 'production' }, status: 'awaiting-payment', currency: 'USD' });
  const order = await h.read(path);
  await assert.rejects(h.service.advance(job, 0), { code: 'FAL_AUTHORIZATION_REQUIRED' });
  assert.equal(h.posts.length, 0);
  assert.deepEqual(await h.read(path), order);
  assert.deepEqual(h.ledger().entries, customers);
});

test('shared fal preserves the full hold on an uncertain submission without replay', async () => {
  const h = await sharedFixture({ lostPost: true }), job = await h.queue();
  assert.equal((await h.service.advance(job, 0)).state, 'uncertain');
  assert.equal((await h.service.advance(job, 0)).state, 'uncertain');
  await h.service.failed(job, true);
  assert.equal(h.posts.length, 1);
  assert.deepEqual(h.ledger(), h.postLedgers[0]);
  assert.equal(h.ledger().entries.find(e => e.quoteId === job.quoteId).maximumCostCents, 800);
});
