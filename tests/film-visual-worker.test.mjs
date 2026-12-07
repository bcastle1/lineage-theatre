import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import sharp from 'sharp';
import { digest } from '../api/_lib/auth.mjs';
import { finishingFailure } from '../api/_lib/film-finishing-diagnostics.mjs';
import { extractVisualFrame, createRemoteVisualReview, createFilmVisualReviewer } from '../scripts/review-film-visuals.mjs';
import { createWorkerAssembly } from '../scripts/production-worker.mjs';

const email = 'visual-worker@example.invalid', id = '11111111-1111-4111-8111-111111111111';
const bytes = Buffer.from('0000ftypisom00000000000000000000');
const failureReason = reason => error => { assert.deepEqual(finishingFailure(error), { stage: 'visual-review', reason }); return true; };
async function fixture() {
  const jpeg = await sharp({ create: { width: 96, height: 96, channels: 3, background: '#667788' } }).jpeg().toBuffer();
  const image = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
  const manifest = { visualContinuity: { version: 1 }, targetDurationSeconds: 30,
    shots: [0, 0, 1].map((sceneIndex, index) => ({ id: `shot-${index + 1}`, sceneIndex, targetDurationMs: 10000 })) };
  const job = { status: 'awaiting-assembly', manifest, manifestHash: digest(JSON.stringify(manifest)),
    shots: manifest.shots.map(shot => ({ id: shot.id, status: 'completed', output: { url: `https://v3.fal.media/${shot.id}.mp4`,
      contentType: 'video/mp4', sizeBytes: bytes.length, durationSeconds: 10 } })) };
  const clips = manifest.shots.map(shot => ({ shotId: shot.id, path: join(tmpdir(), `${shot.id}.mp4`) }));
  const proof = shotId => ({ version: 1, shotId, manifestHash: job.manifestHash,
    bindingHash: digest(shotId), passed: true, receiptPath: `production/visual-reviews/${digest(email)}/${id}/${digest(shotId)}.json` });
  return { jpeg, image, job, clips, proof, input: { email, id, job, clips, ffmpeg: 'fixture-ffmpeg', stillOwned: async () => true } };
}

test('frame extraction uses local-only ffmpeg protocols, fixed sampling time and bounded photographic output', async () => {
  const f = await fixture(); let called = false;
  const image = await extractVisualFrame({ path: 'C:\\fixture\\a movie.mp4', atMs: 1500, ffmpeg: 'fixture-ffmpeg',
    spawnImpl: (executable, args, options) => {
      called = true; assert.equal(executable, 'fixture-ffmpeg');
      assert.deepEqual(options, { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'ignore'] });
      assert.equal(args[args.indexOf('-ss') + 1], '1.500');
      assert.equal(args[args.indexOf('-protocol_whitelist') + 1], 'file,pipe');
      assert.equal(args[args.indexOf('-i') + 1], 'C:\\fixture\\a movie.mp4');
      assert.equal(args[args.indexOf('-frames:v') + 1], '1');
      assert.match(args[args.indexOf('-vf') + 1], /scale=768:768:force_original_aspect_ratio=decrease/);
      const child = new EventEmitter(); child.stdout = new PassThrough(); child.kill = () => assert.fail('Successful extraction must not be killed');
      queueMicrotask(() => { child.stdout.write(f.jpeg.subarray(0, 100)); child.stdout.end(f.jpeg.subarray(100)); child.emit('close', 0); });
      return child;
    } });
  assert.equal(called, true); assert.deepEqual(Buffer.from(image.split(',')[1], 'base64'), f.jpeg);
});

test('invalid frame positions, failed extraction and output limits cannot produce reviewable frames', async () => {
  for (const change of [{ atMs: -1 }, { atMs: Infinity }, { atMs: 30001 }, { atMs: 1.5 }, { path: '' }])
    await assert.rejects(extractVisualFrame({ path: 'fixture.mp4', atMs: 1000, ...change,
      spawnImpl: () => assert.fail('Do not start invalid extraction') }), failureReason('VISUAL_REVIEW_REQUIRED'));
  for (const scenario of ['short', 'oversized', 'failed', 'unavailable']) {
    let killed = 0;
    const spawnImpl = () => {
      const child = new EventEmitter(); child.stdout = new PassThrough();
      child.kill = () => { killed++; queueMicrotask(() => child.emit('close', 1)); return true; };
      queueMicrotask(() => {
        if (scenario === 'unavailable') child.emit('error', new Error('Missing executable'));
        else { child.stdout.end(Buffer.alloc(scenario === 'short' ? 99 : scenario === 'oversized' ? 250001 : 200)); child.emit('close', scenario === 'failed' ? 1 : 0); }
      });
      return child;
    };
    await assert.rejects(extractVisualFrame({ path: 'fixture.mp4', atMs: 1000, spawnImpl }), failureReason('VISUAL_REVIEW_UNAVAILABLE'));
    assert.equal(killed, scenario === 'oversized' ? 1 : 0);
  }
});

