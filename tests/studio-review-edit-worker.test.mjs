import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkerAssembly } from '../scripts/production-worker.mjs';
import { bindStudioEditArtifact, verifyStudioEditArtifact } from '../api/_lib/studio-review-edit-artifact.mjs';
import { digest } from '../api/_lib/auth.mjs';

const email = 'studio-worker@example.invalid', id = '11111111-1111-4111-8111-111111111111';
const original = Buffer.from('0000ftypisom00000000000000000000'), corrected = Buffer.from('0000ftypisom11111111111111111111');
const policy = 'studio-continuity-still-v1';

function setup(root) {
  const manifest = { productionPlan: { provider: 'seedance' }, visualContinuity: { version: 1 }, targetDurationSeconds: 10,
    shots: ['first', 'second'].map(id => ({ id, targetDurationMs: 5000 })) };
  const job = { id, manifest, manifestHash: digest(JSON.stringify(manifest)), ownerHash: digest(email), status: 'awaiting-assembly',
    shots: manifest.shots.map(({ id }) => ({ id, status: 'completed', output: { url: `https://media.example.invalid/${id}.mp4`,
      contentType: 'video/mp4', durationSeconds: 5, sizeBytes: original.length } })) };
  const edited = { ...job, studioReviewEdit: { version: 1, policy, preparedId: id, manifestHash: job.manifestHash, ownerHash: job.ownerHash,
    shotId: 'first', sourceOutputHash: digest(JSON.stringify(job.shots[0].output)) } };
  const artifact = { sha256: digest(corrected), sourceSha256: digest(original), policy, shotId: 'first' };
  const db = new Map(), events = [];
  let originalClips, reviewedClips;
  const proof = { version: 1, passed: false, shotId: 'first' };
  const options = { tempRoot: root, adapter: { available: true, outputHosts: ['media.example.invalid'] },
    read: async path => db.get(path), write: async (path, value, etag) => {
      assert.equal(etag, undefined); assert.equal(db.has(path), false); db.set(path, { etag: 'first', value: structuredClone(value) });
    },
    fetchImpl: async () => { events.push('fetch'); return new Response(original, { headers: { 'content-type': 'video/mp4' } }); },
    checkReviewEdit: async ({ job }) => job === edited,
    applyReviewEdit: async ({ work, clips }) => {
      events.push('correct'); originalClips ||= clips;
      assert.equal(clips, originalClips); assert.deepEqual(await readFile(clips[0].path), original);
      const path = join(work, 'edited.mp4'); await writeFile(path, corrected);
      return { clips: [{ ...clips[0], path }, clips[1]], studioEditArtifact: artifact };
    },
    reviewVisuals: async ({ clips, studioEditArtifact }) => {
      if (!studioEditArtifact) {
        events.push('original review'); originalClips = clips;
        throw Object.assign(Error('Confirmed continuity failure'), { reviewProof: proof });
      }
      events.push('corrected review'); reviewedClips = clips;
      assert.deepEqual(studioEditArtifact, artifact); assert.equal(clips[1], originalClips[1]);
      assert.deepEqual(await readFile(clips[0].path), corrected); return { passed: true };
    },
    assemble: async ({ clips, outputPath }) => {
      events.push('assemble'); assert.equal(clips, reviewedClips); assert.deepEqual(await readFile(clips[0].path), corrected);
      await writeFile(outputPath, corrected); await writeFile(outputPath + '.vtt', 'WEBVTT\n');
      return { manifestHash: job.manifestHash, sha256: digest(corrected), contentType: 'video/mp4', sizeBytes: corrected.length,
        durationSeconds: 10, width: 1920, height: 1080, frameRate: 24, hasAudio: true, playable: true, technicalSample: false,
        audioReview: { passed: true, source: 'seedance-native', verification: 'audio-decode-and-duration', transcriptVerified: false } };
    },
    putBlob: async (_path, _bytes, config) => { events.push('store'); assert.equal(config.access, 'private'); }
  };
  const input = { email, id, job, stillOwned: async () => true, onReviewedMismatch: async p => {
    events.push('authorize'); assert.equal(p, proof); return edited;
  } };
  return { input, options, job, edited, db, events, artifact };
}

