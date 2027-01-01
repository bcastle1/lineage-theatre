import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductionWorkerHandler } from '../api/production-worker.mjs';
import { createRemoteProductionAuthorization } from '../api/_lib/remote-production-authorization.mjs';

const secret='a'.repeat(64), at=1792372000000;
import { digest, userPath } from '../api/_lib/auth.mjs';
import { OWNER_EMAIL } from '../api/_lib/access.mjs';
import { productionJobPath } from '../api/_lib/film-production.mjs';
import { productionQueuePath } from '../api/_lib/production-queue.mjs';
import { preRenderPath, PRERENDER_FLOW } from '../api/_lib/film-prerender.mjs';
import sharp from 'sharp';
import { SEEDANCE_RECIPE_VERSION } from '../api/_lib/fal-production.mjs';
const manifest = { productionPlan: { provider: 'seedance', version: 1 } };
const input={email:'family@example.invalid',preparedId:'11111111-1111-4111-8111-111111111111',manifestHash:digest(JSON.stringify(manifest)),orderId:'c'.repeat(64)};
const adapter={model:'seedance',modelVersion:SEEDANCE_RECIPE_VERSION,available:true};
const job = { id: input.preparedId, manifest, manifestHash: input.manifestHash, provider: { id: 'fal', model: 'seedance', recipe: SEEDANCE_RECIPE_VERSION }, ownerHash: digest(input.email) };
const ticket = {state:'pending', email:input.email, id:input.preparedId, orderId:input.orderId, manifestHash:input.manifestHash, lease:{expiresAt:at+10000}};
function fixture(change={}){
  let calls=0;
  const handler=createProductionWorkerHandler({env:{LINEAGE_WORKER_SECRET:secret},adapter,now:()=>at,
    read:async path=>({value:path.startsWith('production/jobs/') ? job : ticket}),
    limiter:async()=>true,paymentService:{authorizeProduction:async value=>{calls++;assert.deepEqual(value,input);return {allowed:true,manifestHash:input.manifestHash};}},...change});
  return {handler,calls:()=>calls};
}
async function invoke(f,change={}){const res={setHeader(){},end(body){this.body=JSON.parse(body);}};
  await f.handler({method:'POST',headers:{authorization:`Bearer ${secret}`},body:{...input,model:adapter.model,recipe:adapter.modelVersion,workerProtocol:2},...change},res);return res;}
