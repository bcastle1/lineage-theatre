import test from 'node:test';
import assert from 'node:assert/strict';
import { digest, userPath } from '../api/_lib/auth.mjs';
import { FAL_FUNDING_PATH, createFalFunding } from '../api/_lib/fal-funding.mjs';
import { falRequestPath, FAL_MODELS } from '../api/_lib/fal-client.mjs';
import { cutawayInput, cutawayOperationIdentity, cutawayIdFor, policyMemoryPath, seedancePolicyBinding } from '../api/_lib/fal-policy-cutaway.mjs';
import { buildFilmManifest, fictionalOperatorProject } from '../api/_lib/film-production.mjs';
import { SEEDANCE_RECIPE_VERSION, falPlan, falShotInput } from '../api/_lib/fal-production.mjs';
import { planSeedanceShots } from '../api/_lib/kling-film-plan.mjs';
import { PRERENDER_FLOW, preRenderPath } from '../api/_lib/film-prerender.mjs';
import { authorizePrerenderCutaway, validatePrerenderCutaway } from '../api/_lib/prerender-cutaway.mjs';

const hash = value => digest(JSON.stringify(value));
async function fixture() {
  const records = new Map(); let seq = 0, balance = 150;
  const read = async path => structuredClone(records.get(path) || null);
  const seed = (path, value) => records.set(path, { value: structuredClone(value), etag: String(++seq) });
  const write = async (path, value, etag) => {
    if (records.get(path)?.etag !== etag) throw Error('conditional conflict');
    seed(path, value);
    return read(path);
  };
  const now = () => Date.parse('2026-12-01T00:00:00Z'), email = 'sisters@example.invalid', owner = digest(email);
  const id = '11111111-1111-4111-8111-111111111111', leaseToken = 'leased-queue';
  const manifest = planSeedanceShots(buildFilmManifest(fictionalOperatorProject()).manifest), manifestHash = hash(manifest);
  const plan = falPlan(manifest, 'seedance'), source = plan.shots[0], shotId = source.id, recipe = SEEDANCE_RECIPE_VERSION;
  const jobPath = `production/jobs/${owner}/${id}.json`, ticketPath = `production/queue/${owner}/${id}.json`;
  const originalGrantId = digest(`prerender:${email}:${manifestHash}`), cost = plan.generatedSeconds * 120;
  const grant = { version: 1, kind: PRERENDER_FLOW, id: originalGrantId, model: 'seedance', recipe,
    preparedId: id, ownerHash: owner, manifestHash, filmId: manifest.filmId, orderId: digest(`${email}:production:${manifestHash}`),
    fundingId: digest(`prerender-funding:${originalGrantId}`), quoteId: digest(`prerender-price:${originalGrantId}`),
    maximumCostCents: cost, providerCostCents: cost, amountCents: cost * 1.5, markupCents: cost / 2, pricingRevision: 1,
    quoteReference: 'verified quote', createdAt: new Date(now()).toISOString() };
  const requestKey = digest(`${id}:${manifestHash}:${shotId}`), originalIdentity = digest(`${recipe}:seedance:${requestKey}`);
  const alternativeId = cutawayIdFor(manifest), operationIdentity = cutawayOperationIdentity(originalIdentity, alternativeId), sourceRequestId = 'source-request-0001';
  const sourceBody = falShotInput(manifest, source, 'seedance', {}), sourceHash = hash(sourceBody), endpoint = source.endpoint;
  const policy = seedancePolicyBinding(email, endpoint, sourceBody), fingerprint = policy.fingerprint;
  const marker = { alternativeId, originalIdentity, sourceIdentity: originalIdentity, sourceRequestId, fingerprint };
  const shot = { id: shotId, status: 'failed', requestKey, providerJobId: `fal-${originalIdentity}` };
  const job = { id, filmId: grant.filmId, manifest, manifestHash, ownerHash: owner, mode: 'customer', status: 'failed',
    provider: { id: 'fal', model: 'seedance', recipe },
    authorization: { environment: 'production', manifestHash, budgetCents: cost, quoteReference: grant.quoteReference },
    shots: [shot, ...plan.shots.slice(1).map(s => ({ id: s.id, status: 'prepared' }))],
    prerenderCutaway: { version: 1, shotId, ...marker, originalShot: structuredClone(shot), state: 'planned' } };
  const input = { id, productionId: id, email, manifestHash, shotId, ...marker, operationIdentity,
    inputHash: hash(cutawayInput(source.seconds, alternativeId, manifest.shots[0])), maximumCostCents: source.seconds * 120, leaseToken };
  seed(userPath(email), { email, role: 'customer', status: 'active', approvedBy: 'admin@example.invalid', approvedAt: grant.createdAt });
  seed(jobPath, job); seed(preRenderPath(email, id), grant);
  seed(`production/prerenders/${owner}/active.json`, { ownerHash: owner, preparedId: id, manifestHash });
  seed(ticketPath, { version: 1, id, email, manifestHash, state: 'pending', authorizationKind: PRERENDER_FLOW,
    preRenderGrantId: grant.id, orderId: grant.orderId, lease: { token: leaseToken, expiresAt: now() + 30000 } });
  seed(falRequestPath(originalIdentity), { identity: originalIdentity, state: 'failed', failureCode: 'FAL_RENDER_FAILED',
    requestId: sourceRequestId, inputHash: sourceHash, endpoint });
  const policyPath = policyMemoryPath(owner, fingerprint);
  seed(policyPath, { version: 1, ...policy, endpoint, sourceIdentity: originalIdentity, sourceInputHash: sourceHash, sourceRequestId });
  const env = { QUICKBOOKS_ENVIRONMENT: 'production', LINEAGE_PAYMENT_ACCESS: 'approved', FAL_BILLING_ACCOUNT: 'studio', FAL_BILLING_KEY: 'test' };
  const funding = createFalFunding({ read, write, now, env, listBlobs: async () => ({ blobs: [], hasMore: false }),
    fetchImpl: async () => Response.json({ username: 'studio', credits: { currency: 'USD', current_balance: balance } }) });
  const original = { orderId: grant.fundingId, customerEmail: email, preparedId: id, manifestHash, quoteId: grant.quoteId, maximumCostCents: cost };
  await funding.reserve(original);
  const deps = { read, write, env, now, funding }, authorize = () => authorizePrerenderCutaway(input, deps);
  return { records, seed, read, deps, authorize, input, grant, job, jobPath, ticketPath, policyPath, source, original,
    funding, setBalance: v => { balance = v; } };
}

