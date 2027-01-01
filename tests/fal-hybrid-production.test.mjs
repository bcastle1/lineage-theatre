import test from 'node:test';
import assert from 'node:assert/strict';
import { workerRoutingCapability, videoEndpoint } from '../api/_lib/film-engine-routing.mjs';
import { buildFilmManifest, fictionalOperatorProject } from '../api/_lib/film-production.mjs';
import { planSeedanceShots, savedSeedancePlanningOptions } from '../api/_lib/kling-film-plan.mjs';
import { createFalProductionAdapter, falPlan, falProductionAdapter, falShotInput, SEEDANCE_RECIPE_VERSION } from '../api/_lib/fal-production.mjs';
import { digest } from '../api/_lib/auth.mjs';
import { createFalClient, FAL_MODELS } from '../api/_lib/fal-client.mjs';
import { createRemoteProductionAuthorization } from '../api/_lib/remote-production-authorization.mjs';
import { testSeedanceQualification } from './fixtures/seedance-qualification.mjs';

const sourceId = '22222222-3333-4444-8555-666666666666';
const photos = { alice: 'data:image/jpeg;base64,YWxpY2U=', ada: 'unused' };
const hash = value => digest(JSON.stringify(value));

function fixture() {
  const project = fictionalOperatorProject();
  project.duration = 24;
  project.sources.push({ id: sourceId, name: 'Alice.jpg', type: 'image/jpeg', text: '' });
  project.characters[1].referencePhotoId = sourceId;
  project.characters[1].sourceIds.push(sourceId);
  const scene = (id, character, visual, dialogue = '', narration = '') => ({
    ...project.scenes[0], id, title: id, characterIds: [character], visual, dialogue, narration,
  });
  project.scenes = [
    scene('Departure', 'alice', 'Alice runs alongside the train.', 'Alice: Wait for me!'),
    scene('Platform', 'ada', 'Ada carries a suitcase down the steps.', '', 'She heard the whistle.'),
    scene('Boarding', 'alice', 'Alice jumps aboard the moving train.'),
    scene('Station', 'ada', 'Ada waves a handkerchief from the platform.'),
  ];
  const { manifest } = buildFilmManifest(project);
  manifest.screenplay.characters[1].referencePhoto = { version: 1, sourceId, ownerHash: 'a'.repeat(64), sha256: 'b'.repeat(64),
    normalizedSha256: 'c'.repeat(64), contentType: 'image/jpeg', sizeBytes: 200, etag: 'synthetic-etag', normalization: 'jpeg-1600-q90-v1' };
  return manifest;
}

const routed = () => planSeedanceShots(fixture(), { engineRoutingVersion: 1 });
const routes = [FAL_MODELS.seedance26, FAL_MODELS.seedance26Text, FAL_MODELS.kling45, FAL_MODELS.kling45Text];
const now = Date.parse('2027-01-01T00:00:00Z');
const productionId = 'aaaa0000-0000-4000-8000-111111111111';

function submission(manifest, index) {
  const manifestHash = hash(manifest), shot = manifest.shots[index];
  return { productionId, manifest, manifestHash, shot, email: 'fixture@example.test',
    idempotencyKey: digest([productionId, manifestHash, shot.id].join(':')), authorizeSpend: async () => true };
}

