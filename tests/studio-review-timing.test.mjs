import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { digest } from '../api/_lib/auth.mjs';
import { studioReviewTiming } from '../api/_lib/studio-review-timing.mjs';
import { createProductionProgress } from '../api/_lib/production-progress.mjs';
import { studioReviewRole, visualReceiptPath, VISUAL_REVIEW_MODEL } from '../api/_lib/film-visual-review.mjs';
import { studioReviewFixture } from './fixtures/studio-review-edit.mjs';
import { cutawayIdFor, cutawayOperationIdentity } from '../api/_lib/fal-policy-cutaway.mjs';
import { falRequestPath, FAL_MODELS } from '../api/_lib/fal-client.mjs';

const start = Date.parse('2026-12-07T00:00:00Z'), ts = ms => new Date(start + ms).toISOString();
const sha = value => digest(JSON.stringify(value));
const policy = 'studio-continuity-still-v1';
test('a cold film production worker can load its progress and timing services', () => {
  const production = new URL('../api/_lib/film-production.mjs', import.meta.url).href;
  execFileSync(process.execPath, ['--input-type=module', '-e', 'await import(process.argv[1])', production], { timeout: 30_000 });
});
function fixture({ sameScene = false } = {}) {
  const f = studioReviewFixture(), { job } = f;
  if (sameScene) job.manifest.shots[1].sceneIndex = job.manifest.shots[0].sceneIndex;
  job.manifestHash = sha(job.manifest);
  job.lastCheckedAt = job.studioReviewEditStartedAt = ts(0); job.finishingStartedAt = ts(-55_000);
  const binding = { ...f.prior.binding, manifestHash: job.manifestHash };
  const prior = { ...f.prior, binding, bindingHash: sha(binding), createdAt: ts(-25_000), reviewedAt: ts(-17_000) };
  f.receiptPath = visualReceiptPath(job.ownerHash, job.id, prior.bindingHash);
  const edit = { version: 1, policy, ownerHash: job.ownerHash, preparedId: job.id, manifestHash: job.manifestHash,
    priorBindingHash: prior.bindingHash, priorReceiptHash: sha(prior), shotId: f.proof.shotId };
  job.studioReviewEdit = edit; delete job.finishingFailure; f.seed(f.receiptPath, prior);
  const queue = { ...f.records.get(f.queuePath).value, state: 'pending', lastFailure: null, manifestHash: job.manifestHash,
    preRenderGrantId: digest(`prerender:${f.email}:${job.manifestHash}`), orderId: digest(`${f.email}:production:${job.manifestHash}`),
    lease: { token: 'eeeeeeee-1111-4111-8111-111111111111', expiresAt: start + 1_800_000 } };
  const input = { job, queue, email: f.email, stage: 'finishing', studioFunded: true, now: start + 1000 };
  const get = (patch = {}) => studioReviewTiming({ ...input, ...patch }, { read: f.read });
  const targets = job.manifest.shots.filter(s => studioReviewRole(job,s.id));
  const artifact = { policy, shotId: edit.shotId, sourceSha256: digest('original video'), sha256: digest('corrected video') };
  function review(index, began, ended, pass = true, override = {}) {
    const shotId = targets[index].id;
    const binding = { version: 7, policy, role: studioReviewRole(job, shotId), grantHash: sha(edit),
      shotId, manifestHash: job.manifestHash, studioEditArtifact: artifact };
    const bindingHash = sha(binding), path = visualReceiptPath(job.ownerHash, job.id, bindingHash);
    f.seed(`production/visual-review-bindings/${job.ownerHash}/${job.id}/${policy}/${digest(shotId)}.json`, {
      version: 1, policy, grantHash: sha(edit), manifestHash: job.manifestHash, shotId, bindingHash });
    const decision = Object.fromEntries(Object.keys(prior.decision).map(key => [key, key === 'findings' ? [] : 'consistent']));
    if (!pass) decision.wardrobe = 'mismatch';
    f.seed(path, { version: 7, model: VISUAL_REVIEW_MODEL, state: ended === null ? 'submitting' : 'reviewed',
      attempts: 1, binding, bindingHash, createdAt: ts(began), ...(ended === null ? {} : { decision, reviewedAt: ts(ended) }), ...override });
  }
  return { ...f, prior, edit, queue, input, get, review, targets };
}

