import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { digest, userPath } from '../api/_lib/auth.mjs';
import { createPacFilmService } from '../api/_lib/pac-film.mjs';
import { failureMessage, failureReport, sceneGuard, shotIdentity } from '../api/_lib/pac-film-failure.mjs';
import { runwayRequestPath } from '../api/_lib/runway-kling.mjs';
import { falRequestPath, FAL_MODELS } from '../api/_lib/fal-client.mjs';
import { runPacFilmOnce } from '../scripts/pac-film-worker.mjs';

const provider = 'runway-kling-4';
const actor = { email: 'studio@example.invalid', status: 'active', role: 'admin' };
const env = { PAC_FILM_ENABLED: 'true', PAC_FILM_ACCOUNT_EMAIL: actor.email,
  RUNWAYML_API_SECRET: 'private-test-only', PAC_FILM_MAX_COST_CENTS: '5532' };
const scene = { visual: 'A sheltered bay.', duration: 5 };
const plan = scenes => ({ requestId: randomUUID(), filmId: randomUUID(), title: 'Test', scenes });
const rejected = { status: 'FAILED', failureCode: 'INPUT_PREPROCESSING.SAFETY.THIRD_PARTY',
  failure: 'private raw text', cost: { credits: 0 } };
const success = { status: 'SUCCEEDED', output: ['https://dnznrvs05pmza.cloudfront.net/test.mp4'], cost: { credits: 94 } };
function fixture(results = [rejected]) {
  const store = new Map([[userPath(actor.email), { value: actor, etag: 'user' }]]);
  const requests = [];
  const read = async key => structuredClone(store.get(key));
  async function write(key, value, etag) {
    if (store.get(key)?.etag !== etag) throw Error('conflict');
    store.set(key, { value: structuredClone(value), etag: randomUUID() });
  }
  async function fetchImpl(url, options) {
    if (url.endsWith('/organization')) return Response.json({ creditBalance: 4000 });
    if (url === success.output[0]) return new Response(Buffer.alloc(40), { headers: { 'content-type': 'video/mp4' } });
    if (options.method === 'POST') {
      assert.equal(url, 'https://api.dev.runwayml.com/v1/text_to_video');
      const id = randomUUID();
      requests.push(id);
      return Response.json({ id, estimatedCost: { credits: 999 } });
    }
    const id = url.split('/').pop(), i = requests.indexOf(id);
    assert.ok(i >= 0);
    return Response.json({ id, ...results[i] });
  }
  const photo = async ({ sourceId }) => ({ binding: { sourceId, normalizedSha256: digest('same photo') },
    dataUrl: 'data:image/jpeg;base64,cHJpdmF0ZQ==' });
  const restart = () => createPacFilmService({ env, read, write, photo, fetchImpl });
  const service = restart();
  const run = (action, input = {}) => service.execute(actor, { action, provider, input });
  async function approve(input) {
    await service.heartbeat();
    const quote = await run('quote', input);
    return { ...input, consent: true, maxCostCents: quote.estimatedCostCents, quoteId: quote.quoteId };
  }
  async function work() { return runPacFilmOnce({ env, fetchImpl, service: restart() }); }
  return { store, read, write, run, approve, requests, work, restart };
}

test('input refusal reports zero credits and hides private content in both PAC views', async () => {
  const h = fixture(), approved = await h.approve(plan([scene]));
  const { id } = await h.run('start', approved);
  assert.equal((await h.work()).status, 'failed');
  const status = await h.run('status', { id }), history = await h.run('history');
  assert.equal(history.jobs[0].message, status.message);
  assert.match(status.message, /Scene 1 of 1.*input screening.*Scene charge 0 credits.*Film charges so far 0 credits.*revise/);
  assert.doesNotMatch(JSON.stringify([status,history]), /sheltered|private|THIRD_PARTY|999|https:/);
  assert.equal((await h.run('start', approved)).message, status.message);
  assert.equal((await h.work()).status, 'idle');
  assert.equal(h.requests.length, 1);
});

