import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { createProductionWorkerHandler } from '../api/production-worker.mjs';
import { digest, userPath } from '../api/_lib/auth.mjs';
import { OWNER_EMAIL } from '../api/_lib/access.mjs';
import { buildFilmManifest, fictionalOperatorProject, productionJobPath } from '../api/_lib/film-production.mjs';
import { planKlingShots, planSeedanceShots } from '../api/_lib/kling-film-plan.mjs';
import { FAL_RECIPE_VERSION, SEEDANCE_RECIPE_VERSION, startFrameIdentity } from '../api/_lib/fal-production.mjs';
import { falRequestPath, FAL_MODELS } from '../api/_lib/fal-client.mjs';
import { productionQueuePath } from '../api/_lib/production-queue.mjs';
import { VISUAL_REVIEW_MODEL, createFilmVisualReviewService, visualSampleTimes, visualReviewSampleTimes, visualReviewBinding, visualReceiptPath } from '../api/_lib/film-visual-review.mjs';
import { createStartFrameReviewService } from '../api/_lib/film-start-frame-review.mjs';
import { seedanceCanaryIdentity, seedanceCanaryProfile } from '../api/_lib/seedance-operator-canary.mjs';
import { createFilmPreRenderService, preRenderPath, PRERENDER_FLOW } from '../api/_lib/film-prerender.mjs';
import { planStudioReviewEdit } from '../api/_lib/studio-review-edit.mjs';
import { bindStudioEditArtifact } from '../api/_lib/studio-review-edit-artifact.mjs';
import { verifyFilmVisualReceipts } from '../api/_lib/film-visual-review.mjs';
import {splitCutFixture} from './fixtures/wordless-continuity.mjs';
import {dialogueSampleTimes} from '../api/_lib/film-performance-review.mjs';
import {continuitySelectionPath} from '../api/_lib/film-continuity-selection.mjs';