// These in-memory receipts and prices cannot submit work or access customer files.
function setup() {
  const health = { ready: true, checkedAt: new Date(now).toISOString(), model: 'seedance', recipe: SEEDANCE_RECIPE_VERSION,
    deliveryChecksVersion: 1, referencePhotoVersion: 1, visualChecksVersion: 1, pacedSpeechVersion: 1, stagingVersion: 1,
    cutGroundingVersion: 2, engineRoutingVersion: 1 };
  const prices = { videoMicroUsdPerSecond: 1_300_000, actionMicroUsdPerSecond: 246_000, referenceMicroUsd: 0,
    pricingVersion: 'fixture-hybrid', expiresAt: new Date(now + 60000).toISOString() };
  const reads = [], priceLookups = [], submissions = [], saved = new Map();
  const client = {
    get: async identity => saved.get(identity),
    submit: async request => {
      submissions.push(request);
      const receipt = { identity: request.identity, endpoint: request.endpoint, inputHash: hash(request.input),
        state: 'queued', requestId: 'fixture-request-' + submissions.length };
      saved.set(receipt.identity, receipt);
      return receipt;
    },
    poll: async identity => ({ ...saved.get(identity), state: 'processing' }),
  };
  const adapter = createFalProductionAdapter({ engineRoutingVersion: 1, requireWorker: true, key: 'fixture',
    qualification: testSeedanceQualification(), now: () => now, client, fetchImpl: () => assert.fail('Unexpected HTTP call'),
    read: async path => { reads.push(path); return path === 'production/worker-health.json' ? { value: health } : null; },
    selectedPhoto: async (_, character) => photos[character.id], normalizeKlingReference: async value => value,
    pricing: async model => {
      priceLookups.push(model);
      return model === 'hybrid' ? prices : { videoMicroUsdPerSecond: 1_200_000, referenceMicroUsd: 0, expiresAt: prices.expiresAt };
    } });
  return { adapter, health, prices, reads, priceLookups, submissions, saved };
}

test('final timed cuts route dialogue and narration to Seedance 2.6 and wordless motion to Kling 4.5', () => {
  const manifest = routed(), plan = falPlan(manifest, 'seedance');
  assert.deepEqual(plan.shots.map(s => s.endpoint), routes);
  assert.equal(plan.referenceCount, 0);
  const payloads = plan.shots.map(shot => falShotInput(manifest, shot, 'seedance', photos));
  assert.deepEqual(payloads.map(p => p.image_urls), [[photos.alice], undefined, [photos.alice], undefined]);
  assert.ok(payloads[0].prompt.includes('Alice: Wait for me!'));
  assert.ok(payloads[1].prompt.includes('She heard the whistle.'));
  assert.equal(payloads[0].task, 'reference');
  assert.equal(payloads[1].task, undefined);
  for (const [i, body] of payloads.entries()) {
    assert.equal(body.resolution, '1080p');
    assert.equal(body.aspect_ratio, '16:9');
    assert.ok(body.prompt.includes(plan.shots[i].visualBeat));
    if (i < 2) {
      assert.equal(body.generate_audio, true);
      assert.equal(body.duration, String(plan.shots[i].seconds));
    } else {
      assert.equal(body.duration, plan.shots[i].seconds);
      assert.match(body.prompt, /Native ambience only/);
      assert.doesNotMatch(body.prompt, /Wait for me!|She heard the whistle/);
      for (const key of ['task', 'codec', 'output_format', 'bitrate_mode', 'generate_audio', 'seed']) assert.ok(!Object.hasOwn(body, key));
    }
  }
  assert.throws(() => falShotInput(manifest, plan.shots[2], 'seedance', {}), { code: 'PRODUCTION_PHOTO_UNAVAILABLE' });
  assert.throws(() => videoEndpoint(manifest, plan.shots[2], 10), { code: 'TOO_MANY_ACTION_REFERENCES' });
});

test('one scene can switch engines after its spoken line without repeating the words', () => {
  const project = fictionalOperatorProject();
  project.duration = 24;
  project.scenes = [{ ...project.scenes[0], dialogue: 'Alice: Let us go.', narration: '',
    visual: 'Alice raises her hand. Alice steps off the train. Alice runs across the platform.' }];
  const manifest = planSeedanceShots(buildFilmManifest(project).manifest, { engineRoutingVersion: 1 });
  const { shots } = falPlan(manifest, 'seedance');
  assert.deepEqual(shots.map(s => s.endpoint), [FAL_MODELS.seedance26Text, FAL_MODELS.kling45Text, FAL_MODELS.kling45Text]);
  assert.deepEqual(shots.map(s => s.dialogue), [project.scenes[0].dialogue, '', '']);
});