test('assembled global timestamps require an explicit bounded film window while raw clip bounds stay unchanged', async () => {
  const f = await fixture(); let calls = 0;
  const spawnImpl = (_binary, args) => {
    calls++; assert.equal(args[args.indexOf('-ss') + 1], '59.000');
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.kill = () => assert.fail('No valid extraction cancellation');
    queueMicrotask(() => { child.stdout.end(f.jpeg); child.emit('close', 0); }); return child;
  };
  await assert.rejects(extractVisualFrame({ path: 'raw.mp4', atMs: 59000, spawnImpl }), failureReason('VISUAL_REVIEW_REQUIRED'));
  assert.equal(await extractVisualFrame({ path: 'assembled.mp4', atMs: 59000, maxAtMs: 60000, spawnImpl }), f.image);
  for (const maxAtMs of [59000 - 1, 600001, NaN, '60000'])
    await assert.rejects(extractVisualFrame({ path: 'assembled.mp4', atMs: 59000, maxAtMs, spawnImpl }), failureReason('VISUAL_REVIEW_REQUIRED'));
  assert.equal(calls, 1);
});

test('worker samples every cut and compares a preceding sample only at same-scene boundaries', async () => {
  const f = await fixture(), extracts = [], requests = [];
  const work = await mkdtemp(join(tmpdir(), 'lineage-visual-test-'));
  try {
    const reviewer = createFilmVisualReviewer({ extract: async input => { extracts.push(input); return f.image; },
      review: async input => { requests.push(input); return f.proof(input.shotId); } });
    const result = await reviewer({ ...f.input, work });
    assert.equal(extracts.length, 9); assert.equal(requests.length, 3);
    for (const [index, request] of requests.entries()) {
      assert.equal(request.email, email); assert.equal(request.preparedId, id); assert.equal(request.manifestHash, f.job.manifestHash);
      assert.deepEqual(request.frames.slice(0, 3).map(frame => frame.atMs), [1500, 5000, 8500]);
      assert.ok(request.frames.slice(0, 3).every(frame => frame.shotId === f.job.manifest.shots[index].id));
      assert.equal(request.frames.length, index === 1 ? 4 : 3);
    }
    assert.deepEqual(requests[1].frames[3], requests[0].frames[2]);
    assert.equal(result.passed, true); assert.equal(result.sampling, 'three-frames-per-cut-and-same-scene-boundary');
    assert.deepEqual(result.shots, f.job.manifest.shots.map(shot => f.proof(shot.id)));
    assert.deepEqual(JSON.parse(await readFile(join(work, 'visual-review.json'), 'utf8')), result);
    assert.equal(JSON.stringify(result).includes('data:image'), false);
  } finally { if (dirname(resolve(work)) === resolve(tmpdir())) await rm(work, { recursive: true, force: true }); }
});

test('missing, swapped, mismatched or failing visual proofs stop the worker before a passing film report', async () => {
  const f = await fixture();
  for (const mutate of [proof => null, proof => ({ ...proof, version: 2 }), proof => ({ ...proof, shotId: 'wrong-shot' }),
    proof => ({ ...proof, manifestHash: 'a'.repeat(64) }), proof => ({ ...proof, bindingHash: 'not-a-hash' }),
    proof => ({ ...proof, receiptPath: null }), proof => ({ ...proof, passed: false })]) {
    let calls = 0;
    const reviewer = createFilmVisualReviewer({ extract: async () => f.image,
      review: async input => { calls++; return mutate(f.proof(input.shotId)); } });
    await assert.rejects(reviewer(f.input)); assert.equal(calls, 1);
  }
  const reviewer = createFilmVisualReviewer({ extract: () => assert.fail('Do not extract wrong clip'), review: () => assert.fail('Do not review wrong clip') });
  await assert.rejects(reviewer({ ...f.input, clips: [...f.clips].reverse() }), failureReason('VISUAL_REVIEW_REQUIRED'));
});