// Exercise the real route, reference lookup, JPEG validation, receipt writing,
// and authorization callbacks. Only private storage/payment/model IO is fake.
const secret = 'a'.repeat(64), now = 1_800_000_000_000, defaultId = '11111111-1111-4111-8111-111111111111';
const clone = structuredClone;
const decision = { appearance: 'consistent', wardrobe: 'consistent', sceneAction: 'consistent', imageIntegrity: 'consistent', findings: [] };
async function fixture({ operator = false, changeManifest, bindingVersion = 2, startFrame = false, seedance = false, preRender = false,
  stagedProject, modelDecision } = {}) {
  const email = operator ? OWNER_EMAIL : 'visual-customer@example.invalid';
  const id = operator && seedance ? seedanceCanaryIdentity(email).id : defaultId;
  const seedanceQuote = digest(`${SEEDANCE_RECIPE_VERSION}:seedance:${seedanceCanaryProfile().fixedHash}:1200000:0`);
  const base = buildFilmManifest(stagedProject ?? fictionalOperatorProject()).manifest;
  const manifest = seedance ? planSeedanceShots(base, stagedProject ? {} : {pacingVersion:0}) : planKlingShots(base, {
    characterBinding: bindingVersion !== null, ...(bindingVersion === null ? {} : { characterBindingVersion: bindingVersion }),
  });
  if (changeManifest) changeManifest(manifest);
  const manifestHash = digest(JSON.stringify(manifest));
  const job = { id, filmId: manifest.filmId, ownerHash: digest(email), mode: operator ? 'operator-test' : 'customer',
    status: startFrame ? 'processing' : 'awaiting-assembly', manifest, manifestHash,
    ...(startFrame ? { lease: { token: 'current-generation-lease', expiresAt: now + 90_000 } } : {}),
    provider: { id: 'fal', model: seedance ? 'seedance' : 'kling', recipe: seedance ? SEEDANCE_RECIPE_VERSION : FAL_RECIPE_VERSION },
    authorization: { environment: 'production', manifestHash, budgetCents: operator && seedance ? 1920 : bindingVersion === 3 ? 450 : 300,
      quoteReference: operator && seedance ? seedanceQuote : 'b'.repeat(64) },
    shots: manifest.shots.map(shot => ({ id: shot.id, status: startFrame ? 'processing' : 'completed', requestKey: digest(`${id}:${manifestHash}:${shot.id}`),
      output: { url: `https://v3.fal.media/${shot.id}.mp4`, contentType: 'video/mp4', sizeBytes: 1024, durationSeconds: shot.targetDurationMs / 1000 } })) };
  const orderId = digest(`${email}:production:${manifestHash}`), orderPath = `payments/orders/${orderId}.json`;
  const jobPath = productionJobPath(email, id), ticketPath = productionQueuePath(email, id);
  const grantPath = `production/operator-canaries/${job.ownerHash}/${id}/grant.json`;
  const leasePath = `production/operator-canaries/${job.ownerHash}/${id}/finishing-lease.json`;
  const user = { email, status: 'active', approvedAt: new Date(now - 1000).toISOString(), approvedBy: OWNER_EMAIL,
    ...(operator ? { role: 'owner' } : {}) };
  const order = { id: orderId, customerEmail: email, preparedId: id, filmId: job.filmId, manifestHash, provider: 'quickbooks',
    status: 'captured', capturedAt: new Date(now - 1000).toISOString(), currency: 'USD', amountCents: 500, refundedCents: 0,
    merchantBinding: { environment: 'production', grantId: 'c'.repeat(64) }, providerChargeId: 'synthetic-original-charge' };
  const ticket = { version: 1, state: 'pending', email, id, orderId, manifestHash, lease: { token: 'owned-queue-claim', expiresAt: now + 600_000 } };
  const grant = { version: 1, kind: 'fictional-kling-quality-canary-v1', ownerHash: job.ownerHash, preparedId: id,
    manifestHash, recipe: FAL_RECIPE_VERSION, funding: 'existing-merchant-provider-credit', fictionalOnly: true,
    ...([2, 3].includes(bindingVersion) ? { characterBindingVersion: bindingVersion } : {}),
    maximumCostCents: bindingVersion === 3 ? 450 : bindingVersion === 2 ? 360 : 300,
    maximumVideoRequests: 3, maximumReferenceRequests: bindingVersion === 3 ? 7 : bindingVersion === 2 ? 4 : 2, videoMicroUsdPerSecond: 140_000,
    referenceMicroUsd: 300_000, quoteReference: 'b'.repeat(64), quotedCostCents: bindingVersion === 3 ? 434 : bindingVersion === 2 ? 344 : 284,
    approvedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 600_000).toISOString() };
  if (operator && seedance) {
    delete grant.characterBindingVersion;
    Object.assign(grant, { kind: seedanceCanaryProfile().summary.kind, recipe: SEEDANCE_RECIPE_VERSION,
      maximumCostCents: 1920, maximumReferenceRequests: 0, maximumVisualReviewRequests: 3, maximumStartFrameReviews: 0,
      videoMicroUsdPerSecond: 1_200_000, referenceMicroUsd: 0, quoteReference: seedanceQuote, quotedCostCents: 1920 });
  }
  const records = new Map(), reads = [], writes = [];
  for (const [path, value] of [[jobPath, job], [userPath(email), user], [orderPath, order], [ticketPath, ticket],
    [grantPath, grant], [leasePath, { token: 'owned-operator-claim', expiresAt: now + 600_000, manifestHash }]])
    records.set(path, { value: clone(value), etag: 'initial' });
  for (const character of manifest.screenplay.characters) {
    const identity = digest(`${FAL_RECIPE_VERSION}:cast:${id}:${manifestHash}:${character.id}`);
    records.set(falRequestPath(identity), { value: { identity, state: 'completed', endpoint: FAL_MODELS.reference,
      result: { images: [{ url: `https://v3.fal.media/${character.id}.jpg` }] } }, etag: 'reference' });
  }
  const image = `data:image/jpeg;base64,${(await sharp({ create: { width: 96, height: 96, channels: 3, background: '#63574a' } }).jpeg().toBuffer()).toString('base64')}`;
  const frames = visualSampleTimes(manifest.shots[0]).map(atMs => ({ shotId: manifest.shots[0].id, atMs, dataUrl: image }));
  const referenceIdentity = startFrameIdentity(id, manifestHash, manifest.shots[0].id);
  records.set(falRequestPath(referenceIdentity), { value: { identity: referenceIdentity, state: 'completed', endpoint: FAL_MODELS.reference,
    result: { images: [{ url: 'https://v3.fal.media/start-frame.jpg' }] } }, etag: 'starting-frame' });
  const body = startFrame
    ? { action: 'review-start-frame', email, preparedId: id, manifestHash, shotId: manifest.shots[0].id, referenceIdentity }
    : { action: 'review-film-visuals', ...(seedance ? { workerProtocol:2 } : {}), email, preparedId: id, manifestHash, shotId: manifest.shots[0].id, frames };
  const claimPath = `production/operator-canaries/${job.ownerHash}/${id}/visual-review-claims/${digest(body.shotId)}.json`;
  if (operator && seedance && !startFrame) records.set(claimPath, { etag: 'review-claim', value: {
    version: 1, ownerHash: job.ownerHash, preparedId: id, manifestHash, shotId: body.shotId,
    inputHash: digest(JSON.stringify({ email, preparedId: id, manifestHash, shotId: body.shotId, frames })),
    token: 'owned-shot-review', state: 'claimed', claimedAt: new Date(now - 500).toISOString() } });
  const env = { LINEAGE_WORKER_SECRET: secret, OPENAI_API_KEY: 'synthetic-visual-key' };
  let modelCalls = 0, paymentCalls = 0, reviewCalls = 0, limiterCalls = 0, afterInference, afterReference;
  const read = async path => { reads.push(path); return clone(records.get(path) ?? null); };
  const write = async (path, value, expected) => {
    const old = records.get(path);
    if (old ? old.etag !== expected : expected !== undefined) throw Error('private CAS conflict');
    records.set(path, { value: clone(value), etag: `write-${writes.length}` }); writes.push({ path, value: clone(value) });
  };
  if (preRender) {
    assert.equal(seedance, true); assert.equal(operator, false);
    records.delete(orderPath);
    const grantId = digest(`prerender:${email}:${manifestHash}`);
    records.set(preRenderPath(email, id), { etag: 'studio-allowance', value: {
      version: 1, kind: PRERENDER_FLOW, id: grantId, ownerHash: job.ownerHash, preparedId: id, manifestHash,
      filmId: job.filmId, filmTitle: manifest.title, model: 'seedance', recipe: SEEDANCE_RECIPE_VERSION,
      orderId, fundingId: digest(`prerender-funding:${grantId}`), quoteId: digest('locked-film-price'), maximumCostCents: 300,
      providerCostCents: 200, amountCents: 300, markupCents: 100, pricingRevision: 1, quoteReference: job.authorization.quoteReference,
      createdAt: new Date(now - 1000).toISOString() } });
    records.set(`production/prerenders/${job.ownerHash}/active.json`, { etag: 'active-unpaid-film', value: { version: 1,
      ownerHash: job.ownerHash, preparedId: id, manifestHash } });
    Object.assign(records.get(ticketPath).value, { authorizationKind: PRERENDER_FLOW, preRenderGrantId: grantId });
  }
  const permissions = { allowed: true, environment: 'production', manifestHash, fictionalOnly: false,
    budgetCents: 300, quoteReference: 'b'.repeat(64), expiresAt: new Date(now + 60_000).toISOString() };
  const paymentService = { authorizeProduction: async request => {
    paymentCalls++; assert.deepEqual(request, { email, preparedId: id, manifestHash, orderId });
    const order = records.get(orderPath)?.value;
    if (!order || order.status !== 'captured' || order.refundedCents !== 0) return { allowed: false };
    return clone(permissions);
  } };
  const handler = createProductionWorkerHandler({ env, read, paymentService, now: () => now,
    ...(preRender ? { preRenderService: createFilmPreRenderService({ read, write, now: () => now,
      env: { QUICKBOOKS_ENVIRONMENT: 'production', LINEAGE_PAYMENT_ACCESS: 'approved' },
      funding: { reserve: async () => assert.fail('Visual review must not re-reserve fal funding after rendering'),
        verifyReservation: async input => {
          const grant = records.get(preRenderPath(email, id))?.value;
          assert.deepEqual(input, { orderId: grant.fundingId, customerEmail: email, preparedId: id,
            manifestHash, quoteId: grant.quoteId, maximumCostCents: grant.maximumCostCents });
          return true;
        } },
      film: { getPrepared: async () => clone(records.get(jobPath).value), quoteForProductionBudget: async () => ({
        manifestHash, environment: 'production', providerCostCents: 200, maximumCostCents: 300, expiresAt: new Date(now + 60000).toISOString() }) } }) } : {}),
    adapter: { model: 'kling', modelVersion: FAL_RECIPE_VERSION, available: true },
    limiter: async () => { limiterCalls++; return true; },
    visualReviewFactory: options => {
      reviewCalls++;
      return createFilmVisualReviewService({ ...options, write,
        generatedPhoto: async () => { assert.equal(seedance, false); if (afterReference) await afterReference(); return image; },
        selectedPhoto: async () => assert.fail('The fixed fictional fixture has no private real-person photograph'),
        fetchImpl: async (url, request) => {
          modelCalls++; assert.equal(url, 'https://api.openai.com/v1/responses'); assert.equal(request.redirect, 'error');
          assert.equal(JSON.parse(request.body).store, false); assert.equal(JSON.parse(request.body).model, VISUAL_REVIEW_MODEL);
          if (afterInference) await afterInference();
          return new Response(JSON.stringify({ status: 'completed', model: VISUAL_REVIEW_MODEL,
            output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(modelDecision ? modelDecision(JSON.parse(request.body))
              : seedance || bindingVersion === 3 ? { ...decision, cast: 'consistent' } : decision) }] }] }));
        } });
    },
    startFrameReviewFactory: options => {
      reviewCalls++;
      return createStartFrameReviewService({ ...options, write,
        generatedPhoto: async () => image,
        normalizeStartImage: async () => { if (afterReference) await afterReference(); return image; },
        fetchImpl: async () => {
          modelCalls++; if (afterInference) await afterInference();
          return new Response(JSON.stringify({ status: 'completed', model: VISUAL_REVIEW_MODEL,
            output: [{ content: [{ type: 'output_text', text: JSON.stringify({ ...decision, cast: 'consistent' }) }] }] }));
        } });
    } });
  const invoke = async changes => {
    const result = { setHeader() {}, end(value) { this.body = JSON.parse(value); } };
    await handler({ method: 'POST', headers: { authorization: `Bearer ${secret}` }, body: clone(body), ...changes }, result);
    return result;
  };
  return { env, body, job, jobPath, ticketPath, grantPath, leasePath, claimPath, userPath: userPath(email), orderPath, records, reads, writes, read, write,
    permissions, invoke, setAfterInference: value => { afterInference = value; }, setAfterReference: value => { afterReference = value; },
    counts: () => ({ modelCalls, paymentCalls, reviewCalls, limiterCalls }) };
}

