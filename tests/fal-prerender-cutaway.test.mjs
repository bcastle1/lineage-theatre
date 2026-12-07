import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../api/_lib/auth.mjs';
import { createFalClient, falRequestPath, FAL_MODELS } from '../api/_lib/fal-client.mjs';
import { CUTAWAY_ID, STORY_INSERT_ID, cutawayIdFor, cutawayInput, cutawayOperationIdentity, policyMemoryPath, seedancePolicyBinding } from '../api/_lib/fal-policy-cutaway.mjs';
import { createFalProductionAdapter, falShotInput } from '../api/_lib/fal-production.mjs';
import { SEEDANCE_RECIPE_VERSION } from '../api/_lib/fal-qualification.mjs';
import { seedanceCanaryProfile } from '../api/_lib/seedance-operator-canary.mjs';
import { testSeedanceQualification } from './fixtures/seedance-qualification.mjs';

const email = 'example@example.invalid', id = '00000000-0000-4000-8000-000000000001';
const { manifest, fixedHash: manifestHash } = seedanceCanaryProfile();
const shot = manifest.shots[0], endpoint = FAL_MODELS.seedanceText;
const originalInput = falShotInput(manifest, shot, 'seedance', {});
const key = digest(`${id}:${manifestHash}:${shot.id}`), identity = digest(`${SEEDANCE_RECIPE_VERSION}:seedance:${key}`);
const args = { email, manifest, manifestHash, productionId: id, shot, idempotencyKey: key, providerJobId: `fal-${identity}` };
const policyBody = { detail: [{ type: 'content_policy_violation', loc: ['body'], input: 'private-echo' }] };
const grant = () => true;

test('paced replacements move a relevant object and keep rejected source text out of the provider request', () => {
  const paced = {productionPlan:{provider:'seedance', pacingVersion:1}};
  const id = cutawayIdFor(paced);
  assert.equal(id, STORY_INSERT_ID);
  const shot = { visualBeat: 'A sealed letter slips off a table. KEEP_THIS_PRIVATE', visual: 'A river in the distance.' };
  const first = cutawayInput(7, id, shot);
  assert.match(first.prompt, /turns the page/);
  assert.doesNotMatch(JSON.stringify(first), /KEEP_THIS_PRIVATE|slips off a table|locked-off wide view/);
  assert.match(cutawayInput(7, id, { visual: 'A cart arrives.' }).prompt, /wooden wheel/);
  assert.match(cutawayInput(7, id, {}).prompt, /abstract transition/);
  assert.notEqual(cutawayOperationIdentity(identity,id), cutawayOperationIdentity(identity));
  assert.equal(cutawayIdFor({productionPlan:{provider:'seedance'}}),CUTAWAY_ID);
  assert.match(cutawayInput(19).prompt, /locked-off wide view/);
});

function fixture(options = {}) {
  const records = new Map(), calls = [], requests = [];
  const read = async path => structuredClone(records.get(path) || null);
  let rev = 0;
  const write = async (path, value, etag) => {
    if (records.get(path)?.etag !== etag) throw new Error('Concurrent write');
    records.set(path, { value: structuredClone(value), etag: String(++rev) });
  };
  const fetchImpl = async (url, { method, body }) => {
    calls.push(method);
    if (method === 'HEAD') return new Response(null, { headers: { 'content-type': 'video/mp4', 'content-length': '4096' } });
    if (method === 'POST') {
      const input = JSON.parse(body);
      requests.push(input);
      if (options.loseReply) throw new Error('Lost submit response');
      const requestId = `accepted-${requests.length}`;
      const base = `https://queue.fal.run/bytedance/seedance-2.5/requests/${requestId}`;
      return Response.json({ request_id: requestId, status_url: `${base}/status`, response_url: base });
    }
    assert.equal(method, 'GET');
    const requestId = url.match(/\/requests\/([^/]+)/)[1];
    if (url.endsWith('/status')) return Response.json({ status: 'COMPLETED', request_id: options.statusId || requestId,
      ...(options.policyStatus ? { error_type: 'content_policy_violation' } : {}) });
    if (requestId === 'original-seedance' || options.rejectAll)
      return Response.json(options.body || policyBody, { status: options.http || 422 });
    return Response.json({ video: { url: 'https://v3.fal.media/finished.mp4' } });
  };
  const client = createFalClient({ key: 'fixture-key', fetchImpl, read, write });
  const adapter = createFalProductionAdapter({ client, read, fetchImpl, key: 'fixture-key', qualification: testSeedanceQualification(),
    pricing: async () => ({ videoMicroUsdPerSecond: options.rate || 1_200_000, referenceMicroUsd: 0, expiresAt: new Date(Date.now()+60000).toISOString() }) });
  async function seedOriginal() {
    const base = 'https://queue.fal.run/bytedance/seedance-2.5/requests/original-seedance';
    await write(falRequestPath(identity), { version: 1, identity, endpoint, inputHash: digest(JSON.stringify(originalInput)),
      state: 'failed', failureCode: 'FAL_RENDER_FAILED', requestId: 'original-seedance', statusUrl: `${base}/status`, responseUrl: base });
    await write(`production/jobs/${digest(email)}/${id}.json`, { id, mode: 'customer', manifest, manifestHash, ownerHash: digest(email),
      shots: [{ id: shot.id, requestKey: key, providerJobId: args.providerJobId, status: 'failed' }] });
  }
  return { records, calls, requests, read, write, client, adapter, seedOriginal };
}