test('an approved evidence target uses expanded samples while retaining the original boundary frame and normal other shots', async () => {
  const f = await fixture(), requests = [], extracted = [];
  f.job.visualEvidenceRecovery = { version: 1, policy: 'expanded-visual-evidence-v3', shotId: f.job.manifest.shots[0].id };
  const reviewer = createFilmVisualReviewer({ extract: async input => { extracted.push(input.atMs); return f.image; },
    review: async input => { requests.push(input); return f.proof(input.shotId); } });
  const result = await reviewer(f.input);
  assert.deepEqual(requests[0].frames.map(frame => frame.atMs), [500, 1500, 2500, 3500, 5000, 6500, 7500, 8500, 9500]);
  assert.deepEqual(requests[1].frames.map(frame => frame.atMs), [1500, 5000, 8500, 8500]);
  assert.deepEqual(requests[1].frames[3], requests[0].frames[7]);
  assert.deepEqual(requests[2].frames.map(frame => frame.atMs), [1500, 5000, 8500]);
  assert.equal(extracted.length, 15);
  assert.equal(result.sampling, 'expanded-evidence-and-same-scene-boundary');
});

test('insufficient evidence stays a distinct attention diagnostic and cannot produce a passing film report', async () => {
  const f = await fixture(); let calls = 0;
  const reviewer = createFilmVisualReviewer({ extract: async () => f.image,
    review: async input => { calls++; return { ...f.proof(input.shotId), passed: false, failureReason: 'VISUAL_EVIDENCE_INSUFFICIENT' }; } });
  await assert.rejects(reviewer(f.input), failureReason('VISUAL_EVIDENCE_INSUFFICIENT'));
  assert.equal(calls, 1);
  const mismatch = createFilmVisualReviewer({ extract: async () => f.image,
    review: async input => ({ ...f.proof(input.shotId), passed: false, failureReason: 'untrusted-upstream-detail' }) });
  await assert.rejects(mismatch(f.input), failureReason('VISUAL_CONTINUITY_MISMATCH'));
});

test('the leased studio review collects all twelve originals, preserving the original refusal and exact prior-location samples', async()=>{
  const f=await fixture(), shots=Array.from({length:12},(_,i)=>({
    id:'shot-'+String(i+1).padStart(3,'0'),sceneIndex:Math.floor(i/2),targetDurationMs:5000,dialogue:'',narration:'',
    staging:{transition:i===5?'scripted-cut':'same-scene',speechMode:'none'}
  }));
  const manifest={...f.job.manifest,productionPlan:{provider:'seedance',pacingVersion:1,stagingVersion:1},shots};
  const job={...f.job,mode:'customer',manifest,manifestHash:digest(JSON.stringify(manifest))};
  const clips=shots.map(shot=>({shotId:shot.id,path:shot.id}));
  const cached=new Map(), calls=[], charged=[];
  const review=async input=>{
    calls.push(input);
    if (!cached.has(input.shotId)) {
      charged.push(input.shotId);
      cached.set(input.shotId,{...f.proof(input.shotId),manifestHash:job.manifestHash,
        ...(input.shotId==='shot-006'?{passed:false,failureReason:'VISUAL_CONTINUITY_MISMATCH'}:{})});
    }
    return cached.get(input.shotId);
  };
  const reviewer=createFilmVisualReviewer({extract:async({path,atMs})=>path+':'+atMs,review});
  const options={...f.input,job,clips,reviewRemainingOriginals:true}, firstErr=error=>error.reviewProof?.shotId==='shot-006';
  await assert.rejects(reviewer(options),firstErr);
  assert.deepEqual(charged,shots.map(s=>s.id));
  const original=calls.find(c=>c.shotId==='shot-006');
  assert.equal(original.frames.length,4); assert.equal(original.frames[3].shotId,'shot-005');
  calls.length=0;
  await assert.rejects(reviewer({...options,continuitySelectionShotId:'shot-006'}),firstErr);
  assert.equal(charged.length,12);
  const advised=calls.filter(c=>c.continuitySelection===true);
  assert.equal(advised.length,1);assert.equal(advised[0].frames.length,10);
  assert.deepEqual([1,4,7,9].map(i=>advised[0].frames[i]),original.frames);

  const late=cached.get('shot-010');cached.set('shot-010',{...late,passed:false,failureReason:'VISUAL_EVIDENCE_INSUFFICIENT'});
  calls.length=0;
  await assert.rejects(reviewer(options),error=>!error.reviewProof && failureReason('VISUAL_CONTINUITY_MISMATCH')(error));
  assert.equal(calls.at(-1).shotId,'shot-012');

  const seen=[], interrupted=createFilmVisualReviewer({extract:async()=>f.image,review:async input=>{
    seen.push(input.shotId); if(input.shotId==='shot-007') throw Error('Unknown remote outcome');
    return cached.get(input.shotId);
  }});
  await assert.rejects(interrupted(options),/Unknown remote outcome/);
  assert.equal(seen.at(-1),'shot-007');
});