test('one supplemental reservation on concurrent or resumed claims, original price remains fixed', async () => {
  const h = await fixture();
  assert.deepEqual(await Promise.all([h.authorize(), h.authorize()]), [true, true]);
  const holds = (await h.read(FAL_FUNDING_PATH)).value.entries;
  assert.deepEqual(holds.map(x => x.maximumCostCents).sort((a,b) => a-b), [h.input.maximumCostCents,h.grant.maximumCostCents]);
  h.setBalance(0);
  assert.equal(await h.authorize(), true);
  assert.deepEqual((await h.read(preRenderPath(h.input.email,h.input.id))).value, h.grant);
  assert.equal([...h.records.keys()].filter(k=>k.startsWith('payments/orders/')).length, 0);
});

test('rejects unaccepted or mismatched siblings, lets an independently accepted sibling continue', async () => {
  const h = await fixture(), sibling = h.job.shots[1];
  const key = digest(`${h.job.id}:${h.job.manifestHash}:${sibling.id}`), identity = digest(`${h.job.provider.recipe}:seedance:${key}`);
  Object.assign(sibling, { status: 'processing', requestKey:key, providerJobId:`fal-${identity}` });
  h.seed(h.jobPath, h.job);
  await assert.rejects(h.authorize());
  h.seed(falRequestPath(identity), {identity, state:'processing', requestId:'accepted-peer'});
  assert.equal(await h.authorize(), true);
});

test('rejects mismatched policy, price, input, operation, order, owner, lease or excessive budget', async () => {
  for (const change of ['policy','price','input','operation','order','owner','lease','jobLease','budget','differentShot']) {
    const h = await fixture();
    if (change === 'policy') h.records.delete(h.policyPath);
    if (change === 'price') { h.grant.amountCents++; h.seed(preRenderPath(h.input.email,h.input.id),h.grant); }
    if (change === 'input') h.input.inputHash = digest('other visual');
    if (change === 'operation') h.input.operationIdentity = digest('second attempt');
    if (change === 'order') h.seed(`payments/orders/${h.grant.orderId}.json`, {status:'awaiting-payment'});
    if (change === 'owner') h.deps.env.LINEAGE_PAYMENT_ACCESS = 'owner';
    if (change === 'lease') h.input.leaseToken = 'superseded';
    if (change === 'jobLease') {h.job.lease = {token:'different-job',expiresAt:h.deps.now()+30000};h.seed(h.jobPath,h.job);}
    if (change === 'budget') h.input.maximumCostCents = 2281;
    if (change === 'differentShot') h.input.shotId = h.job.shots[1].id;
    await assert.rejects(h.authorize(), undefined, change);
    assert.equal((await h.read(FAL_FUNDING_PATH)).value.entries.length, 1, change);
  }
});

test('insufficient studio credit cannot admit the supplemental hold', async () => {
  const h = await fixture(); h.setBalance(h.grant.maximumCostCents / 100);
  await assert.rejects(h.authorize(), { code:'FAL_FUNDING_UNAVAILABLE' });
  assert.equal((await h.read(FAL_FUNDING_PATH)).value.entries.length,1);
});

test('completed clip provenance survives hold retirement and rejects substituted output', async () => {
  const h = await fixture(); await h.authorize();
  const { job, input, source } = h, marker = job.prerenderCutaway, completed = job.shots[0];
  const recovery = Object.fromEntries(['alternativeId','originalIdentity','sourceIdentity','sourceRequestId','fingerprint','operationIdentity','inputHash']
    .map(key => [key,input[key]]));
  Object.assign(marker, recovery, {state:'completed'});
  const url='https://v3b.fal.media/files/example.mp4';
  Object.assign(completed,{status:'completed',output:{url,contentType:'video/mp4',sizeBytes:1024,durationSeconds:source.seconds},
    recovery:{...recovery,originalShot:marker.originalShot}});
  h.seed(falRequestPath(input.operationIdentity),{identity:input.operationIdentity,state:'completed',endpoint:FAL_MODELS.seedanceText,
    inputHash:input.inputHash,requestId:'separate-output',result:{video:{url,file_size:1024}}});
  const sha256=digest('whole film');
  job.status='completed';job.media={sha256,contentType:'video/mp4',pathname:`production/media/${job.ownerHash}/${job.id}/${sha256}.mp4`};
  h.seed(h.jobPath,job);
  await h.funding.reserve({...h.original,orderId:digest('next order'),preparedId:'22222222-2222-4222-8222-222222222222',manifestHash:digest('next')});
  assert.equal((await h.read(FAL_FUNDING_PATH)).value.entries.length,1);
  const verify=()=>validatePrerenderCutaway({email:input.email,id:job.id,job,shotId:source.id},{read:h.read});
  assert.equal((await verify()).operationIdentity,input.operationIdentity);
  completed.output.url='https://v3b.fal.media/files/other.mp4'; await assert.rejects(verify());
});
