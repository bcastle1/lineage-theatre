import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { verifyPacedFilmSoundtrack } from '../scripts/paced-film-speech.mjs';
import { verifiedPacedSpeechReceipt } from '../api/_lib/paced-speech-receipt.mjs';
import { assembleFilm } from '../scripts/assemble-film.mjs';
import { applyStudioReviewEdit, studioEditFileHash } from '../scripts/apply-studio-review-edit.mjs';
import { extractVisualFrame } from '../scripts/review-film-visuals.mjs';
import { visualSampleTimes } from '../api/_lib/film-visual-review.mjs';
import { validateStoredProductionMedia } from '../api/_lib/production-media.mjs';
import { createFilmPreRenderService, preRenderPath, PRERENDER_FLOW, preRenderPresentation } from '../api/_lib/film-prerender.mjs';
import { userPath } from '../api/_lib/auth.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const manifest = { version: 1, targetDurationSeconds: 15, productionPlan: { provider: 'seedance', pacingVersion: 1 },
  screenplay: { characters: [{ id: 'alex', name: 'Alex', description: 'A man planting vegetables.' }] },
  sound: { musicRequested: false }, shots: [
    { id: 'shot-1', startMs: 0, targetDurationMs: 5000, characterIds: [], narration: 'The garden is green.', dialogue: '' },
    { id: 'shot-2', startMs: 5000, targetDurationMs: 5000, characterIds: ['alex'], narration: '', dialogue: 'Alex: Look at the sky.' },
    { id: 'shot-3', startMs: 10000, targetDurationMs: 5000, characterIds: [], narration: '', dialogue: '' }] };
