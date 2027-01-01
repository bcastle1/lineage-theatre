import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { digest } from '../api/_lib/auth.mjs';
import { FAL_MODELS, falRequestPath } from '../api/_lib/fal-client.mjs';
import { createFalProductionAdapter, falPlan, SEEDANCE_RECIPE_VERSION } from '../api/_lib/fal-production.mjs';
import { buildFilmManifest, fictionalOperatorProject, productionJobPath } from '../api/_lib/film-production.mjs';
import { planSeedanceShots } from '../api/_lib/kling-film-plan.mjs';
import { visualReferenceImages } from '../api/_lib/visual-reference-worker.mjs';
import { testSeedanceQualification } from './fixtures/seedance-qualification.mjs';

const unavailable = { code: 'VISUAL_REFERENCE_UNAVAILABLE' };
const hash = value => digest(JSON.stringify(value));
const media = process.env.LINEAGE_TEST_TRAILER_MEDIA === '1';

function fixture(bytes = Buffer.alloc(240), secondSource, { performance = false, opening = 5, closeup = false } = {}) {
  const project = fictionalOperatorProject();
  const email = 'reference@example.invalid', productionId = randomUUID();
  project.duration = 15;
  project.characters[0].name = 'Ada';
  project.characters[1].name = 'Alice';
  const twoActors = secondSource && !performance;
  const visuals = closeup ? ['Wide shot of Ada speaking at the garden gate.', 'Close-up of Ada opening the garden gate.', 'Ada steps onto the path.']
    : twoActors ? ['Ada speaks.', 'Alice waits.', 'Alice walks over to Ada.']
    : ['Ada speaks at the garden gate.', 'Ada walks along the garden path.', 'Ada looks back.'];
  const times = [0,opening,10,15].map(second=>'00:'+String(second).padStart(2,'0'));
  project.scenes = visuals.map((visual,i) => ({
    ...project.scenes[0], title:times[i]+'-'+times[i+1]+' | Garden',
    visual, characterIds:!twoActors || !i ? ['ada'] : i===1 ? ['alice'] : ['alice','ada'],
    dialogue:i===0 ? 'Ada: I will wait.' : i===2 && !secondSource ? 'Ada: Come home.' : '', narration:'',
  }));
  const manifest = planSeedanceShots(buildFilmManifest(project).manifest, {
    engineRoutingVersion:1, sceneSeparationVersion:1, shotContinuityVersion:1, visualReferenceVersion:1,
    ...(performance && { performanceContinuityVersion:1 }),
  });
  const manifestHash = hash(manifest), [first, second, third] = falPlan(manifest, 'seedance').shots;
  assert.equal(first.seconds, Math.max(opening,4));
  assert.equal(first.targetDurationMs, opening*1000);
  const target = secondSource ? third : second;
  assert.deepEqual(target.staging.references.sources.map(s => s.shotId), twoActors || closeup ? [first.id,second.id] : [first.id]);
  if (performance) assert.equal(target.staging.references.leadIn, secondSource ? second.id : first.id);
  const requestKey = id => digest([productionId, manifestHash, id].join(':'));
  const identity = digest([SEEDANCE_RECIPE_VERSION, 'seedance', requestKey(first.id)].join(':'));
  const url = 'https://v3.fal.media/' + identity + '.mp4?signature=private';
  const output = { url, sizeBytes:bytes.length, durationSeconds:first.seconds, contentType:'video/mp4' };
  const receipt = { identity, version:1, state:'completed', requestId:'fixture-transaction', inputHash:digest('input'),
    endpoint:first.endpoint, result:{ video:{ url } } };
  const job = { id:productionId, ownerHash:digest(email), mode:'customer', filmId:manifest.filmId,
    provider:{ id:'fal', model:'seedance', recipe:SEEDANCE_RECIPE_VERSION }, manifestHash, manifest,
    shots:manifest.shots.map(s => ({ id:s.id, requestKey:requestKey(s.id), status:'prepared' })) };
  Object.assign(job.shots[0], { status:'completed', providerJobId:'fal-'+identity, output });
  job.shots[secondSource ? 2 : 1].status = 'submitting';
  const input = { email, productionId, manifestHash, shotId:target.id };
  const records = new Map([[productionJobPath(email, productionId),job], [falRequestPath(identity),receipt]]);
  let secondReceipt;
  if (secondSource) {
    const key = digest([SEEDANCE_RECIPE_VERSION, 'seedance', requestKey(second.id)].join(':'));
    const other = 'https://v3.fal.media/'+key+'.mp4';
    Object.assign(job.shots[1], { status:'completed', providerJobId:'fal-'+key, output:{ ...output, url:other, sizeBytes:secondSource.length, durationSeconds:second.seconds } });
    secondReceipt = { ...receipt, identity:key, endpoint:second.endpoint,
      requestId:'fixture-second', result:{ video:{ url:other } } };
    records.set(falRequestPath(key), secondReceipt);
  }
  const read = async path => records.has(path) ? { value:structuredClone(records.get(path)) } : null;
  const requests = [];
  const fetchImpl = async (target,options) => {
    requests.push({ target, options });
    const data = target === url ? bytes : secondSource;
    return new Response(data, { headers:{ 'Content-Type':'video/mp4', 'Content-Length':String(data.length) } });
  };
  const images = options => visualReferenceImages(input, { read, fetchImpl, ...options });
  return { job, receipt, secondReceipt, input, images, requests, url, read, fetchImpl };
}