test('media worker receives a grant only after the existing live payment authorizer runs',async()=>{
  const f=fixture(),r=await invoke(f);assert.equal(r.statusCode,200);assert.equal(r.body.allowed,true);assert.equal(f.calls(),1);
});
test('wrong secret, provider recipe, absent lease and unexpected fields cannot issue worker grants',async()=>{
  for(const change of [{headers:{}},{headers:{authorization:'Bearer wrong'}},{method:'GET'},
    {body:{...input,model:'kling',recipe:'lineage-realistic-kling-o3-v1'}},
    {body:{...input,model:adapter.model,recipe:adapter.modelVersion}},
    {body:{...input,model:adapter.model,recipe:adapter.modelVersion,workerProtocol:2,paid:true}}]){
    const f=fixture();assert.notEqual((await invoke(f,change)).statusCode,200);assert.equal(f.calls(),0);
  }
  for (const change of [{provider: {...job.provider, model:'kling'}}, {manifest: {productionPlan: {provider:'kling',version:1}}}, {ownerHash:digest('someone else')}]) {
    const f = fixture({read:async path=>({value:path.startsWith('production/jobs/') ? {...job,...change} : ticket})});
    assert.equal((await invoke(f)).statusCode,409); assert.equal(f.calls(),0);
  }
  for(const ticket of [null,{state:'pending',lease:{expiresAt:at-1}},{state:'completed'}]){
    const f=fixture({read:async()=>({value:ticket})});assert.equal((await invoke(f)).statusCode,409);assert.equal(f.calls(),0);
  }
});
test('an older worker cannot claim a routed film after a rollback', async () => {
  const routed = { productionPlan: { ...manifest.productionPlan, engineRoutingVersion: 1, pacingVersion: 1, stagingVersion: 1 } };
  const manifestHash = digest(JSON.stringify(routed));
  const body = { ...input, manifestHash, model: adapter.model, recipe: adapter.modelVersion, workerProtocol: 2,
    partialCorrectionVersion: 1, partialCorrectionRetryVersion: 1, narrationSuccessorVersion: 1, sceneContextSuccessorVersion: 1 };
  let grants = 0;
  const f = fixture({
    read: async path => ({value: path.startsWith('production/jobs/')
      ? { ...job, manifest: routed, manifestHash } : { ...ticket, manifestHash }}),
    paymentService: { authorizeProduction: async () => { grants++; return { allowed: true, manifestHash }; } },
  });
  assert.equal((await invoke(f, {body})).body.code, 'WORKER_ENGINE_ROUTING_REQUIRED');
  assert.equal((await invoke(f, {body:{ ...body, engineRoutingVersion:2 }})).statusCode, 400);
  assert.equal(grants, 0);
  assert.equal((await invoke(f, {body:{ ...body, engineRoutingVersion:1 }})).statusCode, 200);
  assert.equal((await invoke(f, {body:{ ...body, engineRoutingVersion:1, sceneSeparationVersion:1 }})).statusCode, 200);
  assert.equal(grants, 2);
});
test('separated films require a qualified worker even after a rollback to the previous dual-engine release', async () => {
  const plan = { ...manifest.productionPlan, engineRoutingVersion: 1, pacingVersion: 1, stagingVersion: 1,
    cutGroundingVersion: 2, sceneSeparationVersion: 1 };
  const separated = { productionPlan: plan };
  const manifestHash = digest(JSON.stringify(separated));
  const body = { ...input, manifestHash, model: adapter.model, recipe: adapter.modelVersion, workerProtocol: 2,
    partialCorrectionVersion: 1, partialCorrectionRetryVersion: 1, narrationSuccessorVersion: 1,
    sceneContextSuccessorVersion: 1, engineRoutingVersion: 1 };
  let grants = 0;
  const f = fixture({
    read: async path => ({ value: path.startsWith('production/jobs/')
      ? { ...job, manifest: separated, manifestHash } : { ...ticket, manifestHash } }),
    paymentService: { authorizeProduction: async () => { grants++; return { allowed: true, manifestHash }; } },
  });
  assert.equal((await invoke(f, { body })).body.code, 'WORKER_ENGINE_ROUTING_REQUIRED');
  for (const version of [0, 2, '1'])
    assert.equal((await invoke(f, { body: { ...body, sceneSeparationVersion: version } })).statusCode, 400);
  const eligible = { ...body, sceneSeparationVersion: 1 };
  const incompatible = { ...eligible };
  delete incompatible.engineRoutingVersion;
  assert.equal((await invoke(f, { body: incompatible })).statusCode, 400);
  assert.equal(grants, 0);
  assert.equal((await invoke(f, { body: eligible })).statusCode, 200);
  assert.equal((await invoke(f, { body: { ...eligible, shotContinuityVersion: 1 } })).statusCode, 200);
  assert.equal(grants, 2);
});

test('an earlier separation worker cannot authorize a new shot continuity film', async () => {
  const film = { productionPlan: { ...manifest.productionPlan, pacingVersion: 1, stagingVersion: 1,
    cutGroundingVersion: 2, engineRoutingVersion: 1, sceneSeparationVersion: 1, shotContinuityVersion: 1 } };
  const manifestHash = digest(JSON.stringify(film));
  const body = { ...input, manifestHash, model: adapter.model, recipe: adapter.modelVersion, workerProtocol: 2,
    partialCorrectionVersion: 1, partialCorrectionRetryVersion: 1, narrationSuccessorVersion: 1,
    sceneContextSuccessorVersion: 1, engineRoutingVersion: 1, sceneSeparationVersion: 1 };
  let grants = 0;
  const f = fixture({
    read: async path => ({ value: path.startsWith('production/jobs/')
      ? { ...job, manifest: film, manifestHash } : { ...ticket, manifestHash } }),
    paymentService: { authorizeProduction: async () => { grants++; return { allowed: true, manifestHash }; } },
  });
  assert.equal((await invoke(f, { body })).body.code, 'WORKER_ENGINE_ROUTING_REQUIRED');
  for (const shotContinuityVersion of [0, 2, '1'])
    assert.equal((await invoke(f, { body: { ...body, shotContinuityVersion } })).statusCode, 400);
  const eligible = { ...body, shotContinuityVersion: 1 };
  const incompatible = { ...eligible };
  delete incompatible.sceneSeparationVersion;
  assert.equal((await invoke(f, { body: incompatible })).statusCode, 400);
  assert.equal(grants, 0);
  assert.equal((await invoke(f, { body: eligible })).statusCode, 200);
  assert.equal(grants, 1);
});