test('visual route completes an owned paid film review and returns only the bound receipt', async () => {
  const f = await fixture(), result = await f.invoke();
  assert.equal(result.statusCode, 200); assert.equal(result.body.passed, true); assert.equal(result.body.manifestHash, f.body.manifestHash);
  assert.equal(f.counts().modelCalls, 1); assert.ok(f.counts().paymentCalls >= 1);
  assert.ok(f.writes.every(entry => entry.path.startsWith('production/visual-reviews/')));
  assert.ok(!JSON.stringify(result.body).includes('data:image')); assert.ok(!JSON.stringify(f.writes).includes('data:image'));
  assert.ok(!JSON.stringify(f.writes).includes(f.env.OPENAI_API_KEY));
  const repeated = await f.invoke(); assert.equal(repeated.statusCode, 200); assert.deepEqual(repeated.body, result.body);
  assert.equal(f.counts().modelCalls, 1);
});

test('signed selection requires the current unpaid grant and lease-selected original failure, including after inference',async()=>{
  for(const change of ['success','wrong-failure','invoice','lease-lost']) {
    const h=await splitCutFixture(),job=h.job,{email,id}=h.initial,shot=h.shot;
    const previous=job.manifest.shots[job.manifest.shots.findIndex(s=>s.id===shot.id)-1];
    const times=dialogueSampleTimes(shot);
    const bytes=await sharp({create:{width:96,height:96,channels:3,background:'#764728'}}).jpeg().toBuffer();
    const dataUrl='data:image/jpeg;base64,'+bytes.toString('base64');
    const frames=[...times.map(atMs=>({shotId:shot.id,atMs,dataUrl})),{shotId:previous.id,atMs:visualSampleTimes(previous)[2],dataUrl}];
    const binding=visualReviewBinding(job,shot.id,[frames[1],frames[4],frames[7],frames[9]]);
    const prior={...h.prior,binding:binding.binding,bindingHash:binding.bindingHash};
    h.records.delete(h.path);const priorPath=visualReceiptPath(job.ownerHash,id,binding.bindingHash);h.seed(priorPath,prior);
    const ticket=(await h.read(h.ticketPath)).value;
    h.seed(h.ticketPath,{...ticket,state:'pending',continuitySelectionChecked:true,continuitySelection:{shotId:shot.id,
      bindingHash:change==='wrong-failure' ? digest('other') : binding.bindingHash}});
    if(change==='invoice') h.seed('payments/orders/'+ticket.orderId+'.json',{status:'awaiting-payment'});
    let calls=0;
    const handler=createProductionWorkerHandler({env:{LINEAGE_WORKER_SECRET:secret,OPENAI_API_KEY:'fixture'},read:h.read,now:h.deps.now,
      limiter:async()=>true,preRenderService:{authorize:async(input,{spending})=>{
        assert.equal(spending,false);return {allowed:true,manifestHash:input.manifestHash,environment:'production',expiresAt:new Date(h.deps.now()+60_000).toISOString()};
      }},visualReviewFactory:options=>createFilmVisualReviewService({...options,write:h.deps.write,fetchImpl:async(_url,request)=>{
        calls++;assert.equal(JSON.parse(request.body).text.format.name,'continuity_segment');
        if(change==='lease-lost') h.seed(h.ticketPath,{...ticket,state:'attention',lease:null});
        return Response.json({status:'completed',model:VISUAL_REVIEW_MODEL,output:[{content:[{type:'output_text',text:'{"choice":"none"}'}]}]});
      }})});
    const res={setHeader(){},end(value){this.body=JSON.parse(value);}};
    await handler({method:'POST',headers:{authorization:`Bearer ${secret}`},body:{action:'review-film-visuals',workerProtocol:2,continuitySelection:true,
      email,preparedId:id,shotId:shot.id,manifestHash:job.manifestHash,frames}},res);
    assert.deepEqual((await h.read(priorPath)).value,prior);
    if(change==='success') {
      assert.equal(res.statusCode,200);assert.equal(res.body.passed,false);assert.equal(calls,1);
      assert.equal((await h.read(continuitySelectionPath(job))).value.choice,'none');
    } else {
      assert.equal(res.statusCode,409);assert.equal(calls,change==='lease-lost'?1:0);
      assert.notEqual((await h.read(continuitySelectionPath(job)))?.value.state,'reviewed');
    }
  }
});