test('correction estimate is anchored to scheduling, supported on v8 and reported separately from delivery', async () => {
  const f = fixture(), first = await f.get();
  assert.equal(first.state, 'estimated'); assert.equal(first.phase, 'editing');
  assert.ok(Date.parse(first.earliestAt) > start && Date.parse(first.latestAt) > Date.parse(first.earliestAt));
  assert.deepEqual(await f.get({ now: start + 4000 }), first);
  f.job.lastCheckedAt = ts(2000); assert.deepEqual(await f.get(), first);
  delete f.job.studioReviewEditStartedAt; f.job.lastCheckedAt = ts(0);
  assert.deepEqual(await f.get(), first);
  assert.deepEqual(await f.get({ now: Date.parse(first.latestAt) + 1 }), { state: 'delayed', phase: 'editing' });
  const snap = await createProductionProgress({ read: f.read, now: () => start + 1000 }).snapshot(f.input);
  assert.deepEqual(snap.correctionTiming, first);
  assert.equal(snap.estimate.source, 'initial');
  assert.ok(Date.parse(snap.estimate.latestAt) > Date.parse(first.latestAt));
  assert.doesNotMatch(JSON.stringify(first), /@|sha256|shot|lease|manifest|grant|receipt|cost|https/);
});

test('only actual review claims advance timing and the final corrected check ends this estimate', async () => {
  const f = fixture({ sameScene: true });
  assert.equal(f.targets.length, 2);
  f.review(0, 10_000, null);
  const reviewing = await f.get({ now: start + 11_000 });
  assert.equal(reviewing.state, 'estimated'); assert.equal(reviewing.phase, 'reviewing');
  assert.deepEqual(await f.get({ now: start + 12_000 }), reviewing);
  f.review(0, 10_000, 19_000);
  const boundary = await f.get({ now: start + 20_000 }); assert.equal(boundary.state, 'estimated');
  f.review(1, 22_000, 29_000);
  assert.deepEqual(await f.get({ now: start + 30_000 }), { state: 'reviewed', phase: 'reviewing' });
  f.review(1, 22_000, 29_000, false);
  assert.deepEqual(await f.get({ now: start + 30_000 }), { state: 'unknown', phase: 'studio-review' });
});

test('confirmed backlog check and bound retry/reconciliation expose only actual check eligibility', async () => {
  const f = fixture();
  const failure = { version: 1, manifestHash: f.job.manifestHash, state: 'attention', stage: 'visual-review',
    reason: 'VISUAL_CONTINUITY_MISMATCH', recordedAt: ts(-17_000) };
  delete f.job.studioReviewEdit; f.job.finishingFailure = failure;
  Object.assign(f.queue, { state: 'attention', lastFailure: failure, nextAttemptAt: start + 11_000 }); delete f.queue.lease;
  const input = { stage: 'attention' }, unknown = { state: 'unknown', phase: 'studio-review' };
  assert.deepEqual(await f.get(input), unknown);
  const health = { ready: true, model: f.job.provider.model, recipe: f.job.provider.recipe, checkedAt: ts(0), studioReviewEditVersion: 1 };
  f.seed('production/worker-health.json', health);
  const scheduled = { state: 'scheduled', phase: 'studio-review', nextCheckAt: ts(11_000) };
  assert.deepEqual(await f.get(input), scheduled);
  assert.deepEqual(await f.get({ ...input, now: start + 15_000 }), { state: 'scheduled', phase: 'studio-review' });
  assert.deepEqual(await f.get({ ...input, now: start + 121_000 }), unknown);
  f.queue.studioEditChecked = true; assert.deepEqual(await f.get(input), unknown);
  f.queue.state = 'pending'; f.job.finishingFailure = { ...failure, state: 'retrying' };
  assert.deepEqual(await f.get(input), scheduled);
  assert.deepEqual(await f.get({ ...input, email: 'foreign@example.invalid' }), unknown);
  delete f.job.finishingFailure; f.job.status = 'uncertain';
  for (const studioFunded of [true, false]) {
    if (!studioFunded) { delete f.queue.authorizationKind; delete f.queue.preRenderGrantId; }
    assert.deepEqual(await f.get({ stage: 'reconciling', studioFunded }), scheduled);
  }
});