test('second scene rejected during output screening reports its actual charge and includes earlier charges', async () => {
  const h = fixture([success, { ...rejected, failureCode: 'SAFETY.OUTPUT.THIRD_PARTY', cost: { credits: 2.5 } }]);
  const { id } = await h.run('start', await h.approve(plan([scene, { ...scene, visual: 'Market.' }, scene])));
  assert.equal((await h.work()).status, 'failed');
  const status = await h.run('status', { id });
  assert.match(status.message, /Scene 2 of 3.*output screening.*Scene charge 2.5 credits.*Film charges so far 96.5 credits/);
  assert.equal(h.requests.length, 2);
});

test('unreported billing never becomes zero or a complete film total', async () => {
  const h = fixture([success, { ...rejected, cost: undefined }]);
  const { id } = await h.run('start', await h.approve(plan([scene, { ...scene, visual: 'Market.' }])));
  await h.work();
  assert.match((await h.run('status', { id })).message,
    /Scene charge unknown.*Film charges so far unknown.*Confirmed subtotal 94 credits/);
});

test('new IDs, duration, formatting and reimported photo cannot replay rejected content, including after restart', async () => {
  const h = fixture(), original = { ...scene, photoId: randomUUID() };
  const copy = { ...original, duration: 6, visual: 'A  SHELTERED\nbay.', photoId: randomUUID() };
  const pending = await h.approve(plan([copy]));
  await h.run('start', await h.approve(plan([original])));
  const queued = await h.run('start', await h.approve(plan([{ ...scene, visual: 'Road.' }, copy])));
  await h.work();
  const service = h.restart(), fresh = plan([copy]);
  const before = h.store.size;
  for (const [action,input] of [['start', pending], ['quote', fresh]]) {
    await assert.rejects(service.execute(actor, { action, provider, input }),
      { code: 'PAC_FILM_SCENE_1_PREVIOUSLY_REJECTED_REVISE_BEFORE_REQUOTING', status: 409 });
  }
  assert.equal(h.store.size, before);
  await h.work();
  const blocked = await h.run('status', { id: queued.id });
  assert.match(blocked.message, /Scene 2 of 2.*previously rejected.*Scene charge 0 credits.*Film charges so far 0 credits/);
  assert.equal(h.requests.length, 1);
  await h.approve(plan([{ ...copy, visual: 'View from the hills.' }]));
  await h.approve(plan([scene])); // No photo.
});

test('competing identities have only one dispatch winner and a missing receipt fails closed', async () => {
  const h = fixture(), owner = digest(actor.email);
  const guards = [sceneGuard({ ...h, owner }), sceneGuard({ ...h, owner })];
  const ids = [digest('first'),digest('second')];
  const results = await Promise.all(guards.map((guard,i) => guard.acquire(provider, scene, {}, ids[i])));
  assert.equal(results.filter(r => r === null).length, 1);
  assert.equal(results.filter(r => r === 'unconfirmed').length, 1);
  const prior = ids[results.indexOf(null)];
  assert.equal((await guards[0].inspect(plan([scene]), provider, {})).reason, 'unconfirmed');
  await h.write(runwayRequestPath(prior), { identity: prior, inputHash: digest('input'), endpoint: 'kling_4',
    requestId: randomUUID(), state: 'failed', failureType: 'content_policy_violation' });
  assert.equal((await guards[1].inspect(plan([scene]), provider, {})).reason, 'duplicate');
  assert.equal(await guards[1].inspect(plan([scene]), 'fal', {}), null);
  const unavailable = sceneGuard({ owner, read: h.read, write: async () => { throw Error('offline'); } });
  assert.equal(await unavailable.acquire(provider, { ...scene, visual: 'Novel.' }, {}, digest('other')), 'unconfirmed');
});