test('a legacy terminal rejection is verified by request-bound GET and remembered without private input', async () => {
  const f = fixture(); await f.seedOriginal();
  const original = await f.client.get(identity), proof = await f.adapter.classifyPolicyShot(args);
  assert.equal(proof.sourceRequestId, original.requestId);
  assert.equal(proof.kind, 'provider-rejection');
  assert.deepEqual(f.calls, ['GET', 'GET']);
  assert.deepEqual(await f.client.get(identity), original);
  assert.deepEqual(await f.adapter.classifyPolicyShot(args), proof);
  assert.deepEqual(f.calls, ['GET', 'GET']);
  const marker = (await f.read(policyMemoryPath(digest(email), proof.fingerprint))).value;
  assert.equal(marker.sourceIdentity, identity);
  assert.doesNotMatch(JSON.stringify(marker), /private-echo|prompt|example@|http/i);
  assert.equal(await f.adapter.classifyPolicyShot({ ...args, email: 'another@example.invalid' }), null);
  for (const options of [{ http: 200 }, { body: { detail: [{ type: 'content_policy_violation', loc: ['query'] }] } },
    { body: { detail: [...policyBody.detail, { type: 'another error' }] } }, { statusId: 'different-request' }]) {
    const bad = fixture(options); await bad.seedOriginal();
    assert.equal(await bad.adapter.classifyPolicyShot(args), null);
    assert.equal(bad.requests.length, 0);
  }
});

test('two requests accepted before a refusal share the first durable proof and require matching terminal results', async () => {
  const f = fixture({ rejectAll: true, policyStatus: true });
  const first = { identity: digest('concurrent-first'), endpoint, input: originalInput, policyAccount: email };
  const second = { ...first, identity: digest('concurrent-second') };
  await Promise.all([f.client.submit(first), f.client.submit(second)]);
  await f.client.poll(first.identity); await f.client.poll(second.identity);
  for (const op of [first, second]) {
    const proof = await f.client.classifyPolicyReceipt({ identity: op.identity, endpoint, input: originalInput, account: email });
    assert.equal(proof.kind, 'provider-rejection');
    assert.equal(proof.operationIdentity, op.identity);
    assert.equal(proof.sourceIdentity, first.identity);
  }
  const conflict = fixture({ policyStatus: true }); await conflict.client.submit(first);
  assert.equal((await conflict.client.poll(first.identity)).state, 'uncertain');
  const binding = seedancePolicyBinding(email, endpoint, first.input);
  assert.equal(await conflict.read(policyMemoryPath(binding.ownerHash, binding.fingerprint)), null);
});