for (const performance of [false,true]) test('an earlier worker cannot authorize a film with '+(performance?'performance continuity':'reference frames'), async () => {
  const film = { productionPlan: { ...manifest.productionPlan, pacingVersion: 1, stagingVersion: 1,
    ...(performance ? {performanceContinuityVersion:1} : {}),
    cutGroundingVersion: 2, engineRoutingVersion: 1, sceneSeparationVersion: 1, shotContinuityVersion: 1, visualReferenceVersion:1 } };
  const manifestHash = digest(JSON.stringify(film));
  const body = { ...input, manifestHash, model: adapter.model, recipe: adapter.modelVersion, workerProtocol: 2,
    partialCorrectionVersion: 1, partialCorrectionRetryVersion: 1, narrationSuccessorVersion: 1,
    sceneContextSuccessorVersion: 1, engineRoutingVersion: 1, sceneSeparationVersion: 1, shotContinuityVersion:1 };
  let grants = 0;
  const f = fixture({
    read: async path => ({ value: path.startsWith('production/jobs/')
      ? { ...job, manifest: film, manifestHash } : { ...ticket, manifestHash } }),
    paymentService: { authorizeProduction: async () => { grants++; return { allowed: true, manifestHash }; } },
  });
  assert.equal((await invoke(f, { body })).body.code, 'WORKER_ENGINE_ROUTING_REQUIRED');
  for (const visualReferenceVersion of [0, 2, '1'])
    assert.equal((await invoke(f, { body: { ...body, visualReferenceVersion } })).statusCode, 400);
  const eligible = { ...body, visualReferenceVersion: 1 };
  if (performance) {
    assert.equal((await invoke(f, {body:eligible})).body.code,'WORKER_ENGINE_ROUTING_REQUIRED');
    for (const performanceContinuityVersion of [0,2,'1',true])
      assert.equal((await invoke(f,{body:{...eligible,performanceContinuityVersion}})).statusCode,400);
    eligible.performanceContinuityVersion=1;
  }
  const incompatible = { ...eligible };
  delete incompatible.shotContinuityVersion;
  assert.equal((await invoke(f, { body: incompatible })).statusCode, 400);
  assert.equal(grants, 0);
  assert.equal((await invoke(f, { body: eligible })).statusCode, 200);
  assert.equal(grants, 1);
});

test('remote authorization uses a fixed origin, no redirects and bounded response bytes',async()=>{
  const service=createRemoteProductionAuthorization({adapter,env:{LINEAGE_WORKER_SECRET:secret},fetchImpl:async(url,options)=>{
    assert.equal(url,'https://lineagetheater.com/api/production-worker');assert.equal(options.redirect,'error');
    assert.deepEqual(JSON.parse(options.body),{...input,model:adapter.model,recipe:adapter.modelVersion,workerProtocol:2,partialCorrectionVersion:1,partialCorrectionRetryVersion:1,narrationSuccessorVersion:1,sceneContextSuccessorVersion:1});return new Response('{"allowed":true}');
  }});assert.equal((await service.authorizeProduction(input)).allowed,true);
  for(const response of [new Response('',{status:302}),new Response(' '.repeat(4097))])
    await assert.rejects(createRemoteProductionAuthorization({adapter,env:{LINEAGE_WORKER_SECRET:secret},fetchImpl:async()=>response}).authorizeProduction(input));
});