test('saved plan hashes replay with the original routes and an unknown version fails closed', () => {
  const old = planSeedanceShots(fixture()), current = routed();
  assert.equal(Object.hasOwn(old.productionPlan, 'engineRoutingVersion'), false);
  assert.equal(current.productionPlan.engineRoutingVersion, 1);
  assert.notEqual(hash(old), hash(current));
  assert.deepEqual(old.shots, current.shots);
  for (const manifest of [old, current]) {
    const replay = planSeedanceShots(fixture(), savedSeedancePlanningOptions(manifest));
    assert.equal(hash(replay), hash(manifest));
    assert.equal(planSeedanceShots(manifest, { engineRoutingVersion: 1 }), manifest);
  }
  assert.deepEqual(falPlan(old, 'seedance').shots.map(s => s.endpoint),
    [FAL_MODELS.seedance, FAL_MODELS.seedanceText, FAL_MODELS.seedance, FAL_MODELS.seedanceText]);
  // Historical wordless reference shot, including the original prompt bytes and seed.
  assert.equal(hash(falShotInput(old, old.shots[2], 'seedance', photos)), 'c12ae9a8530cf07b1a9a5cebaa8ad2f0ae2df8a0db0285e822e97f8a5e1952c8');
  current.productionPlan.engineRoutingVersion = 2;
  assert.throws(() => falPlan(current, 'seedance'), /routing version/);
  assert.throws(() => planSeedanceShots(fixture(), savedSeedancePlanningOptions(current)), /routing version/);
});

test('mixed quotes and spend ceilings bill each generated second and retain legacy quotes', async () => {
  const { adapter, prices, priceLookups, health } = setup();
  const manifest = routed(), input = { manifest, manifestHash: hash(manifest) };
  assert.deepEqual(falPlan(manifest, 'seedance').shots.map(s => s.seconds), [8, 8, 5, 5]);
  const quote = await adapter.quote(input);
  assert.equal(quote.providerCostCents, 2326);
  assert.equal((await adapter.validateManifest(manifest)).maximumCostCents, quote.providerCostCents);
  assert.deepEqual(priceLookups, ['hybrid', 'hybrid']);
  prices.actionMicroUsdPerSecond += 1000;
  assert.notEqual((await adapter.quote(input)).quoteReference, quote.quoteReference);
  delete health.engineRoutingVersion;
  const old = planSeedanceShots(fixture());
  const legacy = await adapter.quote({ manifest: old, manifestHash: hash(old) });
  assert.equal(priceLookups.at(-1), 'seedance');
  assert.equal(legacy.providerCostCents, 3120);
  assert.equal(legacy.quoteReference, digest([SEEDANCE_RECIPE_VERSION, 'seedance', hash(old), 1_200_000, 0].join(':')));
});

test('the worker must advertise the exact routing capability before pricing or spending', async () => {
  const { adapter, health, reads, priceLookups, submissions } = setup();
  const manifest = routed(), input = submission(manifest, 3);
  for (const version of [undefined, 0, '1', 2]) {
    health.engineRoutingVersion = version;
    await assert.rejects(adapter.validateManifest(manifest), /engine checks/);
    await assert.rejects(adapter.submitShot(input), /engine checks/);
  }
  assert.ok(reads.includes('production/worker-health.json'));
  assert.deepEqual(priceLookups, []);
  assert.deepEqual(submissions, []);
  health.engineRoutingVersion = 1;
  await assert.rejects(adapter.submitShot({ ...input, authorizeSpend: async () => false }), /not authorized/);
  assert.deepEqual(submissions, []);
});