async function fixture(run) {
  const root = await mkdtemp(join(tmpdir(), 'lineage-worker-edit-test-'));
  try { await run(setup(root)); assert.deepEqual(await readdir(root), []); }
  finally { await rm(root, { recursive: true, force: true }); }
}

test('same-pass correction reviews and assembles the exact same file, without a second download or modifying siblings', async () => {
  await fixture(async f => {
    const saved = structuredClone(f.job), result = await createWorkerAssembly(f.options)(f.input);
    assert.deepEqual(result.studioEditArtifact, f.artifact); assert.deepEqual(f.job, saved);
    assert.deepEqual(f.events, ['fetch','fetch','original review','authorize','correct','corrected review','assemble','store','store']);
    assert.equal(f.db.size, 1);
  });
});

test('previously granted edit is reverified and can reproduce only the same bound bytes', async () => {
  await fixture(async f => {
    const editedInput = { ...f.input, job: f.edited };
    const finish = createWorkerAssembly(f.options);
    assert.deepEqual((await finish(editedInput)).studioEditArtifact, f.artifact);
    let review = 0;
    const changed = { ...f.options, applyReviewEdit: async args => {
      const path = join(args.work, 'changed.mp4'); await writeFile(path, Buffer.from('different bytes'));
      return { clips: [{ ...args.clips[0], path }, args.clips[1]],
        studioEditArtifact: { ...f.artifact, sha256: digest('different bytes') } };
    }, reviewVisuals: () => { review++; } };
    await assert.rejects(createWorkerAssembly(changed)(editedInput), { code: 'STUDIO_EDIT_ARTIFACT_INVALID' });
    assert.equal(review, 0); assert.equal(f.db.size, 1);
  });
});

test('missing grant, substituted sources, changed reviewed bytes or a second failed review cannot publish or issue a third review', async () => {
  for (const condition of ['no-grant', 'denied', 'swapped', 'mutated', 'second-failure', 'no-visuals']) {
    await fixture(async f => {
      if (condition === 'no-grant') f.input.onReviewedMismatch = async () => null;
      if (condition === 'denied') f.options.checkReviewEdit = async () => false;
      if (condition === 'swapped') f.input.onReviewedMismatch = async () => ({ ...f.edited, shots: [...f.job.shots].reverse() });
      if (condition === 'no-visuals') {
        f.input.job = structuredClone(f.edited); delete f.input.job.manifest.visualContinuity;
      }
      if (['mutated', 'second-failure'].includes(condition)) {
        const review = f.options.reviewVisuals;
        f.options.reviewVisuals = async args => {
          const result = await review(args);
          if (condition === 'mutated') await writeFile(args.clips[0].path, 'modified after review');
          else throw Object.assign(Error('Corrected film failed normal review'), { reviewProof: { passed: false } });
          return result;
        };
      }
      await assert.rejects(createWorkerAssembly(f.options)(f.input));
      assert.ok(!f.events.includes('assemble') && !f.events.includes('store'));
      assert.ok(f.events.filter(step => step === 'authorize').length <= 1);
    });
  }
});

test('immutable clip receipt uses private film identity, source metadata, confirmed grant and both content digests', async () => {
  const f = setup('unused');
  const input = { email, id, job: f.edited, studioEditArtifact: f.artifact };
  assert.deepEqual(await bindStudioEditArtifact(input, f.options), f.artifact);
  assert.deepEqual(await bindStudioEditArtifact(input, f.options), f.artifact);
  for (const change of [ { email: 'other@example.invalid' }, { studioEditArtifact: { ...f.artifact, sourceSha256: digest('changed') } },
    { job: { ...f.edited, studioReviewEdit: { ...f.edited.studioReviewEdit, changed: true } } } ]) {
    await assert.rejects(verifyStudioEditArtifact({ ...input, ...change }, f.options), { code: 'STUDIO_EDIT_ARTIFACT_INVALID' });
  }
  const [stored] = f.db.values(); stored.value.studioEditArtifact.unverified = true;
  await assert.rejects(verifyStudioEditArtifact(input, f.options), { code: 'STUDIO_EDIT_ARTIFACT_INVALID' });
});
