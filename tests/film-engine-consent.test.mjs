import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../api/_lib/auth.mjs';
import { FAL_MODELS } from '../api/_lib/fal-client.mjs';
import { createFalProductionAdapter, falPlan, falProductionAdapter } from '../api/_lib/fal-production.mjs';
import { createFilmProductionService, fictionalOperatorProject } from '../api/_lib/film-production.mjs';

const email = 'studio@example.invalid';
const routes = job => falPlan(job.manifest, 'seedance').shots.map(shot => shot.endpoint);

function fixture() {
  const records = new Map(), project = fictionalOperatorProject();
  project.scenes[1].narration = '';
  const request = { email, project, preparationConsent: true, visualReferenceVersion:1, performanceContinuityVersion:1, idempotencyKey: 'fictional-preparation-001' };
  const service = adapter => createFilmProductionService({ adapter, now: () => Date.parse('2026-12-01T00:00:00Z'),
    readRecordImpl: async path => structuredClone(records.get(path) ?? null),
    writeRecordImpl: async (path, value) => {
      assert.ok(!records.has(path), 'A retry must never replace a saved plan');
      records.set(path, { value: structuredClone(value), etag: 'initial' });
    } });
  return { request, records, current: service(falProductionAdapter), legacy: service(createFalProductionAdapter()),
    visual: service(createFalProductionAdapter({engineRoutingVersion:1,sceneSeparationVersion:1,shotContinuityVersion:1,visualReferenceVersion:1})),
    separated: service(createFalProductionAdapter({engineRoutingVersion:1,sceneSeparationVersion:1})),
    previous: service(createFalProductionAdapter({engineRoutingVersion:1})) };
}

test('a new customer plan needs both preparation consent and the current processing notice', async () => {
  const { request, current, records } = fixture();
  await assert.rejects(current.prepare({ ...request, preparationConsent: false, engineRoutingVersion: 1 }),
    { status: 400, code: 'INVALID_PRODUCTION_REQUEST' });
  for (const engineRoutingVersion of [undefined, null, false, true, 0, '1', 2]) {
    await assert.rejects(current.prepare({ ...request, engineRoutingVersion }),
      { status: 409, code: 'FILM_PROCESSING_CONSENT_REQUIRED' });
  }
  assert.equal(records.size, 0);
  for (const visualReferenceVersion of [undefined,0,2,'1',true])
    await assert.rejects(current.prepare({...request,engineRoutingVersion:1,visualReferenceVersion}),{code:'FILM_PROCESSING_CONSENT_REQUIRED'});
  for (const performanceContinuityVersion of [undefined,0,2,'1',true])
    await assert.rejects(current.prepare({...request,engineRoutingVersion:1,performanceContinuityVersion}),{code:'FILM_PROCESSING_CONSENT_REQUIRED'});
  const approved = { ...request, engineRoutingVersion: 1 };
  const saved = await current.prepare(approved);
  const job = await current.getPrepared({ email, id: saved.id });
  assert.equal(job.preparationConsentAt, saved.createdAt);
  assert.equal(job.manifest.productionPlan.performanceContinuityVersion, 1);
  assert.equal(job.manifest.productionPlan.engineRoutingVersion, 1);
  assert.equal(job.manifest.productionPlan.sceneSeparationVersion, 1);
  assert.equal(job.manifest.productionPlan.shotContinuityVersion, 1);
  assert.equal(saved.manifestHash, digest(JSON.stringify(job.manifest)));
  assert.deepEqual(routes(job), [FAL_MODELS.seedance26Text, FAL_MODELS.kling45, FAL_MODELS.seedance26Text]);
  for (const shot of job.shots) assert.equal(shot.requestKey, digest([saved.id, saved.manifestHash, shot.id].join(':')));
  assert.deepEqual(await current.prepare(approved), saved);
  assert.equal(records.size, 1);
});