test('automatic scene separation requires the exact planning and worker capabilities before pricing and spending', async () => {
  assert.equal(falProductionAdapter.sceneSeparationVersion, 1);
  assert.throws(() => createFalProductionAdapter({ sceneSeparationVersion: 1 }));
  assert.throws(() => createFalProductionAdapter({ engineRoutingVersion: 1, sceneSeparationVersion: 2 }));
  const { adapter, health, priceLookups, submissions } = setup();
  const manifest = planSeedanceShots(fixture(), { engineRoutingVersion: 1, sceneSeparationVersion: 1 });
  assert.equal(manifest.productionPlan.sceneSeparationVersion, 1);
  const input = submission(manifest, 0);
  for (const version of [undefined, 0, '1', 2]) {
    health.sceneSeparationVersion = version;
    await assert.rejects(adapter.quote(input), /engine checks/);
    await assert.rejects(adapter.submitShot(input), /engine checks/);
  }
  health.sceneSeparationVersion = 1;
  delete health.engineRoutingVersion;
  await assert.rejects(adapter.validateManifest(manifest), /engine checks/);
  assert.deepEqual(priceLookups, []);
  assert.deepEqual(submissions, []);
  health.engineRoutingVersion = 1;
  assert.ok((await adapter.quote(input)).providerCostCents > 0);
  const result = await adapter.submitShot(input);
  assert.equal(result.status, 'queued');
  delete health.sceneSeparationVersion;
  assert.equal((await adapter.pollAcceptedShot({ ...input, providerJobId: result.providerJobId })).status, 'processing');
  assert.equal(submissions.length, 1);
});

test('a scene separation marker cannot activate an ungrounded or legacy plan', () => {
  const current = routed();
  const plan = { ...current.productionPlan, sceneSeparationVersion: 1 };
  const invalid = [{ engineRoutingVersion: undefined }, { cutGroundingVersion: undefined },
    { stagingVersion: 0 }, { pacingVersion: 0 }, { provider: 'kling' }, { sceneSeparationVersion: '1' }, { sceneSeparationVersion: 2 }];
  for (const change of invalid)
    assert.throws(() => videoEndpoint({ productionPlan: { ...plan, ...change } }, current.shots[0], 1), /routing version/);
  delete plan.engineRoutingVersion;
  assert.throws(() => videoEndpoint({ productionPlan: plan }, current.shots[0], 1), /routing version/);
});

test('shot continuity requires a separated plan and a matching worker before pricing or spending', async () => {
  const versions = { engineRoutingVersion: 1, sceneSeparationVersion: 1, shotContinuityVersion: 1 };
  assert.equal(falProductionAdapter.shotContinuityVersion, 1);
  assert.throws(() => createFalProductionAdapter({ ...versions, sceneSeparationVersion: undefined }));
  assert.throws(() => createFalProductionAdapter({ ...versions, shotContinuityVersion: 2 }));
  const { adapter, health, priceLookups, submissions } = setup();
  const manifest = planSeedanceShots(fixture(), versions);
  const input = submission(manifest, 0);
  assert.equal(manifest.productionPlan.shotContinuityVersion, 1);
  for (const missing of ['engineRoutingVersion', 'sceneSeparationVersion', 'cutGroundingVersion', 'pacingVersion', 'stagingVersion']) {
    const plan = { ...manifest.productionPlan };
    delete plan[missing];
    assert.throws(() => videoEndpoint({ productionPlan: plan }, input.shot, 1), /routing version/);
  }
  health.sceneSeparationVersion = 1;
  for (const shotContinuityVersion of [undefined, 0, '1', 2]) {
    health.shotContinuityVersion = shotContinuityVersion;
    const plan = { ...manifest.productionPlan, shotContinuityVersion };
    assert.throws(() => videoEndpoint({ productionPlan: plan }, input.shot, 1), /routing version/);
    await assert.rejects(adapter.quote(input), /engine checks/);
    await assert.rejects(adapter.submitShot(input), /engine checks/);
  }
  health.shotContinuityVersion = 1;
  delete health.sceneSeparationVersion;
  await assert.rejects(adapter.validateManifest(manifest), /engine checks/);
  assert.deepEqual(priceLookups, []);
  assert.deepEqual(submissions, []);
  health.sceneSeparationVersion = 1;
  assert.ok((await adapter.quote(input)).providerCostCents > 0);
  const result = await adapter.submitShot(input);
  assert.equal(result.status, 'queued');
  delete health.shotContinuityVersion;
  assert.equal((await adapter.pollAcceptedShot({ ...input, providerJobId: result.providerJobId })).status, 'processing');
  assert.equal(submissions.length, 1);
});