test('only the validated earlier film shot can supply a reference, never a caller URL or another order', async () => {
  const opening = fixture();
  opening.input.shotId = opening.job.shots[0].id;
  assert.deepEqual(await opening.images(), []);
  for (const alter of [
    ({input}) => input.productionId=randomUUID(),
    ({input}) => input.email='other@example.invalid',
    ({input}) => input.manifestHash=digest('other manifest'),
    ({job}) => job.ownerHash=digest('other@example.invalid'),
    ({job}) => job.manifest.shots[1].staging.references.sources[0].shotId=job.shots[2].id,
    ({job}) => job.manifest.productionPlan.visualReferenceVersion=2,
    ({job}) => job.shots[0].requestKey=digest('other order'),
    ({job}) => job.shots[0].providerJobId='fal-'+digest('other request'),
    ({job}) => job.shots[0].status='processing',
    ({job}) => job.shots[0].output.durationSeconds=4,
    ({job}) => job.shots[0].output.contentType='video/webm',
    ({job}) => job.studioInsert={ shotId:job.shots[0].id },
    ({job}) => job.prerenderCutaway={ shotId:job.shots[0].id },
    ({receipt}) => receipt.state='failed',
    ({receipt}) => receipt.identity=digest('different receipt'),
    ({receipt}) => receipt.endpoint='unrelated',
    ({receipt}) => receipt.result.video.url='https://v3.fal.media/other.mp4',
    ({job,receipt}) => job.shots[0].output.url=receipt.result.video.url='https://v3.fal.media.example.invalid/movie.mp4',
  ]) {
    const f=fixture();
    alter(f);
    await assert.rejects(f.images(), unavailable);
    assert.equal(f.requests.length,0);
  }
});

test('the lead-in must belong to this order and be the verified immediately preceding clip', async () => {
  for (const alter of [
    ({job}) => job.manifest.shots[2].staging.references.leadIn=job.shots[0].id,
    ({job}) => job.shots[1].status='processing',
    ({job}) => job.shots[1].providerJobId=job.shots[0].providerJobId,
    ({job}) => job.shots[1].requestKey=digest('other order'),
    ({job}) => job.studioInsert={ shotId:job.shots[1].id },
    ({job}) => job.prerenderCutaway={ shotId:job.shots[1].id },
    ({secondReceipt}) => secondReceipt.endpoint='unrelated',
    ({secondReceipt}) => secondReceipt.state='failed',
    ({secondReceipt,url}) => secondReceipt.result.video.url=url,
  ]) {
    const f=fixture(undefined, Buffer.alloc(240), { performance:true });
    alter(f);
    await assert.rejects(f.images(),unavailable);
    assert.equal(f.requests.length,0);
  }
});

test('guarded downloads reject changed, oversized or truncated clips and remove all temporary bytes', async t => {
  const tempRoot = await mkdtemp(join(tmpdir(),'lineage-reference-test-'));
  t.after(() => rm(tempRoot,{ recursive:true, force:true }));
  for (const [status, type, length, count] of [
    [302, 'video/mp4', 240, 240], [200, 'text/html', 240, 240],
    [200, 'video/mp4', 9000, 240], [200, 'video/mp4', 240, 239], [200, 'video/mp4', 240, 241],
    [200, 'video/mp4', 240, 240],
  ]) {
    const f = fixture();
    f.job.shots[0].output.sha256=digest('different media');
    const fetchImpl = async () => new Response(Buffer.alloc(count), { status, headers:{
      'Content-Type':type,'Content-Length':String(length) } });
    await assert.rejects(f.images({ fetchImpl,tempRoot }), e =>
      e.code===unavailable.code && !e.message.includes('private') && !e.message.includes(tempRoot));
    assert.deepEqual(await readdir(tempRoot), []);
  }
  await assert.rejects(fixture().images({ tempRoot }), unavailable);
  assert.deepEqual(await readdir(tempRoot), []);
});

