import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../api/_lib/auth.mjs';
import { FAL_FUNDING_PATH } from '../api/_lib/fal-funding.mjs';
import { falRequestPath, FAL_MODELS } from '../api/_lib/fal-client.mjs';
import { preRenderPath } from '../api/_lib/film-prerender.mjs';
import { validatePrerenderCutaway } from '../api/_lib/prerender-cutaway.mjs';
import { cutawayFixture as fixture } from './fixtures/prerender-cutaway.mjs';
import { nativeSpeechReceipt } from './fixtures/paced-speech.mjs';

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
  job.status='completed';job.media={sha256,contentType:'video/mp4',sizeBytes:1024,durationSeconds:30,
    pathname:`production/media/${job.ownerHash}/${job.id}/${sha256}.mp4`};
  job.audioReview = nativeSpeechReceipt(job.manifest,job.manifestHash,sha256);
  h.seed(h.jobPath,job);
  await h.funding.reserve({...h.original,orderId:digest('next order'),preparedId:'22222222-2222-4222-8222-222222222222',manifestHash:digest('next')});
  assert.equal((await h.read(FAL_FUNDING_PATH)).value.entries.length,1);
  const verify=()=>validatePrerenderCutaway({email:input.email,id:job.id,job,shotId:source.id},{read:h.read});
  assert.equal((await verify()).operationIdentity,input.operationIdentity);
  completed.output.url='https://v3b.fal.media/files/other.mp4'; await assert.rejects(verify());
});