test('each submission uses the planned endpoint and already accepted shots poll without fresh capability', async () => {
  const { adapter, submissions, health } = setup();
  const manifest = routed();
  for (const [i, endpoint] of routes.entries()) {
    const input = submission(manifest, i);
    const result = await adapter.submitShot(input);
    assert.equal(result.status, 'queued');
    assert.equal(submissions[i].endpoint, endpoint);
    assert.equal(submissions[i].policyAccount, input.email);
    assert.deepEqual(submissions[i].input, falShotInput(manifest, input.shot, 'seedance', photos));
    assert.equal(result.providerJobId, 'fal-' + digest([SEEDANCE_RECIPE_VERSION, 'seedance', input.idempotencyKey].join(':')));
    delete health.engineRoutingVersion;
    const accepted = { ...input, providerJobId: result.providerJobId, authorizeSpend: () => assert.fail('Cannot spend on poll') };
    assert.equal((await adapter.pollAcceptedShot(accepted)).status, 'processing');
    assert.equal((await adapter.reconcileShot(accepted)).status, 'processing');
    health.engineRoutingVersion = 1;
  }
  delete health.engineRoutingVersion;
  const old = planSeedanceShots(fixture());
  await adapter.submitShot(submission(old, 2));
  assert.equal(submissions.length, 5);
  assert.equal(submissions[4].endpoint, FAL_MODELS.seedance);
  assert.notEqual(submissions[4].identity, submissions[2].identity);
});

test('failed or uncertain routed receipts never trigger a fallback submission', async () => {
  const { adapter, submissions, saved } = setup();
  const manifest = routed();
  for (const i of [0, 3]) {
    const input = submission(manifest, i);
    const { providerJobId } = await adapter.submitShot(input);
    const receipt = saved.get(providerJobId.slice(4));
    delete receipt.requestId;
    for (const state of ['uncertain', 'failed']) {
      receipt.state = state;
      assert.equal((await adapter.reconcileShot({ ...input, providerJobId })).status, state);
    }
    receipt.endpoint = FAL_MODELS.seedanceText;
    await assert.rejects(adapter.reconcileShot({ ...input, providerJobId }));
  }
  assert.deepEqual(submissions.map(s => s.endpoint), [routes[0], routes[3]]);
});

test('a missing worker key cannot send a routed request through the old account', async () => {
  const client = createFalClient({ key: 'fixture-legacy', routedKey: '', submissionEndpoints: routes, read: async () => null,
    write: () => assert.fail('Never claim unconfigured work'), fetchImpl: () => assert.fail('Never send unconfigured work') });
  for (const endpoint of routes) await assert.rejects(client.submit({ endpoint, identity: digest(endpoint), input: { prompt: 'Fixture' } }),
    { code: 'FAL_KEY_REQUIRED' });
});