const manifestHash = hash(JSON.stringify(manifest));
const heard = ['The garden is green.', 'Look at the sky.', ''];
async function fixture(t) {
  const work = await mkdtemp(join(tmpdir(), 'paced-speech-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const outputPath = join(work, 'film.mp4'), bytes = Buffer.from('synthetic-film-bytes');
  await writeFile(outputPath, bytes);
  return { manifest, manifestHash, ffmpeg: 'ffmpeg', stillOwned: async () => true, outputPath, work,
    report: { manifestHash, sizeBytes: bytes.length, sha256: hash(bytes), width: 320, height: 180, frameRate: 24 } };
}

test('checks the native script per cut, removes cast labels, rejects old or foreign evidence', async t => {
  const args = await fixture(t);
  const result = await verifyPacedFilmSoundtrack(args, { transcribe: async () => heard, build: () => assert.fail('unexpected synthesis') });
  assert.equal(result.audioReview.source, 'seedance-native');
  assert.deepEqual(result.audioReview.cuts.map(cut => cut.wordCount), [4, 4, 0]);
  assert.equal(verifiedPacedSpeechReceipt(result, manifest), true);
  assert.equal(verifiedPacedSpeechReceipt({ ...result, sha256: hash('other') }, manifest), false);
  assert.equal(verifiedPacedSpeechReceipt({ ...result, audioReview: { passed: true, source: 'seedance-native',
    verification: 'audio-decode-and-duration', transcriptVerified: false } }, manifest), false);
  assert.equal(verifiedPacedSpeechReceipt(result, { ...manifest, productionPlan: { provider: 'seedance' } }), false);
  assert.equal(verifiedPacedSpeechReceipt(result, { ...manifest, shots: [...manifest.shots].reverse() }), false);
});

test('missing words, repetitions, wrong speaker labels, and invented speech on silent cuts each trigger only one repair and fail closed on remaining mismatch', async t => {
  for (const wrong of [['The garden.', heard[1], ''], ['The garden is green. Green.', heard[1], ''],
    [heard[0], 'Alex: Look at the sky.', ''], [heard[0], heard[1], 'Hello.']]) {
    const args = await fixture(t);
    let builds = 0, reviews = 0;
    await assert.rejects(verifyPacedFilmSoundtrack(args, { transcribe: async (_,__,{model,indices}) => {
      if (model === 'small.en') reviews++; return indices.map(i => wrong[i]);
    },
      build: async () => { builds++; return { path: args.outputPath }; }, inspect: async () => args.report }),
    error => error.code === 'FILM_SPEECH_REVIEW_REQUIRED');
    assert.equal(builds, 1); assert.equal(reviews, 2);
  }
});

test('a second unprompted reading is restricted to disputed speaking cuts and can avoid dubbing', async t => {
  const args = await fixture(t), calls = [];
  const result = await verifyPacedFilmSoundtrack(args, {
    transcribe: async (_,__,{model,indices}) => { calls.push([model,indices]);
      return model === 'small.en' ? ['The garden is grain.', heard[1], null] : [heard[0]]; },
    build: () => assert.fail('the stronger reader confirmed every word') });
  assert.deepEqual(calls, [['small.en',[0,1,2]],['medium.en',[0]]]);
  assert.equal(result.audioReview.source, 'seedance-native');
  assert.equal(result.audioReview.cuts[0].model,'medium.en');
});

test('a local edit accepts only aligned exact name pronunciations from both recognizers', async t => {
  const args = await fixture(t), saved = structuredClone(manifest);
  saved.ancestor = 'Gail'; saved.shots[0].narration = 'Gail kept a garden.';
  const mh = hash(JSON.stringify(saved)), path = join(args.work, 'locally-authored.mp4');
  const data = Buffer.from('unrelated synthetic locally-authored bytes'); await writeFile(path,data);
  const final = { ...args.report, sha256: hash(data), sizeBytes: data.length };
  const code = hash('synthetic proof'), repair = { attempts: 1, provenanceSha256: code, voiceAssignmentsSha256: code, videoStreamSha256: code };
  const built = await verifyPacedFilmSoundtrack({ ...args, manifest: saved, manifestHash: mh, report:{...args.report,manifestHash:mh} }, {
    build: async () => ({ path,repair }), inspect: async () => final,
    transcribe: async (source,_,{model}) => model === 'medium.en' ? ['Gale kept a garden.']
      : [source === path ? 'Gale kept a garden.' : null, heard[1], null],
    compare: async pairs => { assert.deepEqual(pairs,[{expected:'gail',recognized:'gale'}]);
      return [{ method: 'cmudict-exact', phonemeHash: code, evidenceHash: code }]; } });
  assert.equal(verifiedPacedSpeechReceipt(built,saved),true);
  assert.equal(built.audioReview.cuts[0].model, 'small.en+medium.en-name-proof');
  const malformed = structuredClone(built); malformed.audioReview.cuts[0].nameEvidence[0].index=1;
  assert.equal(verifiedPacedSpeechReceipt(malformed,saved),false);
});

test('recognizer infrastructure failures and loss of worker ownership never authorize synthesis', async t => {
  const args = await fixture(t);
  for (const transcribe of [async () => null, async () => [heard[0]], async () => { throw Error('transient offline recognizer error'); }]) {
    await assert.rejects(verifyPacedFilmSoundtrack(args, { transcribe, build: () => assert.fail() }),
      { code: 'SPEECH_RECOGNITION_FAILED' });
  }
  await assert.rejects(verifyPacedFilmSoundtrack({ ...args, stillOwned: async () => false }, { transcribe: () => assert.fail() }));
});

test('web checkout and private media require the exact final script receipt for a paced film', async t => {
  const args = await fixture(t);
  const result = await verifyPacedFilmSoundtrack(args, { transcribe: async () => heard });
  const email = 'viewer@example.invalid', id = '12345678-1234-5678-9876-123456789012';
  const grantId = hash('prerender:' + email + ':' + manifestHash);
  const grant = { version: 1, kind: PRERENDER_FLOW, id: grantId, preparedId: id, filmId: id, ownerHash: hash(email),
    manifestHash, orderId: hash(email + ':production:' + manifestHash), fundingId: hash('prerender-funding:' + grantId),
    quoteId: hash('fixture quote'), model: 'seedance', recipe: 'fixture-v1', quoteReference: 'fixture',
    maximumCostCents: 100, providerCostCents: 100, amountCents: 150, markupCents: 50, pricingRevision: 1,
    createdAt: '2026-01-01T00:00:00Z' };
  const actor = { email, role: 'customer', status: 'active', approvedAt: grant.createdAt, approvedBy: 'owner@example.invalid' };
  const read = async path => path === preRenderPath(email, id) ? { value: grant } : path === userPath(email) ? { value: actor } : null;
  const job = { id, ownerHash: hash(email), filmId: id, status: 'completed', mode: 'customer', manifest, manifestHash,
    provider: { id: 'fal', model: 'seedance', recipe: 'fixture-v1' }, authorization: { environment: 'production',
      manifestHash, budgetCents: 100, quoteReference: 'fixture' }, media: { sha256: result.sha256, sizeBytes: result.sizeBytes,
      durationSeconds: 15, contentType: 'video/mp4', pathname: 'production/media/' + hash(email) + '/' + id + '/' + result.sha256 + '.mp4' } };
  const service = createFilmPreRenderService({ read, env: { QUICKBOOKS_ENVIRONMENT: 'production' },
    film: { getPrepared: async () => job }, headBlob: async () => ({ ...job.media, size: job.media.sizeBytes }) });
  for (const wrong of [undefined, { passed: true, transcriptVerified: false }, { ...result.audioReview, artifactSha256: hash('old file') },
    { ...result.audioReview, cuts: result.audioReview.cuts.slice(1) }]) {
    job.audioReview = wrong;
    assert.throws(() => validateStoredProductionMedia(job, email));
    await assert.rejects(service.purchaseQuote({ email, preparedId: id }), { code: 'FILM_NOT_READY_FOR_PAYMENT' });
    assert.equal((await preRenderPresentation({ email, id, job, read })).purchaseReady, false);
  }
  job.audioReview = result.audioReview;
  assert.equal(validateStoredProductionMedia(job, email).sha256, result.sha256);
  assert.equal((await service.purchaseQuote({ email, preparedId: id })).artifactSha256, result.sha256);
  assert.equal((await preRenderPresentation({ email, id, job, read })).purchaseReady, true);
});

test('offline worker models synthesize a missing narrator and character, recheck encoded AAC and preserve exact H.264', {
  skip: process.env.LINEAGE_TEST_PACED_SPEECH !== '1', timeout: 12 * 60_000 }, async t => {
  const args = await fixture(t);
  const source = join(args.work, 'silent-source.mp4');
  await promisify(execFile)('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=1920x1080:r=12:d=5',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '5', '-vf', "drawbox=color=blue:t=fill:enable='gte(t,2)'",
    '-c:v', 'libx264', '-threads:v', '2', '-preset', 'ultrafast', '-c:a', 'aac', '-n', source]);
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const output = { sha256: await studioEditFileHash(source), contentType: 'video/mp4' };
  const frames = [];
  const times = visualSampleTimes(manifest.shots[0]);
  for (const atMs of times) {
    const jpeg = await extractVisualFrame({ path: source, atMs, ffmpeg });
    frames.push(hash(Buffer.from(jpeg.split(',')[1], 'base64')));
  }
  const job = { manifest, shots: manifest.shots.map(shot => ({ id: shot.id, output })),
    studioReviewEdit: { policy: 'studio-continuity-motion-v1', shotId: manifest.shots[0].id, sampleIndex: 1,
      sourceFrameHashes: frames, sourceFrameHash: frames[1], sampleAtMs: times[1], sourceOutputHash: hash(JSON.stringify(output)) } };
  const edited = await applyStudioReviewEdit({ job, clips: manifest.shots.map(shot => ({ shotId: shot.id, path: source })),
    work: args.work, ffmpeg });
  await rm(args.outputPath);
  args.report = await assembleFilm({ manifest, manifestHash, clips: edited.clips, outputPath: args.outputPath, ffmpeg });
  const repaired = await verifyPacedFilmSoundtrack(args);
  assert.equal(edited.studioEditArtifact.sourceSha256, await studioEditFileHash(source));
  assert.equal(edited.studioEditArtifact.sha256, await studioEditFileHash(edited.clips[0].path));
  assert.equal(repaired.audioReview.source, 'local-authored');
  assert.equal(repaired.audioReview.repair.attempts, 1);
  assert.equal(repaired.audioReview.providerGenerationCalls, 0);
  assert.equal(repaired.audioReview.artifactSha256, hash(await readFile(args.outputPath)));
  assert.equal(verifiedPacedSpeechReceipt(repaired, manifest), true);
  const rechecked = await verifyPacedFilmSoundtrack({ ...args, report: repaired }, { build: () => assert.fail('repaired soundtrack changed') });
  assert.equal(rechecked.audioReview.source, 'seedance-native');
  assert.equal(rechecked.sha256, repaired.sha256);
});
