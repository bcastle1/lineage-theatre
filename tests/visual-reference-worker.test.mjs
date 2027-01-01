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

function fixture(bytes = Buffer.alloc(240), secondSource) {
  const project = fictionalOperatorProject();
  const email = 'reference@example.invalid', productionId = randomUUID();
  project.duration = 15;
  project.characters[0].name = 'Ada';
  project.characters[1].name = 'Alice';
  const visuals = secondSource ? ['Ada speaks.', 'Alice waits.', 'Alice walks over to Ada.']
    : ['Ada speaks at the garden gate.', 'Ada walks along the garden path.', 'Ada looks back.'];
  project.scenes = visuals.map((visual,i) => ({
    ...project.scenes[0], title:'00:'+String(i*5).padStart(2,'0')+'-00:'+String(i*5+5).padStart(2,'0')+' | Garden',
    visual, characterIds:!secondSource || !i ? ['ada'] : i===1 ? ['alice'] : ['alice','ada'],
    dialogue:i===0 ? 'Ada: I will wait.' : i===2 && !secondSource ? 'Ada: Come home.' : '', narration:'',
  }));
  const manifest = planSeedanceShots(buildFilmManifest(project).manifest, {
    engineRoutingVersion:1, sceneSeparationVersion:1, shotContinuityVersion:1, visualReferenceVersion:1,
  });
  const manifestHash = hash(manifest), [first, second, third] = falPlan(manifest, 'seedance').shots;
  assert.equal(first.seconds, 5);
  const target = secondSource ? third : second;
  assert.deepEqual(target.staging.references.sources.map(s => s.shotId), secondSource ? [first.id,second.id] : [first.id]);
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
  if (secondSource) {
    const key = digest([SEEDANCE_RECIPE_VERSION, 'seedance', requestKey(second.id)].join(':'));
    const other = 'https://v3.fal.media/'+key+'.mp4';
    Object.assign(job.shots[1], { status:'completed', providerJobId:'fal-'+key, output:{ ...output, url:other, sizeBytes:secondSource.length } });
    records.set(falRequestPath(key), { ...receipt, identity:key, endpoint:second.endpoint,
      requestId:'fixture-second', result:{ video:{ url:other } } });
  }
  const read = async path => records.has(path) ? { value:structuredClone(records.get(path)) } : null;
  const requests = [];
  const fetchImpl = async (target,options) => {
    requests.push({ target, options });
    const data = target === url ? bytes : secondSource;
    return new Response(data, { headers:{ 'Content-Type':'video/mp4', 'Content-Length':String(data.length) } });
  };
  const images = options => visualReferenceImages(input, { read, fetchImpl, ...options });
  return { job, receipt, input, images, requests, url, read, fetchImpl };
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

async function movie(tempRoot, color) {
  const path = join(tempRoot,color+'.mp4');
  await promisify(execFile)(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-nostdin','-loglevel','error','-f','lavfi','-i','color=red:s=1920x1080:d=5:r=24',
    '-vf',"drawbox=color="+color+":t=fill:enable='between(t,2.2,2.8)'",
    '-threads','2','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p',path,
  ],{ windowsHide:true });
  return readFile(path);
}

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

test('Kling receives the decoded frame and Seedance uses only the matched description from it', { skip:!media, timeout:60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(),'lineage-reference-adapter-test-'));
  t.after(() => rm(root,{ recursive:true, force:true }));
  const f=fixture(await movie(root,'blue')), submissions=[];
  const versions={ engineRoutingVersion:1, sceneSeparationVersion:1, shotContinuityVersion:1, visualReferenceVersion:1 };
  const health={ ...versions, ready:true, model:'seedance', recipe:SEEDANCE_RECIPE_VERSION,
    checkedAt:new Date().toISOString(), deliveryChecksVersion:1, referencePhotoVersion:1, visualChecksVersion:1,
    pacedSpeechVersion:1, stagingVersion:1, cutGroundingVersion:2 };
  const adapter=createFalProductionAdapter({ ...versions, requireWorker:true, key:'fixture',
    qualification:testSeedanceQualification(), fetchImpl:f.fetchImpl,
    resolveGuides:async ({frames,shotId})=>{
      assert.equal(shotId,f.job.shots[2].id);
      assert.deepEqual(frames,submissions[0].input.image_urls);
      return [{setting:'Cobalt blue backdrop',cast:[{actor:1,look:'Navy cuffs'}]}];
    },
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
  assert.match(submissions[0].input.image_urls[0],/^data:image\/jpeg;base64,/);
  assert.equal(submissions[1].input.image_urls,undefined);
  assert.match(submissions[1].input.prompt,/Cobalt blue backdrop/);
  assert.match(submissions[1].input.prompt,/Navy cuffs/);
  assert.equal(f.requests.length,1);
});
