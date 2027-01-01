import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../api/_lib/auth.mjs';
import { createFalClient, falRequestPath, FAL_MODELS } from '../api/_lib/fal-client.mjs';
import { FAL_FUNDING_PATH } from '../api/_lib/fal-funding.mjs';
import { cutawayInput } from '../api/_lib/fal-policy-cutaway.mjs';
import { createFalProductionAdapter } from '../api/_lib/fal-production.mjs';
import { preRenderPath } from '../api/_lib/film-prerender.mjs';
import { fictionalOperatorProject } from '../api/_lib/film-production.mjs';
import { authorizePrerenderCutaway, validatePrerenderCutaway } from '../api/_lib/prerender-cutaway.mjs';
import { studioReviewTiming } from '../api/_lib/studio-review-timing.mjs';
import { cutawayFixture } from './fixtures/prerender-cutaway.mjs';
import { testSeedanceQualification } from './fixtures/seedance-qualification.mjs';

const hash = value => digest(JSON.stringify(value));
const routed = { engineRoutingVersion: 1 };
const invalid = { code: 'PRERENDER_CUTAWAY_INVALID' };

test('a rejected speech cut funds one wordless Kling replacement and binds timing and final evidence to it', async () => {
  const h = await cutawayFixture(undefined, routed);
  const { job, input, read, seed, deps: { now, write } } = h;
  const { id, email, manifestHash, shotId, alternativeId, leaseToken, operationIdentity } = input;
  const shot = job.manifest.shots[0], original = job.shots[0], posts = [];
  assert.equal(h.source.endpoint, FAL_MODELS.seedance26Text);
  seed('production/worker-health.json', { ...job.provider, ...routed, checkedAt: new Date(now()).toISOString(), ready: true,
    deliveryChecksVersion: 1, visualChecksVersion: 1, pacedSpeechVersion: 1, stagingVersion: 1, cutGroundingVersion: 2 });
  const request_id = 'wordless-cutaway', base = 'https://queue.fal.run/kling/v4.5-preview/requests/' + request_id;
  const fetchImpl = async (url, { method, body }) => {
    if (method === 'POST') {
      posts.push({ url, input: JSON.parse(body) });
      return Response.json({ request_id, status_url: base + '/status', response_url: base });
    }
    if (method === 'HEAD') return new Response(null, { headers: { 'content-type': 'video/mp4', 'content-length': '1024' } });
    if (url === base + '/status') return Response.json({ status: 'COMPLETED', request_id });
    assert.equal(url, base);
    return Response.json({ video: { url: 'https://v3.fal.media/cutaway.mp4', file_size: 1024 } });
  };
  const client = createFalClient({ read, write, now, fetchImpl, routedKey: 'offline', submissionEndpoints: [FAL_MODELS.kling45Text] });
  const adapter = createFalProductionAdapter({ ...routed, client, read, now, fetchImpl, qualification: testSeedanceQualification(),
    pricing: async model => {
      assert.equal(model, 'hybrid');
      return { videoMicroUsdPerSecond: 1_300_000, actionMicroUsdPerSecond: 246_000, referenceMicroUsd: 0,
        expiresAt: new Date(now() + 60_000).toISOString() };
    } });
  const run = () => adapter.runApprovedCutaway({ email, productionId: id, manifestHash, manifest: job.manifest, shot,
    idempotencyKey: original.requestKey, providerJobId: original.providerJobId }, { alternativeId,
    authorizeReplacement: proposal => authorizePrerenderCutaway({ ...proposal, email, id, leaseToken }, h.deps) });
  const queued = await run();
  assert.equal(queued.status, 'queued');
  assert.deepEqual(posts, [{ url: 'https://queue.fal.run/' + FAL_MODELS.kling45Text,
    input: cutawayInput(h.source.seconds, alternativeId, shot, true) }]);
  assert.equal(posts[0].input.duration, h.source.seconds);
  assert.match(posts[0].input.prompt, /No people, likenesses, voices/);
  assert.ok(!posts[0].input.prompt.includes(shot.narration));
  const marker = job.prerenderCutaway;
  Object.assign(marker, queued.recovery, { state: 'processing' });
  const queue = { ...(await read(h.ticketPath)).value, attempts: 1, nextAttemptAt: now() + 15000 };
  const timing = () => studioReviewTiming({ job, email, queue, stage: 'creating', studioFunded: true, now: now() }, { read });
  const path = falRequestPath(operationIdentity), accepted = (await read(path)).value;
  assert.equal((await timing()).state, 'scheduled');
  seed(path, { ...accepted, endpoint: FAL_MODELS.seedance26Text });
  assert.equal((await timing()).state, 'unknown');
  seed(path, accepted);
  const completed = await run();
  assert.equal(completed.status, 'completed');
  assert.equal(posts.length, 1);
  Object.assign(original, { status: 'completed', output: completed.output, recovery: { ...completed.recovery, originalShot: marker.originalShot } });
  marker.state = 'completed';
  const verify = () => validatePrerenderCutaway({ email, id, job, shotId }, { read });
  assert.equal((await verify()).maximumCostCents, Math.ceil(h.source.seconds * 24.6));
  assert.deepEqual((await read(preRenderPath(email, id))).value, h.grant);
  seed(path, { ...(await read(path)).value, endpoint: FAL_MODELS.seedanceText });
  await assert.rejects(verify(), invalid);
});

test('action refusals cannot substitute legacy costs, legacy inputs or an unrelated source receipt', async () => {
  const project = fictionalOperatorProject();
  project.scenes[0].dialogue = project.scenes[0].narration = '';
  const h = await cutawayFixture(project, routed), { source, input, job, seed, read } = h;
  assert.equal(source.endpoint, FAL_MODELS.kling45Text);
  const authorize = changes => authorizePrerenderCutaway({ ...input, ...changes }, h.deps);
  await assert.rejects(authorize({ maximumCostCents: source.seconds * 120 }), invalid);
  await assert.rejects(authorize({ inputHash: hash(cutawayInput(source.seconds, input.alternativeId, job.manifest.shots[0])) }), invalid);
  // A matching pair of refusal records must still match the frozen text request.
  const path = falRequestPath(input.originalIdentity), wrong = digest('different action');
  seed(path, { ...(await read(path)).value, inputHash: wrong });
  seed(h.policyPath, { ...(await read(h.policyPath)).value, sourceInputHash: wrong });
  await assert.rejects(h.authorize(), invalid);
  assert.equal((await read(FAL_FUNDING_PATH)).value.entries.length, 1);
});