test('studio pre-render visual review uses its exact funded grant and never requires or fabricates a customer sale', async () => {
  const f = await fixture({ seedance: true, preRender: true }), result = await f.invoke();
  assert.equal(result.statusCode, 200); assert.equal(result.body.passed, true);
  assert.equal(f.counts().modelCalls, 1); assert.equal(f.counts().paymentCalls, 0);
  assert.equal(f.records.has(f.orderPath), false);
  assert.ok(f.writes.every(entry => entry.path.startsWith('production/visual-reviews/')));
});

test('worker route admits nine staged dialogue frames and the tenth boundary only for its funded shot', async () => {
  const project = fictionalOperatorProject();
  project.scenes = project.scenes.slice(0, 1);
  Object.assign(project.scenes[0], { narration: '', dialogue: 'Fictional Ada: Take the bowl.\nFictional Alice: I have it.' });
  const f = await fixture({ seedance: true, preRender: true, stagedProject: project,
    modelDecision(payload) {
      assert.ok(payload.text.format.schema.required.includes('performance'));
      const scene = JSON.parse(payload.input[0].content[0].text).scene;
      return { ...decision, cast: 'consistent', performance: { picture: 'visible-speaker',
        speakers: [{ id: scene.staging.speakerIds[0], firstSample: 2, lastSample: 5 }] } };
    } });
  // Deterministic real JPEGs exercise the larger HTTP request envelope.
  const size = 420;
  const pixels = createHash('shake256', { outputLength: size * size * 3 }).update('synthetic dialogue frame').digest();
  const jpeg = await sharp(pixels, { raw: { width: size, height: size, channels: 3 } }).jpeg({ quality: 92 }).toBuffer();
  const dataUrl = 'data:image/jpeg;base64,' + jpeg.toString('base64');
  const shots = f.job.manifest.shots;
  assert.deepEqual(shots.map(shot => shot.staging.speakerIds), [['ada'], ['alice']]);
  for (const [index, shot] of shots.entries()) {
    const times = visualReviewSampleTimes(f.job, shot);
    const frames = times.map((atMs, i) => ({ shotId: shot.id, atMs, dataUrl: i === 5 ? f.body.frames[0].dataUrl : dataUrl }));
    if (index) frames.push({ shotId: shots[0].id, atMs: visualSampleTimes(shots[0])[2], dataUrl });
    const body = { ...f.body, shotId: shot.id, frames };
    assert.equal(frames.length, 9 + index);
    assert.ok(JSON.stringify(body).length > 1_500_000);

    const withoutProtocol = { ...body }; delete withoutProtocol.workerProtocol;
    assert.equal((await f.invoke({ body: JSON.stringify(withoutProtocol) })).statusCode, 400);
    const incomplete = { ...body, frames: frames.slice(0, -1) };
    assert.notEqual((await f.invoke({ body: JSON.stringify(incomplete) })).statusCode, 200);
    assert.equal(f.counts().modelCalls, index);

    const result = await f.invoke({ body: JSON.stringify(body) });
    assert.equal(result.statusCode, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.performance, { version: 1, picture: 'visible-speaker', bindingHash: result.body.bindingHash,
      speakers: [{ id: shot.staging.speakerIds[0], fromMs: times[2], toMs: times[5] }] });
    assert.equal(f.records.get(result.body.receiptPath).value.binding.frameHashes.length, frames.length);
    assert.deepEqual((await f.invoke({ body: JSON.stringify(body) })).body, result.body);
    assert.equal(f.counts().modelCalls, index + 1);
  }
  assert.equal(f.counts().paymentCalls, 0);

  const legacy = await fixture({ seedance: true, preRender: true });
  const oldShot = legacy.job.manifest.shots[0];
  const wrong = visualReviewSampleTimes(f.job, shots[0]).map(atMs => ({ shotId: oldShot.id, atMs, dataUrl }));
  assert.equal((await legacy.invoke({ body: { ...legacy.body, frames: wrong } })).statusCode, 400);
  assert.equal(legacy.counts().modelCalls, 0);
});

test('revoking a pre-render allowance or queue lease during inference cannot approve the film', async () => {
  for (const mutate of [
    f => { f.records.get(preRenderPath(f.body.email, f.body.preparedId)).value.maximumCostCents++; },
    f => { f.records.get(f.ticketPath).value.lease.token = 'replacement-worker'; },
    f => { f.records.get(f.userPath).value.status = 'suspended'; },
  ]) {
    const f = await fixture({ seedance: true, preRender: true });
    f.setAfterInference(async () => mutate(f));
    const result = await f.invoke(); assert.notEqual(result.statusCode, 200);
    assert.equal(f.counts().modelCalls, 1); assert.equal(f.counts().paymentCalls, 0);
    assert.ok(f.writes.every(entry => entry.value.state !== 'reviewed'));
  }
});