test('only the authenticated worker can authorize the exact independent cutaway through the web funding service', async () => {
  const plan = { email: input.email, id: input.preparedId, productionId: input.preparedId, manifestHash: input.manifestHash,
    shotId: 'shot-002', alternativeId: 'unpopulated-landscape-v1', originalIdentity: digest('original'), sourceIdentity: digest('source'),
    sourceRequestId: 'offline-original', fingerprint: digest('policy'), operationIdentity: digest('replacement'), inputHash: digest('input'),
    maximumCostCents: 2280, leaseToken: 'fixture-queue-lease' };
  let calls = 0;
  const f = fixture({ cutawayAuthorizer: async proposed => { calls++; assert.deepEqual(proposed, plan); return true; } });
  const payload = { action: 'authorize-prerender-cutaway', workerProtocol: 2, plan };
  for (const change of [{ headers: {}, body: payload }, { body: { ...payload, extra: true } }, { body: { ...payload, plan: { ...plan, unexpected: true } } }]) {
    assert.notEqual((await invoke(f, change)).statusCode, 200);
  }
  assert.equal(calls, 0);
  const remote = createRemoteProductionAuthorization({ adapter, env: { LINEAGE_WORKER_SECRET: secret }, fetchImpl: async (url, options) => {
    assert.equal(url, 'https://lineagetheater.com/api/production-worker'); assert.equal(options.redirect, 'error');
    const response = await invoke(f, { body: JSON.parse(options.body) });
    return Response.json(response.body, { status: response.statusCode });
  } });
  assert.equal(await remote.authorizeCutaway(plan), true); assert.equal(calls, 1); assert.equal(f.calls(), 0);
  const mismatched = createRemoteProductionAuthorization({ adapter, env: { LINEAGE_WORKER_SECRET: secret },
    fetchImpl: async () => Response.json({ allowed: true, requestHash: digest('different grant') }) });
  assert.equal(await mismatched.authorizeCutaway(plan), false);
});

test('an older worker cannot receive spending authorization for a partial correction', async () => {
  const corrected = { ...job, partialCorrection: { version: 1, correctionId: input.orderId, planHash: 'e'.repeat(64) } };
  const make = () => fixture({ read: async path => ({ value: path.startsWith('production/jobs/') ? corrected : ticket }) });
  const oldWorker = make(), denied = await invoke(oldWorker);
  assert.equal(denied.statusCode, 409);
  assert.equal(denied.body.code, 'WORKER_PARTIAL_CORRECTION_REQUIRED');
  assert.equal(oldWorker.calls(), 0);

  for (const version of [0, 2, '1', null]) {
    const unsupported = make();
    const result = await invoke(unsupported, { body: { ...input, model: adapter.model,
      recipe: adapter.modelVersion, workerProtocol: 2, partialCorrectionVersion: version } });
    assert.equal(result.statusCode, 400);
    assert.equal(unsupported.calls(), 0);
  }

  const currentWorker = make();
  const result = await invoke(currentWorker, { body: { ...input, model: adapter.model,
    recipe: adapter.modelVersion, workerProtocol: 2, partialCorrectionVersion: 1 } });
  assert.equal(result.statusCode, 200);
  assert.equal(currentWorker.calls(), 1);
});
test('reviewed delivery uses the worker credential, exact artifact binding and separate service even while generation is unqualified',async()=>{
  let delivered=0;const f=fixture({adapter:{...adapter,available:false},delivery:{deliver:async value=>{delivered++;assert.deepEqual(value,{orderId:input.orderId,artifactSha256:'d'.repeat(64)});return {status:'completed'};}}});
  const body={action:'deliver-reviewed-film',orderId:input.orderId,artifactSha256:'d'.repeat(64)};
  assert.equal((await invoke(f,{body,headers:{}})).statusCode,401);assert.equal(delivered,0);
  assert.equal((await invoke(f,{body:{...body,paid:true}})).statusCode,400);assert.equal(delivered,0);
  assert.equal((await invoke(f,{body})).body.status,'completed');assert.equal(delivered,1);assert.equal(f.calls(),0);
});