async function movie(tempRoot, color, { duration = 5, transitions = [] } = {}) {
  const path = join(tempRoot,color+'.mp4');
  const filters = ["drawbox=color="+color+":t=fill:enable='between(t,2.2,2.8)'",
    ...transitions.map(([start, fill])=>"drawbox=color="+fill+":t=fill:enable='gte(t,"+start+")'")];
  await promisify(execFile)(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-nostdin','-loglevel','error','-f','lavfi','-i','color=red:s=1920x1080:d='+duration+':r=24',
    '-vf',filters.join(','),
    '-threads','2','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p',path,
  ],{ windowsHide:true });
  return readFile(path);
}

async function assertFrameColors(url, expected) {
  assert.match(url,/^data:image\/jpeg;base64,/);
  assert.ok(url.length<1_440_000);
  const jpeg=sharp(Buffer.from(url.slice(23),'base64'));
  const { format,width,height }=await jpeg.metadata();
  const rowHeight=expected.length===1 ? 720 : 540;
  assert.deepEqual([format,width,height],['jpeg',expected.length===1 ? 1280 : 960,rowHeight*expected.length]);
  for (const [i,rgb] of expected.entries()) {
    const pixel=await jpeg.clone().extract({ left:0,top:i*rowHeight,width,height:rowHeight }).resize(1,1).raw().toBuffer();
    assert.ok(rgb.every((v,j)=>Math.abs(v-pixel[j])<20), 'unexpected colour '+pixel.toString('hex')+' in row '+i);
  }
}

const red=[255,0,0], blue=[0,0,255], lime=[0,255,0], yellow=[255,255,0];

test('one clip supplies three ordered guide samples and a distinct frame just before the edited cut', { skip:!media, timeout:60_000 }, async t => {
  const tempRoot=await mkdtemp(join(tmpdir(),'lineage-reference-staged-'));
  t.after(() => rm(tempRoot,{ recursive:true, force:true }));
  // The provider footage extends past the intended five-second cut.
  const clip=await movie(tempRoot,'blue',{ duration:5.2, transitions:[[4,'yellow'],[4.7,'lime'],[4.95,'red']] });
  const f=fixture(clip,undefined,{ performance:true });
  const frames=await f.images({ tempRoot });
  assert.equal(frames.length,2);
  await assertFrameColors(frames[0],[red,blue,yellow]);
  await assertFrameColors(frames[1],[lime]);
  assert.deepEqual(await f.images({ tempRoot }),frames);
  f.input.shotId=f.job.shots[2].id;
  assert.deepEqual(await f.images({ tempRoot }),[frames[0]]);
  assert.equal(f.requests.length,1);
  assert.deepEqual(await readdir(tempRoot),['blue.mp4']);
});

test('a four-second provider minimum does not extend the samples past a three-second edit', { skip:!media, timeout:60_000 }, async t => {
  const tempRoot=await mkdtemp(join(tmpdir(),'lineage-reference-trim-'));
  t.after(() => rm(tempRoot,{ recursive:true, force:true }));
  const clip=await movie(tempRoot,'blue',{ duration:4, transitions:[[1.2,'yellow'],[2.4,'blue'],[2.7,'lime'],[3,'red']] });
  const f=fixture(clip,undefined,{ performance:true, opening:3 });
  const frames=await f.images({ tempRoot });
  assert.equal(frames.length,2);
  await assertFrameColors(frames[0],[red,yellow,blue]);
  await assertFrameColors(frames[1],[lime]);
});

test('the action continues from the adjacent clip before its fade, never from the opening guide', { skip:!media, timeout:60_000 }, async t => {
  const tempRoot=await mkdtemp(join(tmpdir(),'lineage-reference-adjacent-'));
  t.after(() => rm(tempRoot,{ recursive:true, force:true }));
  const f=fixture(await movie(tempRoot,'blue'),await movie(tempRoot,'yellow',{
    transitions:[[4.5,'lime'],[4.7,'black']],
  }),{ performance:true });
  const frames=await f.images({ tempRoot });
  assert.equal(frames.length,2);
  await assertFrameColors(frames[0],[red,blue,red]);
  await assertFrameColors(frames[1],[lime]);
  assert.equal(f.requests.length,2);
  f.secondReceipt.state='failed';
  await assert.rejects(f.images({ tempRoot }),unavailable);
  assert.equal(f.requests.length,2);
  assert.deepEqual((await readdir(tempRoot)).sort(),['blue.mp4','yellow.mp4']);
});