test('a single studio edit preserves the original decision, pins the edited clip and boundary, and requires every film review for delivery', async () => {
  let reviewed = 0;
  const f = await fixture({ seedance: true, preRender: true, changeManifest(manifest) {
    manifest.screenplay.characters = [];
    for (const scene of manifest.screenplay.scenes) scene.dialogue = '';
    for (const shot of manifest.shots) {
      shot.characterIds = []; shot.continuity.characterIds = []; shot.dialogue = '';
      shot.visual = 'A wide view of the fictional garden at sunrise.';
    }
    manifest.shots[1].sceneIndex = manifest.shots[0].sceneIndex;
  }, modelDecision(body) {
    const scene = JSON.parse(body.input[0].content[0].text).scene;
    assert.equal(scene.visual, 'A wide view of the fictional garden at sunrise.');
    assert.match(body.instructions, /people actually visible/);
    if (reviewed++ === 0) {
      assert.ok(body.text.format.schema.required.includes('continuityEdit'));
      return { ...decision, cast: 'consistent', wardrobe: 'mismatch', findings: ['wardrobe-change'], continuityEdit: 'last' };
    }
    assert.ok(!body.text.format.schema.required.includes('continuityEdit'));
    return { ...decision, cast: 'consistent' };
  } });
  const { email, preparedId: id, manifestHash } = f.body, job = f.records.get(f.jobPath).value;
  const original = (await f.invoke()).body;
  assert.equal(original.passed, false);
  const originalReceipt = clone(f.records.get(original.receiptPath).value);
  assert.equal(originalReceipt.continuityEdit, 'last');
  assert.equal(originalReceipt.continuityEditVersion, 1);
  assert.equal(originalReceipt.decision.wardrobe, 'mismatch');
  assert.ok(!Object.hasOwn(originalReceipt.decision, 'continuityEdit'));
  const marker = await planStudioReviewEdit({ email, id, job, proof: original }, { read: f.read });
  assert.equal(marker?.sampleIndex, 2);
  job.studioReviewEdit = marker;
  const studioEditArtifact = { policy: marker.policy, shotId: marker.shotId, sha256: digest('edited bytes'), sourceSha256: digest('source bytes') };
  await bindStudioEditArtifact({ email, id, job, studioEditArtifact }, { read: f.read, write: f.write });
  const changedImage = 'data:image/jpeg;base64,' + (await sharp({ create: { width:96, height:96, channels:3, background:'#335599' } }).jpeg().toBuffer()).toString('base64');
  const request = (i, artifact) => {
    const shot = job.manifest.shots[i], previous = job.manifest.shots[i - 1];
    const frames = visualSampleTimes(shot).map(atMs => ({ shotId:shot.id, atMs, dataUrl:i === 0 ? changedImage : f.body.frames[0].dataUrl }));
    if (previous?.sceneIndex === shot.sceneIndex) frames.push({ shotId:previous.id, atMs:visualSampleTimes(previous)[2], dataUrl:changedImage });
    return { ...f.body, shotId:shot.id, frames, ...(artifact ? { studioEditArtifact:artifact } : {}) };
  };
  assert.notEqual((await f.invoke({ body: request(0) })).statusCode, 200);
  assert.notEqual((await f.invoke({ body: request(0, { ...studioEditArtifact, sourceSha256:digest('wrong') }) })).statusCode, 200);
  assert.notEqual((await f.invoke({ body: request(1, studioEditArtifact) })).statusCode, 200);
  assert.equal(reviewed, 1);
  const target = await f.invoke({ body: request(0, studioEditArtifact) });
  assert.equal(target.statusCode, 200, JSON.stringify(target.body)); assert.equal(target.body.reviewVersion, 7);
  assert.deepEqual((await f.invoke({ body: request(0, studioEditArtifact) })).body, target.body);
  const changedFrames = request(0, studioEditArtifact); changedFrames.frames[0].dataUrl = f.body.frames[0].dataUrl;
  assert.notEqual((await f.invoke({ body: changedFrames })).statusCode, 200);
  const wrongBoundary = request(1, studioEditArtifact); wrongBoundary.frames.at(-1).dataUrl = f.body.frames[0].dataUrl;
  assert.notEqual((await f.invoke({ body: wrongBoundary })).statusCode, 200);
  assert.equal(reviewed, 2);
  const cutBack = await f.invoke({ body:request(1, studioEditArtifact) });
  assert.equal(cutBack.statusCode, 200); assert.equal(cutBack.body.reviewVersion, 7);
  assert.notEqual((await f.invoke({ body:request(2, studioEditArtifact) })).statusCode, 200);
  const last = await f.invoke({ body:request(2) });
  assert.equal(last.statusCode, 200); assert.equal(last.body.reviewVersion, undefined);
  assert.equal(reviewed, 4); assert.deepEqual(f.records.get(original.receiptPath).value, originalReceipt);
  const review = { version:1, passed:true, manifestHash, shots:[target.body, cutBack.body, last.body] };
  const verify = (report, artifact = { studioEditArtifact }) => verifyFilmVisualReceipts({ email,id,manifestHash,manifest:job.manifest,review:report,artifact }, {read:f.read});
  await verify(review);
  await assert.rejects(verify({ ...review, shots:review.shots.slice(0, 2) }));
  await assert.rejects(verify({ ...review, shots:[{...original,passed:true}, cutBack.body,last.body] }));
  await assert.rejects(verify(review, {}));
  await assert.rejects(verify(review, {studioEditArtifact:{...studioEditArtifact,sha256:digest('different video')}}));
  f.records.get(original.receiptPath).value.continuityEdit = 'middle';
  await assert.rejects(verify(review));
});