test('editorial recovery samples every retained cut densely and preserves the explicit revision only on its target proof', async () => {
  const f = await fixture(), requests = [];
  f.job.visualEvidenceRecovery = { version: 1, policy: 'expanded-visual-evidence-v3', shotId: f.job.manifest.shots[0].id };
  f.job.visualEditorialRecovery = { version: 1, policy: 'visual-editorial-recovery-v4', shotId: f.job.manifest.shots[0].id };
  const editorialRevision = { version: 1, shotId: f.job.manifest.shots[0].id,
    originalAction: 'At the last letter she lifts her finger; they exchange a smile.',
    revisedAction: 'After the writing, they exchange a smile.', effectiveVisual: 'A fictional writer finishes writing and smiles.',
    grantHash: digest('fictional editorial grant') };
  const reviewer = createFilmVisualReviewer({ extract: async () => f.image,
    review: async input => { requests.push(input); return { ...f.proof(input.shotId),
      ...(input.shotId === editorialRevision.shotId ? { editorialRevision } : {}) }; } });
  const result = await reviewer(f.input);
  assert.deepEqual(requests.map(request => request.frames.length), [9, 10, 9]);
  assert.deepEqual(requests[1].frames[9], requests[0].frames[7]);
  assert.deepEqual(result.shots[0].editorialRevision, editorialRevision);
  assert.ok(result.shots.slice(1).every(proof => !Object.hasOwn(proof, 'editorialRevision')));
  assert.equal(result.sampling, 'editorial-expanded-evidence-and-same-scene-boundary');
});

test('assembled ending samples use final-film global times and final same-scene boundary while retained proofs use raw clips', async () => {
  const f = await fixture(), extracts = [], requests = [];
  f.job.visualEditorialRecovery = { policy: 'visual-editorial-recovery-v4', shotId: f.job.manifest.shots[0].id };
  f.job.assembledVisualReviewRecovery = { policy: 'assembled-ending-review-v6', shotId: f.job.manifest.shots[2].id };
  f.job.manifest.targetDurationSeconds = 60;
  f.job.manifest.shots.forEach((shot, index) => { shot.startMs = index * 20000; shot.targetDurationMs = 20000; shot.sceneIndex = index === 0 ? 0 : 1; });
  const assembled = { path: 'completed-film.mp4', sha256: digest('fictional assembled film'), sizeBytes: 1024, durationSeconds: 60 };
  const metadata = { sha256: assembled.sha256, sizeBytes: assembled.sizeBytes, durationSeconds: assembled.durationSeconds };
  const reviewer = createFilmVisualReviewer({ extract: async input => { extracts.push(input); return f.image; },
    review: async input => { requests.push(input); return { ...f.proof(input.shotId),
      ...(input.assembledArtifact ? { reviewVersion: 6, assembledArtifact: input.assembledArtifact } : {}) }; } });
  const result = await reviewer({ ...f.input, assembled });
  assert.deepEqual(requests.slice(0, 2).map(request => request.frames.map(frame => frame.atMs)),
    Array.from({ length: 2 }, () => [1000, 3000, 5000, 7000, 10000, 13000, 15000, 17000, 19000]));
  assert.ok(requests.slice(0, 2).every(request => !Object.hasOwn(request, 'assembledArtifact')));
  assert.deepEqual(requests[2].frames.map(frame => frame.atMs), [41000, 43000, 45000, 47000, 50000, 53000, 55000, 57000, 59000, 37000]);
  assert.deepEqual(requests[2].assembledArtifact, metadata);
  assert.ok(extracts.slice(0, 18).every(value => value.path !== assembled.path && value.maxAtMs === undefined));
  assert.ok(extracts.slice(18).every(value => value.path === assembled.path && value.maxAtMs === 60000));
  assert.equal(result.sampling, 'assembled-ending-and-retained-scene-evidence');
});