test('the default client allows only legacy routes and scoped routes keep their worker key through polling', async t => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { FAL_KEY: 'fixture-original', FAL_ROUTED_VIDEO_KEY: 'fixture-worker' };
  for (const endpoint of [...routes, FAL_MODELS.seedance, FAL_MODELS.seedanceText]) {
    const records = new Map(), calls = [];
    const identity = digest(endpoint), id = 'fixture-request-123';
    const root = 'https://queue.fal.run/' + endpoint;
    const result = root + '/requests/' + id;
    const options = {
      read: async path => records.get(path), write: async (path, value) => records.set(path, { value, etag: hash(value) }),
      fetchImpl: async (url, options) => {
        calls.push([options.method, url, options.headers.Authorization]);
        if (options.method === 'POST') return Response.json({ request_id: id, status_url: result + '/status', response_url: result });
        if (url.endsWith('/status')) return Response.json({ status: 'COMPLETED', request_id: id });
        return Response.json({ video: { url: 'https://v3.fal.media/fixture.mp4' } });
      } };
    const request = { endpoint, identity, input: { prompt: 'Fixture' } };
    const routed = routes.includes(endpoint);
    const auth = routed ? 'Key fixture-worker' : 'Key fixture-original';
    if (routed) {
      await assert.rejects(createFalClient(options).submit(request), { code: 'FAL_LEGACY_SUBMISSION_DISABLED' });
      assert.equal(records.size, 0);
      assert.deepEqual(calls, []);
    }
    const client = createFalClient(routed ? { ...options, submissionEndpoints: routes } : options);
    assert.equal((await client.submit(request)).state, 'queued');
    assert.equal((await client.poll(identity, { requireRequestMatch: true })).state, 'completed');
    assert.equal((await client.submit(request)).state, 'completed');
    assert.deepEqual(calls, [['POST', root, auth], ['GET', result + '/status', auth], ['GET', result, auth]]);
  }
});

test('routing capability requires four distinct qualified samples for the configured billing account', async () => {
  const proof = { version: 1, account: 'fixture-billing', commercialUse: true, source: 'production-account',
    reviewedAt: new Date(now).toISOString(), samples: routes.map((endpoint, i) => ({
      ...testSeedanceQualification().technicalSamples[0], endpoint, requestId: 'fixture-request-' + i, mediaSha256: digest(endpoint),
      commercialUseSource: 'https://fal.ai/models/' + endpoint,
    })) };
  const env = { FAL_ROUTED_VIDEO_KEY: 'fixture', FAL_BILLING_ACCOUNT: proof.account, FILM_ROUTING_QUALIFICATION: JSON.stringify(proof) };
  assert.deepEqual(workerRoutingCapability(env), { engineRoutingVersion: 1, sceneSeparationVersion: 1, shotContinuityVersion: 1, visualReferenceVersion:1, performanceContinuityVersion:1 });
  const auth = createRemoteProductionAuthorization({
    adapter: falProductionAdapter, env: { ...env, LINEAGE_WORKER_SECRET: digest('fixture') },
    fetchImpl: async (_, request) => {
      const body = JSON.parse(request.body);
      assert.equal(body.engineRoutingVersion, 1);
      assert.equal(body.sceneSeparationVersion, 1);
      assert.equal(body.shotContinuityVersion, 1);
      assert.equal(body.visualReferenceVersion, 1);
      assert.equal(body.performanceContinuityVersion, 1);
      assert.equal(Object.hasOwn(body, 'FAL_ROUTED_VIDEO_KEY'), false);
      return Response.json({ allowed: true });
    },
  });
  assert.equal((await auth.authorizeProduction({ preparedId: productionId })).allowed, true);
  for (const invalid of [{ FAL_ROUTED_VIDEO_KEY: '' }, { FAL_BILLING_ACCOUNT: 'other' }, { FILM_ROUTING_QUALIFICATION: '{' }])
    assert.deepEqual(workerRoutingCapability({ ...env, ...invalid }), {});
  for (const mutate of [p => { p.commercialUse = 'false'; }, p => { p.source = 'example'; }, p => p.samples.pop(),
    p => { p.samples[2].requestId = p.samples[0].requestId; }, p => { p.samples[1].mediaSha256 = p.samples[2].mediaSha256; },
    p => { p.samples[3].endpoint = FAL_MODELS.kling; }, p => { p.samples[0].nativeAudio = false; },
    p => { p.samples[1].fullDecodePassed = false; }, p => { p.samples[2].browserPlaybackPassed = false; }]) {
    const invalid = structuredClone(proof);
    mutate(invalid);
    assert.deepEqual(workerRoutingCapability({ ...env, FILM_ROUTING_QUALIFICATION: JSON.stringify(invalid) }), {}, String(mutate));
  }
});