test('a partial-retry target requires the new worker capability before any paid authorization', async () => {
  const corrected = { ...job, partialCorrection: { version: 1 }, partialCorrectionRetry: { version: 1 } };
  const make = () => fixture({ read: async path => ({ value: path.startsWith('production/jobs/') ? corrected : ticket }) });
  const body = { ...input, model: adapter.model, recipe: adapter.modelVersion, workerProtocol: 2, partialCorrectionVersion: 1 };
  const old = make(), denied = await invoke(old, { body });
  assert.equal(denied.statusCode, 409); assert.equal(denied.body.code, 'WORKER_PARTIAL_RETRY_REQUIRED'); assert.equal(old.calls(), 0);
  for (const partialCorrectionRetryVersion of [0, 2, '1', null]) {
    const unsupported = make(); assert.equal((await invoke(unsupported, { body: { ...body, partialCorrectionRetryVersion } })).statusCode, 400);
    assert.equal(unsupported.calls(), 0);
  }
  const current = make(); assert.equal((await invoke(current, { body: { ...body, partialCorrectionRetryVersion: 1 } })).statusCode, 200);
  assert.equal(current.calls(), 1);
});

test('the prior worker cannot authorize a narration successor, while the new capability retains normal authorization', async () => {
  const corrected = { ...job, partialCorrection: { version: 1 }, narrationSuccessor: { version: 1 } };
  const make = () => fixture({ read: async path => ({ value: path.startsWith('production/jobs/') ? corrected : ticket }) });
  const body = { ...input, model: adapter.model, recipe: adapter.modelVersion, workerProtocol: 2,
    partialCorrectionVersion: 1, partialCorrectionRetryVersion: 1 };
  const old = make(), denied = await invoke(old, { body });
  assert.equal(denied.statusCode, 409); assert.equal(denied.body.code, 'WORKER_NARRATION_SUCCESSOR_REQUIRED'); assert.equal(old.calls(), 0);
  for (const narrationSuccessorVersion of [0, 2, '1', null]) {
    const unsupported = make(); assert.equal((await invoke(unsupported, { body: { ...body, narrationSuccessorVersion } })).statusCode, 400);
    assert.equal(unsupported.calls(), 0);
  }
  const current = make(); assert.equal((await invoke(current, { body: { ...body, narrationSuccessorVersion: 1 } })).statusCode, 200);
  assert.equal(current.calls(), 1);
});

test('a scene-context successor denies earlier workers before payment authorization', async () => {
  const corrected = { ...job, partialCorrection: { version: 1 }, contextSuccessor: { version: 1 } };
  const make = () => fixture({ read: async path => ({ value: path.startsWith('production/jobs/') ? corrected : ticket }) });
  const body = { ...input, model: adapter.model, recipe: adapter.modelVersion, workerProtocol: 2,
    partialCorrectionVersion: 1, partialCorrectionRetryVersion: 1, narrationSuccessorVersion: 1 };
  const old = make(), denied = await invoke(old, { body });
  assert.equal(denied.statusCode, 409); assert.equal(denied.body.code, 'WORKER_CONTEXT_SUCCESSOR_REQUIRED'); assert.equal(old.calls(), 0);
  for (const sceneContextSuccessorVersion of [0, 2, '1', null]) {
    const unsupported = make(); assert.equal((await invoke(unsupported, { body: { ...body, sceneContextSuccessorVersion } })).statusCode, 400);
    assert.equal(unsupported.calls(), 0);
  }
  const current = make(); assert.equal((await invoke(current, { body: { ...body, sceneContextSuccessorVersion: 1 } })).statusCode, 200);
  assert.equal(current.calls(), 1);
});

test('reviewed replacement forwards the exact previous digest and rejects invalid replacement fields',async()=>{
  const body={action:'deliver-reviewed-film',orderId:input.orderId,artifactSha256:'d'.repeat(64),previousArtifactSha256:'e'.repeat(64)};
  let calls=0;const f=fixture({delivery:{deliver:async value=>{calls++;const {action,...expected}=body;assert.deepEqual(value,expected);return {status:'completed'};}}});
  assert.equal((await invoke(f,{body:{...body,previousArtifactSha256:null}})).statusCode,400);assert.equal(calls,0);
  assert.equal((await invoke(f,{body})).statusCode,200);assert.equal(calls,1);
});