test('only identical same-account content is suppressed at the provider POST boundary', async () => {
  const f = fixture({ rejectAll: true });
  const input = { ...originalInput, seed: 3, image_urls: ['data:image/jpeg;base64,AA=='] };
  const first = { identity: digest('first'), endpoint: FAL_MODELS.seedance, input, policyAccount: email };
  await f.client.submit(first); const rejected = await f.client.poll(first.identity);
  assert.equal(rejected.failureType, 'content_policy_violation');
  const next = { ...first, identity: digest('next'), input: { ...input, seed: 9 } };
  const blocked = await f.client.submit(next);
  assert.equal(blocked.requestId, undefined);
  assert.equal(blocked.blockedBy.sourceRequestId, rejected.requestId);
  assert.equal(f.requests.length, 1);
  const proof = await f.client.classifyPolicyReceipt({ identity: next.identity, endpoint: next.endpoint, account: email, input: next.input });
  assert.equal(proof.kind, 'remembered-rejection'); assert.equal(proof.sourceIdentity, first.identity);
  await f.client.submit({ ...next, identity: digest('different photo'), input: { ...input, image_urls: ['data:image/jpeg;base64,AQ=='] } });
  await f.client.submit({ ...next, identity: digest('different prompt'), input: { ...input, prompt: 'Distinct content' } });
  await f.client.submit({ ...next, identity: digest('different account'), policyAccount: 'other@example.invalid' });
  assert.equal(f.requests.length, 4);
  assert.deepEqual(seedancePolicyBinding(email, first.endpoint, first.input), seedancePolicyBinding(email, next.endpoint, next.input));
});

test('the approved independent cutaway reuses one operation across retries and concurrent workers', async () => {
  const f = fixture(); await f.seedOriginal();
  const plans = [], approve = { alternativeId: CUTAWAY_ID, authorizeReplacement: plan => { plans.push(plan); return true; } };
  await Promise.all(Array.from({ length: 3 }, () => f.adapter.runApprovedCutaway(args, approve)));
  const finished = await f.adapter.runApprovedCutaway(args, approve);
  assert.equal(finished.status, 'completed'); assert.equal(finished.output.contentType, 'video/mp4');
  assert.equal(finished.providerJobId, args.providerJobId);
  assert.equal(finished.recovery.operationIdentity, cutawayOperationIdentity(identity));
  assert.ok(plans.every(p => p.maximumCostCents === Number(originalInput.duration) * 120 && p.maximumCostCents <= 2280));
  assert.deepEqual(f.requests, [cutawayInput(Number(originalInput.duration))]);
  assert.doesNotMatch(JSON.stringify(f.requests), /Alice|Ada|fictional|original-seedance|data:image/i);
});

test('failed consent, price, classification and missing accepted IDs do not start a video', async () => {
  for (const options of [{ approve: false }, { rate: 100_000_000 }, { statusId: 'different-request' }]) {
    const f = fixture(options); await f.seedOriginal();
    await assert.rejects(f.adapter.runApprovedCutaway(args, { alternativeId: CUTAWAY_ID, authorizeReplacement: () => options.approve !== false }));
    assert.equal(f.requests.length, 0);
  }
  const f = fixture();
  assert.deepEqual(await f.adapter.pollAcceptedShot(args), { providerJobId: args.providerJobId, status: 'uncertain' });
  await assert.rejects(f.adapter.pollAcceptedShot({ ...args, providerJobId: 'wrong' }));
  assert.deepEqual(f.calls, []);
});

test('a lost replacement submit reply or a rejected replacement never buys a second attempt', async () => {
  for (const mode of ['loseReply', 'rejectAll']) {
    const f = fixture({ [mode]: true }); await f.seedOriginal();
    const options = { alternativeId: CUTAWAY_ID, authorizeReplacement: grant };
    await f.adapter.runApprovedCutaway(args, options);
    const stopped = await f.adapter.runApprovedCutaway(args, options);
    assert.equal(stopped.status, mode === 'loseReply' ? 'uncertain' : 'failed');
    assert.equal(f.requests.length, 1);
    assert.equal((await f.client.get(identity)).failureCode, 'FAL_RENDER_FAILED');
  }
});

test('authorization revoked after the local claim prevents dispatch, and fresh approval resumes the unsubmitted claim once', async () => {
  const f = fixture(); await f.seedOriginal();
  const op = cutawayOperationIdentity(identity);
  const deny = { alternativeId: CUTAWAY_ID, authorizeReplacement: async () => {
    assert.equal((await f.client.get(op)).state, 'submitting');
    return false;
  } };
  await assert.rejects(f.adapter.runApprovedCutaway(args, deny), { code: 'FAL_AUTHORIZATION_REQUIRED' });
  assert.equal((await f.client.get(op)).state, 'awaiting-authorization');
  assert.equal(f.requests.length, 0);
  const approved = { alternativeId: CUTAWAY_ID, authorizeReplacement: grant };
  assert.equal((await f.adapter.runApprovedCutaway(args, approved)).status, 'queued');
  assert.equal((await f.adapter.runApprovedCutaway(args, approved)).status, 'completed');
  assert.equal(f.requests.length, 1);
});