test('named cast advice requires confirmed cast and appearance, silence, and a wardrobe-only correction that retains the action', async () => {
  for (const [delta, expected, dialogue] of [
    [{}, 'first', ''], [{cast:'unverifiable'}, 'none', ''], [{appearance:'unverifiable'}, 'none', ''],
    [{sceneAction:'mismatch'}, 'none', ''], [{imageIntegrity:'unverifiable'}, 'none', ''], [{}, undefined, 'Some spoken dialogue.'],
  ]) {
    const f = await fixture({ seedance:true, preRender:true, changeManifest(manifest) {
      manifest.shots[0].dialogue = dialogue; manifest.screenplay.scenes[0].dialogue = dialogue;
    }, modelDecision(body) {
      const scene = JSON.parse(body.input[0].content[0].text).scene;
      assert.ok(scene.castIds.length > 0);
      const advice = body.text.format.schema.required.includes('continuityEdit');
      assert.equal(advice, !dialogue);
      return {...decision,cast:'consistent',wardrobe:'mismatch',findings:['wardrobe-change'],...delta,...(advice ? {continuityEdit:'first'} : {})};
    } });
    const proof = await f.invoke(); assert.equal(proof.statusCode,200); assert.equal(proof.body.passed,false);
    assert.equal(f.records.get(proof.body.receiptPath).value.continuityEdit,expected);
    assert.equal(f.counts().modelCalls,1);
  }
});

test('v3 starting-frame review uses the ordinary paid worker or exact separate fictional grant before rendering', async () => {
  for (const operator of [false, true]) {
    const f = await fixture({ operator, bindingVersion: 3, startFrame: true });
    const result = await f.invoke(); assert.equal(result.statusCode, 200); assert.equal(result.body.passed, true);
    assert.equal(result.body.referenceIdentity, f.body.referenceIdentity); assert.match(result.body.normalizedImageHash, /^[a-f0-9]{64}$/);
    assert.equal(f.counts().modelCalls, 1);
    assert.ok(f.writes.every(w => w.path.startsWith('production/start-frame-reviews/')));
    assert.ok(!JSON.stringify(f.writes).includes('data:image'));
    assert.deepEqual((await f.invoke()).body, result.body); assert.equal(f.counts().modelCalls, 1);
  }
  const finalReview = await fixture({ operator: true, bindingVersion: 3 });
  assert.equal((await finalReview.invoke()).statusCode, 200);
});

test('v3 preflight rejects expired, replaced, completed, foreign and expanded authorizations before spending', async () => {
  const changes = [f => { delete f.records.get(f.jobPath).value.lease; },
    f => { f.records.get(f.jobPath).value.lease.expiresAt = now; },
    f => { f.records.get(f.jobPath).value.status = 'completed'; },
    f => { f.records.get(f.jobPath).value.shots[0].status = 'completed'; },
    f => { f.records.get(f.grantPath).value.maximumReferenceRequests = 8; },
    f => { f.records.get(f.grantPath).value.maximumCostCents = 451; },
    f => { f.records.get(f.grantPath).value.maximumCostCents = 360; f.records.get(f.grantPath).value.maximumReferenceRequests = 4; },
    f => { f.records.get(f.grantPath).value.quoteReference = 'c'.repeat(64); },
    f => { f.records.get(f.jobPath).value.authorization.budgetCents = 900; },
    f => { f.records.get(f.userPath).value.status = 'suspended'; },
    f => { f.records.get(falRequestPath(f.body.referenceIdentity)).value.state = 'queued'; }];
  for (const change of changes) {
    const f = await fixture({ operator: true, bindingVersion: 3, startFrame: true }); change(f);
    assert.notEqual((await f.invoke()).statusCode, 200); assert.equal(f.counts().modelCalls, 0);
  }
  for (const extra of [{ image: 'data:image/jpeg;base64,AAAA' }, { passed: true }]) {
    const f = await fixture({ operator: true, bindingVersion: 3, startFrame: true });
    assert.equal((await f.invoke({ body: { ...f.body, ...extra } })).statusCode, 400); assert.equal(f.counts().modelCalls, 0);
  }
});

test('preflight generation-lease takeover, refund and grant mutation during inference cannot publish a pass', async () => {
  for (const operator of [false, true]) {
    const mutations = [f => { f.records.get(f.jobPath).value.lease.token = 'takeover'; },
      f => { f.records.get(f.jobPath).value.lease.expiresAt = now; },
      operator ? f => { f.records.get(f.grantPath).value.expiresAt = new Date(now - 1).toISOString(); }
        : f => { f.records.get(f.orderPath).value.refundedCents = 1; }];
    for (const mutate of mutations) {
      const f = await fixture({ operator, bindingVersion: 3, startFrame: true }); f.setAfterInference(() => mutate(f));
      assert.notEqual((await f.invoke()).statusCode, 200); assert.equal(f.counts().modelCalls, 1);
      assert.ok(f.writes.every(w => w.value.state !== 'reviewed'));
    }
  }
});

test('wrong worker secrets and malformed route bodies cannot read private data or invoke a reviewer', async () => {
  const changes = [f => ({ headers: {} }), f => ({ headers: { authorization: 'Bearer wrong' } }), f => ({ method: 'GET' }),
    f => ({ body: { ...f.body, paid: true } }), f => ({ body: { ...f.body, email: 'OTHER@example.invalid' } }),
    f => ({ body: { ...f.body, preparedId: '../another-film' } }), f => ({ body: { ...f.body, manifestHash: 'wrong' } }),
    f => ({ body: { ...f.body, shotId: 'other-shot' } }), f => ({ body: { ...f.body, frames: [] } })];
  for (const change of changes) {
    const f = await fixture(), result = await f.invoke(change(f));
    assert.notEqual(result.statusCode, 200); assert.equal(f.reads.length, 0);
    assert.equal(f.counts().reviewCalls, 0); assert.equal(f.counts().modelCalls, 0);
  }
});