test('reviewed delivery accepts an explicit supported candidate model but rejects unknown models',async()=>{
  const body={action:'deliver-reviewed-film',orderId:input.orderId,artifactSha256:'d'.repeat(64),model:'wan'};
  let calls=0;const f=fixture({delivery:{deliver:async value=>{calls++;assert.equal(value.model,'wan');return {status:'completed'};}}});
  assert.equal((await invoke(f,{body:{...body,model:'unknown'}})).statusCode,400);assert.equal(calls,0);
  assert.equal((await invoke(f,{body})).statusCode,200);assert.equal(calls,1);
});

test('retired Kling recovery cannot issue worker spending grants', async () => {
  const f = fixture();
  const result = await invoke(f, {body: {action: 'authorize-failed-shot-recovery', ...input, model: 'kling', recipe: 'lineage-realistic-kling-o3-v1'}});
  assert.equal(result.statusCode, 410);
  assert.equal(f.calls(), 0);
});

async function guideFixture({ preRender = false, changePlan = () => {}, limiter = async () => true } = {}) {
  const { email, preparedId: id } = input, sourceShotId = 'shot-001', shotId = 'shot-002';
  const film = { visualContinuity: { version: 1 }, productionPlan: { ...manifest.productionPlan,
    engineRoutingVersion: 1, pacingVersion: 1, stagingVersion: 1, cutGroundingVersion: 2, sceneSeparationVersion: 1,
    shotContinuityVersion: 1, visualReferenceVersion: 1 }, shots: [{ id: sourceShotId },
    { id: shotId, dialogue: 'Wait for me.', narration: '',
      staging: { references: { sources: [{ shotId: sourceShotId, castIds: ['ada'], setting: true }] } } }] };
  changePlan(film);
  const manifestHash = digest(JSON.stringify(film)), orderId = digest(email + ':production:' + manifestHash);
  const image = 'data:image/jpeg;base64,' + (await sharp({ create: { width: 64, height: 64, channels: 3,
    background: '#446688' } }).jpeg().toBuffer()).toString('base64');
  const body = { action: 'review-visual-guide', workerProtocol: 2, email, preparedId: id, manifestHash, shotId, sourceShotId, image };
  const current = { ...job, mode: 'customer', status: 'processing', filmId: 'fictional', manifest: film, manifestHash,
    lease: { token: 'job-claim', expiresAt: at + 90000 }, shots: [
      { id: sourceShotId, status: 'completed', output: { contentType: 'video/mp4' } }, { id: shotId, status: 'submitting' }],
    authorization: { environment: 'production', manifestHash, budgetCents: 300, quoteReference: 'test-quote' } };
  const queue = { ...ticket, manifestHash, orderId, lease: { token: 'queue-claim', expiresAt: at + 120000 } };
  const user = { email, status: 'active', approvedAt: new Date(at - 1000).toISOString(), approvedBy: OWNER_EMAIL };
  const order = { id: orderId, customerEmail: email, preparedId: id, filmId: current.filmId, manifestHash, status: 'captured',
    capturedAt: user.approvedAt, currency: 'USD', amountCents: 300, refundedCents: 0, provider: 'quickbooks',
    merchantBinding: { environment: 'production', grantId: 'c'.repeat(64) }, providerChargeId: 'synthetic-charge' };
  const records = new Map([[productionJobPath(email, id), current], [productionQueuePath(email, id), queue], [userPath(email), user]]);
  if (preRender) {
    const grantId = digest('prerender:' + email + ':' + manifestHash);
    Object.assign(queue, { authorizationKind: PRERENDER_FLOW, preRenderGrantId: grantId });
    records.set(preRenderPath(email, id), { version: 1, kind: PRERENDER_FLOW, id: grantId, ownerHash: current.ownerHash,
      preparedId: id, manifestHash, filmId: current.filmId, model: 'seedance', recipe: SEEDANCE_RECIPE_VERSION,
      orderId, fundingId: digest('prerender-funding:' + grantId), quoteId: digest('locked-price'), maximumCostCents: 300,
      providerCostCents: 200, amountCents: 300, markupCents: 100, pricingRevision: 1, quoteReference: 'test-quote', createdAt: user.approvedAt });
  } else records.set('payments/orders/' + orderId + '.json', order);
  const granted = { ...current.authorization, allowed: true, expiresAt: new Date(at + 60000).toISOString() };
  let authorize, calls = 0;
  const f = fixture({ limiter, read: async path => ({ value: structuredClone(records.get(path)) }),
    paymentService: { authorizeProduction: async () => { assert.equal(preRender, false); return granted; } },
    preRenderService: { authorize: async (request, options) => {
      assert.equal(preRender, true); assert.deepEqual(options, { spending: false }); return granted;
    } },
    visualGuideReviewFactory: options => async payload => {
      calls++; authorize = options.authorize;
      assert.deepEqual(payload, { email, id, job: current, manifestHash, shotId, sourceShotId, image });
      return { sourceShotId, imageHash: digest(image) };
    } });
  return { ...f, body, current, queue, user, order, calls: () => calls, recheck: () => authorize() };
}

