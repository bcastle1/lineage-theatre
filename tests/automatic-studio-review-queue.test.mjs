import test from 'node:test';
import assert from 'node:assert/strict';
import { digest, userPath } from '../api/_lib/auth.mjs';
import { createFilmProductionService } from '../api/_lib/film-production.mjs';
import { createProductionQueue } from '../api/_lib/production-queue.mjs';
import { markFinishingFailure } from '../api/_lib/film-finishing-diagnostics.mjs';
import { studioReviewFixture } from './fixtures/studio-review-edit.mjs';
import { bindStudioEditArtifact } from '../api/_lib/studio-review-edit-artifact.mjs';

const mismatch = { stage: 'visual-review', reason: 'VISUAL_CONTINUITY_MISMATCH' };

function setup({ historical = true } = {}) {
  const f = studioReviewFixture(), { email, id, job, grant } = f;
  const time = Date.now();
  const actor = { email, role: 'customer', status: 'active', approvedBy: 'studio@example.invalid', approvedAt: new Date(time).toISOString() };
  f.seed(userPath(email), actor);
  f.seed(`production/prerenders/${job.ownerHash}/active.json`, { ownerHash: job.ownerHash, preparedId: id, manifestHash: job.manifestHash });
  const saved = structuredClone(job);
  if (historical) saved.finishingFailure = { version: 1, manifestHash: job.manifestHash, ...mismatch, state: 'attention', recordedAt: new Date(time).toISOString() };
  else delete saved.finishingFailure;
  f.seed(f.jobPath, saved);
  const ticket = { version: 1, email, id, authorizationKind: 'render-before-payment-v1', manifestHash: job.manifestHash,
    preRenderGrantId: grant.id, orderId: grant.orderId, nextAttemptAt: 0, attempts: 0, state: historical ? 'attention' : 'pending',
    ...(historical ? { lastResult: 'REVIEW_REQUIRED', lastFailure: mismatch } : {}) };
  f.seed(f.queuePath, ticket);
  const film = createFilmProductionService({ readRecordImpl: f.read, writeRecordImpl: f.write, verifyAssembledMedia: async ({ artifact }) => artifact });
  const queue = createProductionQueue({ film, read: f.read, write: f.write, listBlobs: f.listBlobs, now: () => time });
  return { ...f, ticket, film, queue };
}

function assembled(f) {
  const sha256 = digest('offline assembled and independently verified bytes');
  return { playable: true, manifestHash: f.job.manifestHash, pathname: `production/media/${f.job.ownerHash}/${f.id}/${sha256}.mp4`,
    sha256, contentType: 'video/mp4', sizeBytes: 1024, durationSeconds: f.job.manifest.targetDurationSeconds, width: 1920, height: 1080, frameRate: 24 };
}

test('existing holds and newly confirmed wardrobe failures edit in the same leased pass', async () => {
  for (const historical of [true, false]) {
    const f = setup({ historical });
    let assemblies = 0;
    const assemble = async ({ job, onReviewedMismatch }) => {
      assemblies++;
      const edited = historical ? job : await onReviewedMismatch(f.proof);
      assert.equal(edited.studioReviewEdit.priorBindingHash, f.proof.bindingHash);
      assert.deepEqual(edited.shots, f.job.shots);
      assert.deepEqual(edited.manifest, f.job.manifest);
      assert.equal(edited.finishingFailure, undefined);
      const studioEditArtifact = { sha256: digest('corrected frames'), sourceSha256: digest('source frames'),
        shotId: edited.studioReviewEdit.shotId, policy: edited.studioReviewEdit.policy };
      await bindStudioEditArtifact({ email: f.email, id: f.id, job: edited, studioEditArtifact }, f);
      return { ...assembled(f), studioEditArtifact };
    };
    const results = await Promise.all([f.queue.runTicket(f.queuePath, { assemble }), f.queue.runTicket(f.queuePath, { assemble })]);
    assert.equal(assemblies, 1);
    assert.deepEqual(results.map(r => r.state).sort(), ['completed','skipped']);
    assert.equal((await f.read(f.jobPath)).value.status, 'completed');
    assert.equal((await f.read(f.jobPath)).value.studioEditArtifact.sha256, digest('corrected frames'));
    assert.equal((await f.read(f.queuePath)).value.studioEditChecked, true);
    assert.ok(![...f.records.keys()].some(path => path.startsWith('payments/orders/')));
  }
});

test('an unsuccessful edited review cannot restart the same correction from a held ticket', async () => {
  const f = setup();
  let attempts = 0;
  const assemble = async ({ job }) => {
    attempts++;
    assert.ok(job.studioReviewEdit);
    throw markFinishingFailure(Object.assign(new Error('Synthetic failure'), { code: mismatch.reason }), mismatch.stage, mismatch.reason);
  };
  assert.equal((await f.queue.runTicket(f.queuePath, { assemble })).state, 'attention');
  f.seed(f.queuePath, { ...(await f.read(f.queuePath)).value, nextAttemptAt: 0 });
  assert.equal((await f.queue.runTicket(f.queuePath, { assemble })).state, 'skipped');
  assert.equal(attempts, 1);
  assert.equal((await f.read(f.jobPath)).value.media, undefined);
});

test('a price or owner mismatch cannot start an edit and an unrelated review hold stays untouched', async () => {
  for (const change of ['order', 'grant', 'lease', 'other-stage']) {
    const f = setup();
    if (change === 'order') f.seed(`payments/orders/${f.grant.orderId}.json`, { status: 'captured' });
    if (change === 'grant') f.seed(f.queuePath, { ...f.ticket, preRenderGrantId: digest('other grant') });
    if (change === 'lease') f.seed(f.queuePath, { ...f.ticket, lease: { token: 'another worker', expiresAt: Date.now() + 600_000 } });
    if (change === 'other-stage') f.seed(f.queuePath, { ...f.ticket, lastFailure: { stage: 'speech-review', reason: 'SPEECH_REVIEW_REQUIRED' } });
    let entered = false;
    const result = await f.queue.runTicket(f.queuePath, { assemble: async () => { entered = true; } });
    assert.ok(['skipped','attention'].includes(result.state));
    assert.equal(entered, false);
    assert.equal((await f.read(f.jobPath)).value.studioReviewEdit, undefined);
  }
});