test('wide and close views stay in source order before the ordinary outgoing frame', { skip:!media, timeout:60_000 }, async t => {
  const tempRoot=await mkdtemp(join(tmpdir(),'lineage-reference-closeup-'));
  t.after(() => rm(tempRoot,{ recursive:true, force:true }));
  const f=fixture(await movie(tempRoot,'blue'),await movie(tempRoot,'yellow',{
    transitions:[[4.6,'lime']],
  }),{ performance:true, closeup:true });
  const frames=await f.images({ tempRoot });
  assert.equal(frames.length,3);
  await assertFrameColors(frames[0],[red,blue,red]);
  await assertFrameColors(frames[1],[red,yellow,red]);
  await assertFrameColors(frames[2],[lime]);
  assert.equal(f.requests.length,2);
});

test('a blank ending or a clip truncated before the cut cannot silently reuse the establishing shot', { skip:!media, timeout:60_000 }, async t => {
  const tempRoot=await mkdtemp(join(tmpdir(),'lineage-reference-incomplete-'));
  t.after(() => rm(tempRoot,{ recursive:true, force:true }));
  for (const clip of [await movie(tempRoot,'blue',{ transitions:[[4,'black']] }),
    await movie(tempRoot,'yellow',{ duration:4.8 })]) {
    const f=fixture(clip,undefined,{ performance:true });
    await assert.rejects(f.images({ tempRoot }),unavailable);
    assert.equal(f.requests.length,1);
  }
  assert.deepEqual((await readdir(tempRoot)).sort(),['blue.mp4','yellow.mp4']);
});

test('the worker sends the actual midpoint JPEG, revalidates cached footage and isolates films', { skip:!media, timeout:60_000 }, async t => {
  const tempRoot = await mkdtemp(join(tmpdir(),'lineage-reference-video-test-'));
  t.after(() => rm(tempRoot,{ recursive:true, force:true }));
  const bytes = await movie(tempRoot,'blue');
  const f=fixture(bytes);
  f.input.url='https://unrelated.invalid/ignore.mp4';
  f.job.shots[0].output.sha256=digest(bytes);
  const [image] = await f.images({ tempRoot });
  assert.match(image,/^data:image\/jpeg;base64,/);
  const jpeg = sharp(Buffer.from(image.slice(23),'base64'));
  const info = await jpeg.metadata();
  assert.deepEqual([info.format,info.width,info.height],['jpeg',1280,720]);
  const [red,green,blue] = await jpeg.resize(1,1).raw().toBuffer();
  assert.ok(blue>200 && red<20 && green<20);
  assert.deepEqual(await f.images({ tempRoot }), [image]);
  assert.equal(f.requests.length,1);
  const [{ target, options }] = f.requests;
  assert.equal(target,f.url);
  assert.deepEqual([options.method,options.redirect,options.credentials,options.cache],['GET','error','omit','no-store']);
  assert.equal(new Headers(options.headers).has('authorization'),false);
  const other=fixture(bytes);
  assert.deepEqual(await other.images({ tempRoot }),[image]);
  assert.equal(other.requests.length,1);
  f.receipt.state='failed';
  await assert.rejects(f.images({ tempRoot }),unavailable);
  assert.deepEqual(await readdir(tempRoot),['blue.mp4']);
});

test('two earlier roles keep the planned frame order, and changing either source blocks the entire submission', { skip:!media, timeout:60_000 }, async t => {
  const tempRoot = await mkdtemp(join(tmpdir(),'lineage-reference-pair-test-'));
  t.after(() => rm(tempRoot,{ recursive:true, force:true }));
  const f = fixture(await movie(tempRoot,'blue'),await movie(tempRoot,'lime'));
  const frames = await f.images({ tempRoot });
  assert.equal(frames.length,2);
  const colors = await Promise.all(frames.map(jpeg=>sharp(Buffer.from(jpeg.slice(23),'base64')).resize(1,1).raw().toBuffer()));
  assert.ok(colors[0][2]>200 && colors[1][1]>200);
  let count = 0;
  await assert.rejects(f.images({ tempRoot, read:async path => {
    if (path.startsWith('production/jobs/') && ++count===2) f.job.shots[1].status='failed';
    return f.read(path);
  } }),unavailable);
  assert.equal(count,2);
  assert.deepEqual((await readdir(tempRoot)).sort(),['blue.mp4','lime.mp4']);
});