test('ordinary terminal failure allows a newly reviewed request, with no automatic retry', async () => {
  const h = fixture([{ ...rejected, failureCode: 'INTERNAL', cost: { credits: 12 } }]);
  const { id } = await h.run('start', await h.approve(plan([scene])));
  await h.work();
  assert.match((await h.run('status', { id })).message, /generation failure.*12 credits/);
  await h.approve(plan([scene]));
  assert.equal(h.requests.length, 1);
});

test('the same rendered prompt stays blocked when dialogue moves between fields', async () => {
  const h = fixture();
  await h.run('start', await h.approve(plan([{ ...scene, dialogue: 'Yes.' }])));
  await h.work();
  await assert.rejects(h.approve(plan([{ ...scene, visual: scene.visual + '\nSynchronized spoken dialogue: Yes.' }])),
    { code: 'PAC_FILM_SCENE_1_PREVIOUSLY_REJECTED_REVISE_BEFORE_REQUOTING' });
  assert.equal(h.requests.length, 1);
});

test('a restarted worker includes later charged scenes when refreshing an earlier clip fails', async () => {
  const h = fixture(), job = { id: digest('film'), quoteId: digest('quote'), provider, attempts: 2,
    scenes: [scene, scene, scene] };
  for (const i of [0,1]) {
    const identity = shotIdentity(job, i);
    await h.write(runwayRequestPath(identity), { identity, requestId: randomUUID(), inputHash: digest('input'),
      endpoint: 'kling_4', state: 'completed', chargedCredits: i ? 120 : 94 });
  }
  const detail = { phase: 'download', sceneNumber: 1 };
  job.failure = await failureReport(job, detail, true, { read: h.read });
  assert.match(failureMessage(job), /Scene 1 of 3.*Scene charge 94 credits.*Film charges so far 214 credits/);
  job.failure = await failureReport(job, detail, true, { read: async path => {
    if (path === runwayRequestPath(shotIdentity(job, 2))) throw Error('offline');
    return h.read(path);
  } });
  assert.match(failureMessage(job), /Film charges so far unknown.*Confirmed subtotal 214 credits/);
});

test('fal reports confirmed dollar values only for matching private request receipts', async () => {
  const h = fixture(), job = { id: digest('film'), quoteId: digest('quote'), provider: 'fal', scenes: [scene] };
  const identity = shotIdentity(job, 0);
  await h.write(falRequestPath(identity), { identity, requestId: randomUUID(), inputHash: digest('input'),
    state: 'failed', failureType: 'content_policy_violation', endpoint: FAL_MODELS.kling45Text });
  const detail = { phase: 'generation', sceneNumber: 1 };
  job.failure = await failureReport(job, detail, false, { read: h.read, falCharges: async () => [23500000] });
  assert.match(failureMessage(job), /content screening.*Scene charge \$0.0235 USD.*Film charges so far \$0.0235 USD/);
  job.failure = await failureReport(job, detail, false, { read: h.read });
  assert.match(failureMessage(job), /Scene charge unknown/);
  assert.doesNotMatch(failureMessage(job), /credits/);
});

test('preparation stops before dispatch, while recovery includes charges from a previous attempt', async () => {
  const h = fixture(), job = { id: digest('film'), quoteId: digest('quote'), provider: 'fal', scenes: [scene, scene] };
  const identity = shotIdentity(job, 0);
  const detail = { phase: 'preparation', sceneNumber: 1 };
  const options = { read: h.read, falCharges: async () => [125000000] };
  assert.deepEqual((await failureReport(job, detail, true, options)).falBilling.charges, []);
  await h.write(falRequestPath(identity), { identity, requestId: randomUUID(), inputHash: digest('input'),
    state: 'completed', endpoint: FAL_MODELS.kling45Text });
  const second = await failureReport(job, { ...detail, sceneNumber: 2 }, true, options);
  assert.deepEqual(second.falBilling.charges, [125000000]);
  const restart = await failureReport({ ...job, attempts: 2 }, detail, true, options);
  assert.deepEqual(restart.falBilling.charges, [125000000]);
});