test('expired leases, revoked users, changed owners, unsupported versions and unpaid films stop before inference', async () => {
  const changes = [
    f => { f.records.get(f.ticketPath).value.lease.expiresAt = now - 1; },
    f => { f.records.get(f.ticketPath).value.state = 'attention'; },
    f => { f.records.get(f.userPath).value.status = 'suspended'; },
    f => { f.records.get(f.userPath).value.mustChangePassword = true; },
    f => { f.records.get(f.userPath).value.email = 'different@example.invalid'; },
    f => { f.records.get(f.jobPath).value.id = '22222222-2222-4222-8222-222222222222'; },
    f => { f.records.get(f.jobPath).value.ownerHash = 'f'.repeat(64); },
    f => { f.records.get(f.jobPath).value.provider.model = 'unrecognized'; },
    f => { f.records.get(f.jobPath).value.manifest.visualContinuity.version = 99; },
    f => { f.records.get(f.orderPath).value.refundedCents = 1; },
  ];
  for (const change of changes) {
    const f = await fixture(); change(f); const result = await f.invoke();
    assert.notEqual(result.statusCode, 200); assert.equal(f.counts().modelCalls, 0); assert.equal(f.writes.length, 0);
  }
});

test('source changes or revocation while reference images load block model submission', async () => {
  const changes = [f => { f.records.get(f.jobPath).value.shots[0].output.sizeBytes++; },
    f => { f.records.get(f.userPath).value.status = 'suspended'; },
    f => { f.records.get(f.orderPath).value.refundedCents = 1; },
    f => { f.records.get(f.ticketPath).value.lease.token = 'replacement-worker'; }];
  for (const change of changes) {
    const f = await fixture(); f.setAfterReference(() => change(f));
    assert.notEqual((await f.invoke()).statusCode, 200); assert.equal(f.counts().modelCalls, 0);
    assert.ok(f.writes.every(entry => entry.value.state !== 'reviewed'));
  }
});

test('refund, source change, lease takeover and user revocation during inference cannot approve the result', async () => {
  const changes = [f => { f.records.get(f.orderPath).value.refundedCents = 1; },
    f => { f.records.get(f.jobPath).value.shots[0].output.url = 'https://v3.fal.media/changed.mp4'; },
    f => { f.records.get(f.ticketPath).value.lease.token = 'replacement-worker'; },
    f => { f.records.get(f.jobPath).value.authorization.budgetCents++; },
    f => { f.records.get(f.jobPath).value.provider.recipe = 'changed-after-authorization'; },
    f => { f.records.get(f.userPath).value.status = 'suspended'; }];
  for (const change of changes) {
    const f = await fixture(); f.setAfterInference(() => change(f));
    assert.notEqual((await f.invoke()).statusCode, 200); assert.equal(f.counts().modelCalls, 1);
    assert.ok(f.writes.every(entry => entry.value.state !== 'reviewed'));
  }
});

test('operator visual review requires the exact fixed fictional film, current owner and bounded grant', async () => {
  const f = await fixture({ operator: true }), result = await f.invoke();
  assert.equal(result.statusCode, 200); assert.equal(result.body.passed, true);
  assert.equal(f.counts().modelCalls, 1); assert.equal(f.counts().paymentCalls, 0);
  const arbitrary = await fixture({ operator: true, changeManifest: manifest => { manifest.screenplay.logline += ' Different family material.'; } });
  assert.notEqual((await arbitrary.invoke()).statusCode, 200); assert.equal(arbitrary.counts().modelCalls, 0);
  const changes = [f => { f.records.get(f.grantPath).value.fictionalOnly = false; },
    f => { f.records.get(f.grantPath).value.kind = 'unrecognized-grant'; },
    f => { f.records.get(f.grantPath).value.expiresAt = new Date(now - 1).toISOString(); },
    f => { f.records.get(f.grantPath).value.manifestHash = 'f'.repeat(64); },
    f => { f.records.get(f.grantPath).value.maximumVideoRequests = 0; },
    f => { f.records.get(f.leasePath).value.manifestHash = 'f'.repeat(64); },
    f => { f.records.get(f.leasePath).value.expiresAt = now - 1; },
    f => { f.records.get(f.userPath).value.role = 'customer'; }];
  for (const change of changes) {
    const g = await fixture({ operator: true }); change(g);
    assert.notEqual((await g.invoke()).statusCode, 200); assert.equal(g.counts().modelCalls, 0);
  }
});

test('historical absent and v1 character bindings retain exactly their original operator grant limits', async () => {
  for (const bindingVersion of [null, 1]) {
    const f = await fixture({ operator: true, bindingVersion });
    assert.equal((await f.invoke()).statusCode, 200); assert.equal(f.counts().paymentCalls, 0);
    for (const changes of [{ maximumCostCents: 360, maximumReferenceRequests: 4, characterBindingVersion: 2 },
      { maximumCostCents: 301 }, { maximumReferenceRequests: 3 }]) {
      const rejected = await fixture({ operator: true, bindingVersion });
      Object.assign(rejected.records.get(rejected.grantPath).value, changes);
      assert.equal((await rejected.invoke()).statusCode, 409); assert.equal(rejected.counts().modelCalls, 0);
    }
  }
});

test('v2 fixed operator review requires the separate 360-cent four-reference grant and cannot expand it', async () => {
  const f = await fixture({ operator: true });
  assert.equal(f.job.manifestHash, '242696e7d84c765468f5e33717b32480326da65488f0d7ff8573b2938ad70358');
  assert.equal((await f.invoke()).statusCode, 200); assert.equal(f.counts().paymentCalls, 0);
  for (const change of [grant => { delete grant.characterBindingVersion; }, grant => { grant.characterBindingVersion = 1; },
    grant => { grant.maximumCostCents = 300; grant.maximumReferenceRequests = 2; },
    grant => { grant.maximumCostCents = 361; }, grant => { grant.maximumCostCents = 400; },
    grant => { grant.maximumReferenceRequests = 5; }, grant => { grant.maximumVideoRequests = 4; }]) {
    const rejected = await fixture({ operator: true }); change(rejected.records.get(rejected.grantPath).value);
    assert.equal((await rejected.invoke()).statusCode, 409); assert.equal(rejected.counts().modelCalls, 0);
    assert.equal(rejected.writes.length, 0);
  }
});

test('operator grant or finishing claim replacement during inference cannot approve an old result', async () => {
  for (const change of [f => { f.records.get(f.leasePath).value.token = 'another-operator-claim'; },
    f => { f.records.get(f.grantPath).value.quoteReference = 'f'.repeat(64); }]) {
    const f = await fixture({ operator: true }); f.setAfterInference(() => change(f));
    assert.notEqual((await f.invoke()).statusCode, 200); assert.equal(f.counts().modelCalls, 1);
    assert.ok(f.writes.every(entry => entry.value.state !== 'reviewed'));
  }
});