test('an assembled-ending review requires final bytes metadata and rejects a proof for another artifact', async () => {
  const f = await fixture();
  f.job.assembledVisualReviewRecovery = { policy: 'assembled-ending-review-v6', shotId: f.job.manifest.shots[0].id };
  f.job.manifest.shots[0].startMs = 0;
  const assembled = { path: 'completed-film.mp4', sha256: digest('fictional film'), sizeBytes: 1024, durationSeconds: 30 };
  const noRead = createFilmVisualReviewer({ extract: () => assert.fail('Missing final artifact cannot be sampled') });
  for (const change of [undefined, { ...assembled, sha256: 'invalid' }, { ...assembled, sizeBytes: 0 }, { ...assembled, durationSeconds: 31.1 }])
    await assert.rejects(noRead({ ...f.input, assembled: change }), failureReason('VISUAL_REVIEW_REQUIRED'));
  const mismatch = createFilmVisualReviewer({ extract: async () => f.image,
    review: async input => ({ ...f.proof(input.shotId), reviewVersion: 6,
      assembledArtifact: { ...input.assembledArtifact, sha256: digest('another film') } }) });
  await assert.rejects(mismatch({ ...f.input, assembled }), failureReason('VISUAL_REVIEW_REQUIRED'));
});

test('lost worker ownership before extraction or after model review prevents a passing report', async () => {
  const f = await fixture();
  const initial = createFilmVisualReviewer({ extract: () => assert.fail('No extraction without lease'), review: () => assert.fail('No inference without lease') });
  await assert.rejects(initial({ ...f.input, stillOwned: async () => false }), failureReason('WORKER_CLAIM_EXPIRED'));
  let owned = true, requests = 0;
  const during = createFilmVisualReviewer({ extract: async () => f.image,
    review: async input => { requests++; owned = false; return f.proof(input.shotId); } });
  await assert.rejects(during({ ...f.input, stillOwned: async () => owned }), failureReason('WORKER_CLAIM_EXPIRED'));
  assert.equal(requests, 1);
});

test('the reviewer samples the edited clip and same-scene boundary and returns only a canonical failed receipt to the queue', async () => {
  const f = await fixture();
  f.job.manifest.productionPlan = { provider:'seedance' };
  f.job.manifestHash = digest(JSON.stringify(f.job.manifest));
  const policy = 'studio-continuity-still-v1', shotId = f.job.manifest.shots[0].id;
  f.job.studioReviewEdit = {policy, shotId};
  const studioEditArtifact = {policy,shotId,sha256:digest('edited'),sourceSha256:digest('original')};
  const input = {...f.input, studioEditArtifact};
  let calls = 0, activeDecoders = 0, firstPending = false, releaseFirst;
  const first = new Promise(resolve => { releaseFirst = resolve; });
  const reviewer = createFilmVisualReviewer({extract: async ({path}) => {
    assert.equal(++activeDecoders, 1);
    await Promise.resolve();
    if (path === f.clips[1].path && firstPending) releaseFirst();
    activeDecoders--; return f.image;
  }, review: async body => {
    const n = calls++;
    if (n === 0) { firstPending = true; await first; firstPending = false; }
    assert.deepEqual(body.studioEditArtifact, n < 2 ? studioEditArtifact : undefined);
    if (n === 1) assert.deepEqual(body.frames.at(-1), {shotId, atMs:8500, dataUrl:f.image});
    const proof = f.proof(body.shotId);
    return n < 2 ? {...proof,reviewVersion:7,studioEditArtifact} : {...proof,passed:false,failureReason:'VISUAL_CONTINUITY_MISMATCH'};
  } });
  await assert.rejects(reviewer(input), error => {
    const expected = f.proof(f.job.manifest.shots[2].id);
    assert.deepEqual(error.reviewProof, { version:1, passed:false, manifestHash:f.job.manifestHash, shotId:expected.shotId,
      bindingHash:expected.bindingHash,receiptPath:expected.receiptPath });
    return true;
  });
  assert.equal(calls,3);
  const noProof = createFilmVisualReviewer({extract:async () => f.image, review:async ({shotId}) => ({...f.proof(shotId),passed:false,
    reviewVersion:7,studioEditArtifact,receiptPath:'production/another-job/private.json'})});
  await assert.rejects(noProof(input), error => error.reviewProof === undefined);
});