test('guide review pins the active render and queue leases for paid and pre-rendered films', async () => {
  for (const preRender of [false, true]) for (const lease of ['current', 'queue']) {
    const f = await guideFixture({ preRender });
    const result = await invoke(f, { body: f.body });
    assert.equal(result.statusCode, 200);
    assert.equal(result.body.imageHash, digest(f.body.image));
    assert.equal(await f.recheck(), true);
    f[lease].lease.token = 'replacement';
    assert.equal(await f.recheck(), false);
  }
});

test('a wordless action with a different cast can use a setting guide without requesting an actor reference', async () => {
  const f = await guideFixture({ changePlan: film => {
    const shot = film.shots[1];
    shot.dialogue = '';
    shot.staging.references.sources[0].castIds = [];
  } });
  assert.equal((await invoke(f, { body: f.body })).statusCode, 200);
  assert.equal(f.calls(), 1);
});

test('guide review accepts only protocol 2, exact fields and a bounded JPEG from the authenticated worker', async () => {
  const f = await guideFixture();
  assert.equal((await invoke(f, { body: f.body, headers: {} })).statusCode, 401);
  for (const change of [{ workerProtocol: 1 }, { extra: true }, { continuityFrames: [{}] }, { image: 'https://example.invalid/a.jpg' },
    { image: 'data:image/jpeg;base64,YQ==' }, { image: 'a'.repeat(1500000) }, { sourceShotId: ['shot-001'] }])
    assert.equal((await invoke(f, { body: { ...f.body, ...change } })).statusCode, 400);
  assert.equal(f.calls(), 0);
  const limited = await guideFixture({ limiter: async () => false });
  assert.equal((await invoke(limited, { body: limited.body })).statusCode, 429);
  assert.equal(limited.calls(), 0);
});

test('guide review refuses stale, unrelated, unapproved and substituted sources before inference', async () => {
  for (const mutate of [f => f.current.mode = 'operator-test', f => f.current.lease.expiresAt = at, f => f.queue.lease.expiresAt = at,
    f => f.user.status = 'suspended', f => f.order.refundedCents = 300, f => f.body.sourceShotId = f.body.shotId,
    f => f.current.shots[0].status = 'processing', f => f.current.shots[1].status = 'completed',
    f => f.current.prerenderCutaway = { shotId: f.body.sourceShotId }, f => f.current.studioInsert = { shotId: f.body.sourceShotId }]) {
    const f = await guideFixture();
    mutate(f);
    assert.equal((await invoke(f, { body: f.body })).statusCode, 409);
    assert.equal(f.calls(), 0);
  }
  for (const changePlan of [m => delete m.productionPlan.visualReferenceVersion,
    m => m.shots[1].staging.references.sources = [], m => m.shots.reverse(), m => m.shots[1].dialogue = '']) {
    const f = await guideFixture({ changePlan });
    assert.equal((await invoke(f, { body: f.body })).statusCode, 409);
    assert.equal(f.calls(), 0);
  }
});