test('invalid claims, missing or stale evidence, manual holds and completed film never invent a resolution deadline', async () => {
  const unknown = { state: 'unknown', phase: 'studio-review' };
  for (const change of ['receipt','identity','times','lease','storage','review-model','positive-original','normal','completed']) {
    const f = fixture();
    if (change === 'receipt') f.seed(f.receiptPath, { ...f.prior, reviewedAt: ts(-12_000) });
    if (change === 'identity') f.edit.ownerHash = digest('other owner');
    if (change === 'times') f.job.studioReviewEditStartedAt = 'bad';
    if (change === 'lease') { f.queue.lease.expiresAt = start; assert.equal((await f.get()).state, 'scheduled'); continue; }
    if (change === 'storage') { assert.deepEqual(await studioReviewTiming(f.input, { read: async () => { throw Error(); } }), unknown); continue; }
    if (change === 'review-model') f.review(0, 0, null, true, { model: 'wrong' });
    if (change === 'positive-original') {
      for (const key of Object.keys(f.prior.decision)) f.prior.decision[key] = key === 'findings' ? [] : 'consistent';
      f.edit.priorReceiptHash = sha(f.prior); f.seed(f.receiptPath, f.prior);
    }
    if (change === 'normal') { delete f.job.studioReviewEdit; assert.equal(await f.get(), null); continue; }
    if (change === 'completed') { assert.equal(await f.get({ stage: 'ready' }), null); continue; }
    assert.deepEqual(await f.get(), unknown, change);
  }
});

test('a live accepted replacement uses comparable observed receipts, otherwise exposes only the check schedule', async () => {
  const f = fixture(), { job, queue } = f, target = job.manifest.shots[0];
  delete job.studioReviewEdit; job.status = 'processing';
  const duration = target.targetDurationMs / 1000;
  const keys = job.shots.map(row => digest(`${job.id}:${job.manifestHash}:${row.id}`));
  const identities = keys.map(key => digest(`${job.provider.recipe}:seedance:${key}`));
  const makeOp = (index, elapsed) => {
    const url = `https://media.example.invalid/private/${index}`;
    Object.assign(job.shots[index], { requestKey: keys[index], providerJobId: `fal-${identities[index]}`, status: 'completed',
      output: { url, contentType: 'video/mp4', durationSeconds: duration } });
    f.seed(falRequestPath(identities[index]), { version:1, identity: identities[index], state: 'completed', endpoint: FAL_MODELS.seedanceText,
      requestId: `provider-original-${index}`, result:{video:{url}}, createdAt: ts(-300_000), checkedAt: ts(-300_000 + elapsed) });
  };
  makeOp(1, 80_000); makeOp(2, 120_000);
  const original = { id: target.id, requestKey: keys[0], providerJobId: `fal-${identities[0]}`, status: 'failed' };
  job.shots[0] = original;
  const alternativeId = cutawayIdFor(job.manifest), operationIdentity = cutawayOperationIdentity(identities[0], alternativeId), inputHash = digest('independent replacement');
  const marker = job.prerenderCutaway = { version: 1, state:'processing', shotId: target.id, alternativeId,
    originalIdentity: identities[0], originalShot: structuredClone(original), operationIdentity, inputHash };
  const grant = { ...marker, version:1, kind:'prerender-policy-cutaway-v1',ownerHash:job.ownerHash,productionId:job.id,
    manifestHash:job.manifestHash,originalGrantId:queue.preRenderGrantId,originalShotHash:sha(original) };
  const grantPath = `production/prerender-cutaways/${job.ownerHash}/${job.id}.json`, opPath = falRequestPath(operationIdentity);
  f.seed(grantPath, grant);
  const op = { version:1, identity:operationIdentity,inputHash,endpoint:FAL_MODELS.seedanceText,requestId:'provider-replacement',
    state:'processing',createdAt:ts(0),checkedAt:ts(500) };
  f.seed(opPath,op); queue.nextAttemptAt = start + 15000;
  const get = (now = start + 1000) => f.get({ stage:'creating', now });
  const eta = await get();
  assert.deepEqual(eta,{phase:'replacement',state:'estimated',earliestAt:ts(48000),latestAt:ts(196000)});
  assert.deepEqual(await get(start + 10000),eta);
  assert.deepEqual(await get(start + 199000),{phase:'replacement',state:'delayed'});
  assert.doesNotMatch(JSON.stringify(eta), /provider|https|receipt|identity|shot/);
  const check = {phase:'replacement',state:'scheduled',nextCheckAt:ts(15000)};
  f.seed(opPath, { ...op, requestId: undefined }); assert.deepEqual(await get(), check);
  f.seed(opPath, op); f.records.delete(falRequestPath(identities[1])); assert.deepEqual(await get(), check);
  f.seed(grantPath, { ...grant, ownerHash: digest('another owner') });
  assert.deepEqual(await get(), {phase:'replacement',state:'unknown'});
  marker.state = 'planned'; assert.deepEqual(await get(), check);
  marker.state = 'completed'; assert.equal(await get(), null);
});