test('ownership lost during extraction is rechecked before requesting paid visual inference', async () => {
  const f = await fixture(); let owned = true, requests = 0;
  const reviewer = createFilmVisualReviewer({ extract: async () => { owned = false; return f.image; },
    review: async input => { requests++; return f.proof(input.shotId); } });
  await assert.rejects(reviewer({ ...f.input, stillOwned: async () => owned }), failureReason('WORKER_CLAIM_EXPIRED'));
  assert.equal(requests, 0);
});

test('remote visual review uses the authenticated fixed worker endpoint and bounded responses', async () => {
  const f = await fixture(), input = { email, preparedId: id, manifestHash: f.job.manifestHash, shotId: 'shot-1', frames: [] };
  let calls = 0;
  const review = createRemoteVisualReview({ env: { LINEAGE_WORKER_SECRET: 'a'.repeat(64) }, fetchImpl: async (url, options) => {
    calls++; assert.equal(url, 'https://lineagetheater.com/api/production-worker'); assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit'); assert.equal(options.cache, 'no-store'); assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, `Bearer ${'a'.repeat(64)}`);
    assert.deepEqual(JSON.parse(options.body), { action: 'review-film-visuals', workerProtocol: 2, ...input });
    return new Response(JSON.stringify(f.proof(input.shotId)));
  } });
  assert.deepEqual(await review(input), f.proof('shot-1')); assert.equal(calls, 1);
  await assert.rejects(createRemoteVisualReview({ env: {}, fetchImpl: () => assert.fail('Missing secret') })(input), failureReason('VISUAL_REVIEW_UNAVAILABLE'));
  for (const response of [() => new Response('{}', { status: 503 }), () => new Response(' '.repeat(4097)), () => new Response('{malformed')])
    await assert.rejects(createRemoteVisualReview({ env: { LINEAGE_WORKER_SECRET: 'a'.repeat(64) }, fetchImpl: async () => response() })(input));
});

test('worker preserves fixed authorization, validation and uncertainty failures without retaining server detail', async () => {
  for (const code of ['VISUAL_REVIEW_AUTH_REQUIRED', 'VISUAL_REVIEW_INVALID', 'VISUAL_REVIEW_UNCERTAIN']) {
    const review = createRemoteVisualReview({ env: { LINEAGE_WORKER_SECRET: 'a'.repeat(64) },
      fetchImpl: async () => new Response(JSON.stringify({ code, detail: 'private-provider-url' }), { status: 409 }) });
    await assert.rejects(review({}), error => {
      assert.deepEqual(finishingFailure(error), { stage: 'visual-review', reason: code });
      assert.doesNotMatch(JSON.stringify(finishingFailure(error)), /private-provider-url/);
      return true;
    });
  }
  const review = createRemoteVisualReview({ env: { LINEAGE_WORKER_SECRET: 'a'.repeat(64) },
    fetchImpl: async () => new Response(JSON.stringify({ code: 'private-provider-url' }), { status: 409 }) });
  await assert.rejects(review({}), failureReason('VISUAL_REVIEW_UNAVAILABLE'));
});

test('the assembly worker never assembles or publishes new films without a passing visual review', async () => {
  const f = await fixture(), root = await mkdtemp(join(tmpdir(), 'lineage-visual-gate-test-'));
  try {
    for (const reviewVisuals of [async () => null, async () => ({ passed: false }), async () => { throw new Error('Visual evidence unavailable'); }]) {
      const assemble = createWorkerAssembly({ tempRoot: root, adapter: { available: true, outputHosts: ['v3.fal.media'] },
        fetchImpl: async () => new Response(bytes, { headers: { 'content-type': 'video/mp4', 'content-length': String(bytes.length) } }),
        reviewVisuals, assemble: () => assert.fail('Do not assemble before visual verification'), putBlob: () => assert.fail('Do not publish unreviewed film') });
      await assert.rejects(assemble({ email, id, job: f.job, stillOwned: async () => true }));
      assert.deepEqual(await readdir(root), []);
    }
  } finally { if (dirname(resolve(root)) === resolve(tmpdir())) await rm(root, { recursive: true, force: true }); }
});

test('legacy films retain their existing assembly workflow without new samples or inference', async () => {
  const f = await fixture(); delete f.job.manifest.visualContinuity;
  assert.equal(await createFilmVisualReviewer({ extract: () => assert.fail('Legacy film needs no extraction'),
    review: () => assert.fail('Legacy film needs no new inference') })(f.input), null);
});