test('retrying an earlier preparation preserves its original routes even after a new disclosure', async () => {
  const { request, legacy, current, records } = fixture();
  const saved = await legacy.prepare(request), original = await legacy.getPrepared({ email, id: saved.id });
  assert.ok(!Object.hasOwn(original.manifest.productionPlan, 'engineRoutingVersion'));
  assert.deepEqual(routes(original), Array(3).fill(FAL_MODELS.seedanceText));
  assert.deepEqual(await current.prepare(request), saved);
  assert.deepEqual(await current.prepare({ ...request, engineRoutingVersion: 1 }), saved);
  assert.deepEqual(await current.getPrepared({ email, id: saved.id }), original);
  const fresh = await current.prepare({ ...request, idempotencyKey: 'fictional-preparation-002', engineRoutingVersion: 1 });
  const next = await current.getPrepared({ email, id: fresh.id });
  assert.notEqual(fresh.manifestHash, saved.manifestHash);
  assert.deepEqual(next.provider, original.provider);
  assert.deepEqual(routes(next), [FAL_MODELS.seedance26Text, FAL_MODELS.kling45, FAL_MODELS.seedance26Text]);
  delete next.manifest.productionPlan.engineRoutingVersion;
  delete next.manifest.productionPlan.sceneSeparationVersion;
  delete next.manifest.productionPlan.shotContinuityVersion;
  delete next.manifest.productionPlan.visualReferenceVersion;
  delete next.manifest.productionPlan.performanceContinuityVersion;
  for (const shot of next.manifest.shots) { delete shot.staging.edit; delete shot.staging.references; }
  assert.deepEqual(next.manifest, original.manifest);
  assert.equal(records.size, 2);
});

test('new customer preparations split mixed scenes automatically while dual-engine retries retain the old edit',async()=>{
  const {request,current,previous}=fixture();
  const project=request.project;
  project.duration=30;
  project.scenes[1].visual='Alice says goodbye. Ada walks away.';
  project.scenes[1].dialogue='Alice: Good luck.';
  const approved={...request,engineRoutingVersion:1};
  const saved=await previous.prepare(approved);
  const original=await previous.getPrepared({email,id:saved.id});
  assert.equal(original.manifest.productionPlan.sceneSeparationVersion,undefined);
  assert.deepEqual(await current.prepare(approved),saved);
  assert.deepEqual(await current.getPrepared({email,id:saved.id}),original);
  const fresh=await current.prepare({...approved,idempotencyKey:'new-automatic-cut-001'});
  const job=await current.getPrepared({email,id:fresh.id});
  const mixed=falPlan(job.manifest,'seedance').shots.filter(s=>s.sceneIndex===1);
  assert.deepEqual(mixed.map(s=>s.endpoint),[FAL_MODELS.seedance26Text,FAL_MODELS.kling45]);
  assert.deepEqual(mixed.map(s=>s.visualBeat),['Alice says goodbye.','Ada walks away.']);
  assert.notEqual(fresh.manifestHash,saved.manifestHash);
  assert.deepEqual(await current.prepare({...approved,idempotencyKey:'new-automatic-cut-001'}),fresh);
});

test('a separated edit prepared before shot continuity keeps its original hash, cuts and request keys on retry', async () => {
  const { request, records, separated, current } = fixture();
  request.project.duration = 30;
  Object.assign(request.project.scenes[1], { visual: 'Alice says goodbye. Ada walks away.', dialogue: 'Alice: Good luck.' });
  const approved = { ...request, engineRoutingVersion: 1 };
  const saved = await separated.prepare(approved);
  const original = await separated.getPrepared({ email, id: saved.id });
  assert.equal(original.manifest.productionPlan.sceneSeparationVersion, 1);
  assert.ok(!Object.hasOwn(original.manifest.productionPlan, 'shotContinuityVersion'));
  assert.deepEqual(await current.prepare({ ...approved, shotContinuityVersion: 1 }), saved);
  assert.deepEqual(await current.getPrepared({ email, id: saved.id }), original);
  const fresh = await current.prepare({ ...approved, idempotencyKey: 'new-continuity-film-001', shotContinuityVersion: 0 });
  const next = await current.getPrepared({ email, id: fresh.id });
  assert.equal(next.manifest.productionPlan.shotContinuityVersion, 1);
  assert.deepEqual(routes(next),routes(original).map(r=>r===FAL_MODELS.kling45Text?FAL_MODELS.kling45:r));
  assert.notEqual(fresh.manifestHash, saved.manifestHash);
  assert.equal(records.size, 2);
});

test('a saved visual-reference order retains its original request bytes and original processing notice', async () => {
  const { request, current, visual }=fixture();
  const prior={...request,engineRoutingVersion:1};
  delete prior.performanceContinuityVersion;
  const saved=await visual.prepare(prior);
  const original=await visual.getPrepared({email,id:saved.id});
  assert.equal(original.manifest.productionPlan.performanceContinuityVersion,undefined);
  assert.deepEqual(await current.prepare(prior),saved);
  assert.deepEqual(await current.prepare({...prior,performanceContinuityVersion:1}),saved);
  assert.deepEqual(await current.getPrepared({email,id:saved.id}),original);
});