test('missing worker or model credentials and invalid JPEG evidence remain unavailable without inference', async () => {
  const worker = await fixture(); worker.env.LINEAGE_WORKER_SECRET = '';
  assert.equal((await worker.invoke()).statusCode, 503); assert.equal(worker.counts().reviewCalls, 0);
  const model = await fixture(); model.env.OPENAI_API_KEY = '';
  assert.equal((await model.invoke()).statusCode, 503); assert.equal(model.counts().modelCalls, 0); assert.equal(model.writes.length, 0);
  const invalid = await fixture(); invalid.body.frames[0].dataUrl = `data:image/jpeg;base64,${Buffer.alloc(200).toString('base64')}`;
  assert.notEqual((await invalid.invoke()).statusCode, 200); assert.equal(invalid.counts().modelCalls, 0); assert.equal(invalid.writes.length, 0);
});

test('new Seedance films use Astra for continuity and require a worker that preserves provider-native audio', async () => {
  const f = await fixture({seedance:true});
  const { workerProtocol, ...oldRequest } = f.body;
  assert.equal((await f.invoke({body:oldRequest})).statusCode,409);
  assert.equal(f.counts().modelCalls,0);
  const result = await f.invoke();
  assert.equal(result.statusCode,200); assert.equal(result.body.passed,true); assert.equal(f.counts().modelCalls,1);
});

test('the fixed studio-funded Seedance film receives a bound Astra receipt without a customer payment', async () => {
  const f = await fixture({ operator: true, seedance: true });
  f.records.delete(f.orderPath); f.records.delete(f.ticketPath);
  const result = await f.invoke();
  assert.equal(result.statusCode, 200); assert.equal(result.body.passed, true);
  assert.equal(f.counts().modelCalls, 1); assert.equal(f.counts().paymentCalls, 0);
  assert.ok(f.writes.every(entry => entry.path.startsWith('production/visual-reviews/')));
  assert.deepEqual((await f.invoke()).body, result.body);
  assert.equal(f.counts().modelCalls, 1, 'An existing exact receipt does not incur another review');
});

test('Seedance operator review rejects expanded, legacy, unclaimed and changed authorizations before inference', async () => {
  const changes = [
    f => { delete f.body.workerProtocol; },
    f => { f.records.get(f.grantPath).value.kind = 'fictional-kling-quality-canary-v1'; },
    f => { f.records.get(f.grantPath).value.maximumCostCents++; },
    f => { f.records.get(f.grantPath).value.maximumVideoRequests++; },
    f => { f.records.get(f.grantPath).value.maximumReferenceRequests++; },
    f => { f.records.get(f.grantPath).value.maximumVisualReviewRequests++; },
    f => { f.records.get(f.grantPath).value.maximumStartFrameReviews++; },
    f => { f.records.get(f.grantPath).value.expiresAt = new Date(now).toISOString(); },
    f => { f.records.get(f.jobPath).value.authorization.budgetCents++; },
    f => { f.records.get(f.jobPath).value.authorization.quoteReference = 'f'.repeat(64); },
    f => { f.records.get(f.jobPath).value.mode = 'customer'; f.records.delete(f.orderPath); },
    f => { f.records.get(f.userPath).value.status = 'suspended'; },
    f => { f.records.get(f.leasePath).value.expiresAt = now; },
    f => { f.records.delete(f.claimPath); },
    f => { f.records.get(f.claimPath).value.state = 'completed'; },
    f => { f.records.get(f.claimPath).value.inputHash = 'f'.repeat(64); },
    f => { f.body.frames[0].dataUrl += 'AAAA'; },
  ];
  for (const change of changes) {
    const f = await fixture({ operator: true, seedance: true }); change(f);
    assert.notEqual((await f.invoke()).statusCode, 200);
    assert.equal(f.counts().modelCalls, 0); assert.equal(f.writes.length, 0);
  }
  const arbitrary = await fixture({ operator: true, seedance: true,
    changeManifest: manifest => { manifest.screenplay.logline += ' Unapproved family material.'; } });
  assert.equal((await arbitrary.invoke()).statusCode, 409); assert.equal(arbitrary.counts().modelCalls, 0);
  const start = await fixture({ operator: true, seedance: true, startFrame: true });
  start.body.workerProtocol = 2;
  assert.equal((await start.invoke()).statusCode, 409); assert.equal(start.counts().modelCalls, 0);
});

test('Seedance canary cannot retry a prior uncertain or rate-limited model attempt', async () => {
  for (const state of ['submitting', 'uncertain', 'rate-limited']) {
    const f = await fixture({ operator: true, seedance: true });
    const { binding, bindingHash } = visualReviewBinding(f.job, f.body.shotId, f.body.frames);
    f.records.set(visualReceiptPath(f.job.ownerHash, f.job.id, bindingHash), { etag: 'previous-attempt',
      value: { version: 1, state, binding, bindingHash, attempts: 1, retryAt: now - 1, model: VISUAL_REVIEW_MODEL } });
    const result = await f.invoke();
    assert.equal(result.statusCode, 409); assert.equal(result.body.code, 'VISUAL_REVIEW_UNCERTAIN');
    assert.equal(f.counts().modelCalls, 0); assert.equal(f.writes.length, 0);
  }
});

test('Seedance claim, grant or finishing lease changes during inference cannot publish a passing receipt', async () => {
  for (const change of [f => { f.records.get(f.claimPath).value.token = 'replacement'; },
    f => { f.records.get(f.grantPath).value.approvedAt = new Date(now - 2000).toISOString(); },
    f => { f.records.get(f.leasePath).value.token = 'replacement'; }]) {
    const f = await fixture({ operator: true, seedance: true }); f.setAfterInference(() => change(f));
    assert.equal((await f.invoke()).statusCode, 409); assert.equal(f.counts().modelCalls, 1);
    assert.ok(f.writes.every(entry => entry.value.state !== 'reviewed'));
  }
});