async function submitActionAndDialogue(f, resolveGuides, submissions) {
  const versions={ engineRoutingVersion:1, sceneSeparationVersion:1, shotContinuityVersion:1, visualReferenceVersion:1,
    ...(f.job.manifest.productionPlan.performanceContinuityVersion===1 && { performanceContinuityVersion:1 }) };
  const health={ ...versions, ready:true, model:'seedance', recipe:SEEDANCE_RECIPE_VERSION,
    checkedAt:new Date().toISOString(), deliveryChecksVersion:1, referencePhotoVersion:1, visualChecksVersion:1,
    pacedSpeechVersion:1, stagingVersion:1, cutGroundingVersion:2 };
  const adapter=createFalProductionAdapter({ ...versions, requireWorker:true, key:'fixture',
    qualification:testSeedanceQualification(), fetchImpl:f.fetchImpl, resolveGuides,
    read:async key=>key==='production/worker-health.json'?{ value:health }:f.read(key),
    client:{
      get:async id=>id===f.receipt.identity ? f.receipt : null,
      submit:async request=>{ submissions.push(request); return { state:'queued', requestId:'fixture-queued' }; },
    },
  });
  for (const i of [1,2]) {
    const result=await adapter.submitShot({ ...f.input, manifest:f.job.manifest, shot:f.job.manifest.shots[i],
      idempotencyKey:f.job.shots[i].requestKey, authorizeSpend:async()=>true });
    assert.equal(result.status,'queued');
  }
  assert.deepEqual(submissions.map(s=>s.endpoint),[FAL_MODELS.kling45,FAL_MODELS.seedance26Text]);
}

test('Kling receives the decoded frame and Seedance uses only the matched description from it', { skip:!media, timeout:60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(),'lineage-reference-adapter-test-'));
  t.after(() => rm(root,{ recursive:true, force:true }));
  const f=fixture(await movie(root,'blue')), submissions=[];
  await submitActionAndDialogue(f,async ({frames,shotId})=>{
    assert.equal(shotId,f.job.shots[2].id);
    assert.deepEqual(frames,submissions[0].input.image_urls);
    return [{setting:'Cobalt blue backdrop',cast:[{actor:1,look:'Navy cuffs'}]}];
  },submissions);
  assert.match(submissions[0].input.image_urls[0],/^data:image\/jpeg;base64,/);
  assert.equal(submissions[1].input.image_urls,undefined);
  assert.match(submissions[1].input.prompt,/Cobalt blue backdrop/);
  assert.match(submissions[1].input.prompt,/Navy cuffs/);
  assert.equal(f.requests.length,1);
});

test('both engines use the same guide but only Kling receives the outgoing frame and neither receives the strip', { skip:!media, timeout:60_000 }, async t => {
  const root=await mkdtemp(join(tmpdir(),'lineage-reference-adapter-performance-'));
  t.after(() => rm(root,{ recursive:true, force:true }));
  const clip=await movie(root,'blue',{ transitions:[[4,'yellow'],[4.7,'lime']] });
  const f=fixture(clip,undefined,{ performance:true }), submissions=[], sheets=[];
  await submitActionAndDialogue(f,async ({frames})=>{
    assert.equal(frames.length,1);
    sheets.push(frames[0]);
    return [{setting:'Garden arch',cast:[{actor:1,look:'Navy cuffs',face:'Broad brow and rounded jaw'}]}];
  },submissions);
  assert.equal(sheets.length,2);
  assert.equal(sheets[0],sheets[1]);
  await assertFrameColors(sheets[0],[red,blue,yellow]);
  assert.equal(submissions[0].input.image_urls.length,1);
  await assertFrameColors(submissions[0].input.image_urls[0],[lime]);
  assert.equal(submissions[1].input.image_urls,undefined);
  for (const {input} of submissions) {
    assert.equal(JSON.stringify(input).includes(sheets[0]),false);
    assert.match(input.prompt,/Navy cuffs/);
    assert.match(input.prompt,/Broad brow and rounded jaw/);
  }
  assert.equal(f.requests.length,1);
});
