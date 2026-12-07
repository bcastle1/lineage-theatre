import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductionProgress, productionProgressSnapshot, productionTimingProfile } from '../api/_lib/production-progress.mjs';
import { digest } from '../api/_lib/auth.mjs';
const NOW = Date.parse('2026-10-08T12:00:00Z'), at = seconds => new Date(NOW + seconds * 1000).toISOString();
const email = 'sample@example.invalid';
const history = Array.from({ length: 5 }, (_, i) => ({ id: digest(String(i)), completedAt: at(-100), totalSeconds: 1000 + i * 20, renderSeconds: 800 + i * 20 }));
function job() { return { id: 'saved-film', ownerHash: digest(email), manifestHash: 'a'.repeat(64), filmId: 'film', mode: 'customer',
  status: 'processing', productionStartedAt: at(-200), lastCheckedAt: at(0), updatedAt: at(0),
  manifest: { targetDurationSeconds: 60, style: 'Cinematic', qualityPreference: 'highest', sound: { musicRequested: true }, shots: [{ id: 'one', targetDurationMs: 30000 }, { id: 'two', targetDurationMs: 30000 }] },
  shots: [{ id: 'one', status: 'processing', submittedAt: at(-200) }, { id: 'two', status: 'prepared' }] }; }
const pending = film => ({ version: 1, email, id: film.id, manifestHash: film.manifestHash,
  orderId: digest(`${email}:production:${film.manifestHash}`), state: 'pending', attempts: 1, nextAttemptAt: NOW + 10000 });

test('a studio review preserves confirmed rendering progress without advertising a finished film', () => {
  const film = job(), snap = () => productionProgressSnapshot({ job: film, needsAttention: true, studioFunded: true, now: NOW });
  assert.equal(snap().percent, 10);
  film.shots[0].status = 'completed';
  assert.equal(snap().percent, 47);
  film.shots[1].status = 'completed';
  film.status = 'awaiting-assembly';
  assert.equal(snap().stage, 'attention');
  assert.equal(snap().percent, 90);
  assert.equal(snap().estimate, null);
});

test('queued, unstarted and interrupted films always have a numeric progress floor', () => {
  const film = job();
  delete film.productionStartedAt;
  film.status = 'prepared';
  film.shots = film.shots.map(({ id }) => ({ id, status: 'prepared' }));
  const snapshot = patch => productionProgressSnapshot({ job: film, now: NOW, ...patch });
  assert.equal(snapshot({ needsAttention: true }).percent, 0);
  assert.equal(snapshot({ queue: pending(film) }).percent, 5);
  film.status = 'uncertain';
  film.manifest.shots[0].targetDurationMs = 10_000;
  film.shots[0].status = 'completed';
  for (const fields of [{ queue: pending(film) }, { needsAttention: true }]) {
    const progress = snapshot(fields);
    assert.equal(progress.percent, 28);
    assert.equal(progress.estimate, null);
  }
});

test('a finishing film gets a clock window before the first comparable delivery, which stays fixed across refreshes', async () => {
  let clock = NOW;
  const film = job();
  film.status = 'awaiting-assembly'; film.finishingStartedAt = at(-10);
  film.shots.forEach(shot => { shot.status = 'completed'; });
  const service = createProductionProgress({ now: () => clock, read: async () => null });
  const first = await service.snapshot({ job: film });
  assert.equal(first.percent, 90); assert.equal(first.timing, 'available');
  assert.equal(first.estimate.source, 'initial');
  assert.ok(Date.parse(first.estimate.earliestAt) > NOW && Date.parse(first.estimate.latestAt) > Date.parse(first.estimate.earliestAt));
  clock += 30_000;
  assert.deepEqual((await service.snapshot({ job: film })).estimate, first.estimate);
  clock = Date.parse(first.estimate.latestAt);
  assert.equal((await service.snapshot({ job: film })).timing, 'delayed');
  assert.equal((await service.snapshot({ job: film, needsAttention: true })).estimate, null);
  const ready = await service.snapshot({ job: film, mediaReady: true });
  assert.equal(ready.percent, 100); assert.equal(ready.estimate, null);
  clock = NOW; film.timingProfile = digest('comparable');
  film.timingBaseline = { version: 1, profile: film.timingProfile, samples: history };
  const measured = await service.snapshot({ job: film });
  assert.equal(measured.estimate.source, 'measured');
  assert.equal(measured.estimate.sampleCount, history.length);
  assert.equal(measured.estimate.latestAt, at(250));
});

test('versions 2 and 3 learn separate delivery timing without changing any earlier history key', () => {
  const film = job(), adapter = { id: 'fal', environment: 'production', timingVersion: 'kling:parallel4' };
  film.manifest.visualContinuity = { version: 1 };
  const original = digest(JSON.stringify({ version: 1, renderer: 'fal', environment: 'production', timingVersion: 'kling:parallel4',
    duration: 60, shots: 2, style: 'Cinematic', quality: 'highest', music: true, visualChecksVersion: 1 }));
  assert.equal(productionTimingProfile(film, adapter), original);
  film.manifest.productionPlan = { characterBindingVersion: 1 };
  assert.equal(productionTimingProfile(film, adapter), original);
  film.manifest.productionPlan.characterBindingVersion = 2;
  assert.notEqual(productionTimingProfile(film, adapter), original);
  const v2 = productionTimingProfile(film, adapter);
  const expectedV2 = digest(JSON.stringify({ version: 1, renderer: 'fal', environment: 'production', timingVersion: 'kling:parallel4',
    duration: 60, shots: 2, style: 'Cinematic', quality: 'highest', music: true, visualChecksVersion: 1, characterBindingVersion: 2 }));
  assert.equal(v2, expectedV2);
  film.manifest.productionPlan.characterBindingVersion = 3;
  assert.notEqual(productionTimingProfile(film, adapter), v2); assert.notEqual(productionTimingProfile(film, adapter), original);
});
test('an uncertain request in its bound automatic queue shows confirmed progress throughout reconciliation', () => {
  const film = { ...job(), status: 'uncertain' }, queue = pending(film);
  for (const orderId of [queue.orderId, digest(`${email}:${film.manifestHash}`)]) {
    const result = productionProgressSnapshot({ job: film, queue: { ...queue, orderId }, history, now: NOW });
    assert.equal(result.stage, 'reconciling'); assert.equal(result.timing, 'checking');
    assert.equal(result.percent, 10); assert.equal(result.estimate, null); assert.equal(result.basis, 'confirmed-work');
    assert.doesNotMatch(JSON.stringify(result), /sample@example|orderId|lease|requestKey|manifestHash/);
  }
  assert.equal(productionProgressSnapshot({ job: { ...film, status: 'processing' }, queue, now: NOW }).stage, 'creating');
});
test('reconciliation cannot hide unknown queues, mismatched identities, actual failures or explicit review', () => {
  const film = { ...job(), status: 'uncertain' }, queue = pending(film);
  for (const patch of [null, { version: 2 }, { state: 'attention' }, { state: 'completed' }, { state: 'unknown' },
    { id: 'another-film' }, { email: 'other@example.invalid' }, { email: email.toUpperCase() }, { manifestHash: 'b'.repeat(64) },
    { orderId: 'b'.repeat(64) }, { attempts: undefined }, { attempts: -1 }, { nextAttemptAt: undefined }]) {
    const result = productionProgressSnapshot({ job: film, queue: patch === null ? null : { ...queue, ...patch }, now: NOW });
    assert.equal(result.stage, 'attention', JSON.stringify(patch)); assert.equal(result.percent, 10); assert.equal(result.timing, 'paused');
  }
  for (const input of [{ job: { ...film, status: 'failed' } }, { needsAttention: true }, { job: { ...film, mode: 'operator-test' } },
    { job: { ...film, status: 'prepared' }, attempt: { status: 'uncertain', updatedAt: at(0) } }])
    assert.equal(productionProgressSnapshot({ job: film, queue, now: NOW, ...input }).stage, 'attention');
});
test('uncalibrated generation cannot invent an ETA or time-driven progress', () => {
  const film = job(); const first = productionProgressSnapshot({ job: film, now: NOW });
  assert.equal(first.estimate, null); assert.equal(first.percent, 10); assert.equal(first.timing, 'learning');
  assert.equal(productionProgressSnapshot({ job: { ...film, lastCheckedAt: at(800) }, now: NOW + 800000 }).percent, 10);
  assert.equal(productionProgressSnapshot({ job: film, history: history.slice(0, 4), now: NOW }).estimate, null);
});
test('measured progress advances within the unfinished scene and yields a delivery window', () => {
  const film = job(), early = productionProgressSnapshot({ job: film, history, now: NOW });
  const later = productionProgressSnapshot({ job: { ...film, lastCheckedAt: at(100) }, history, now: NOW + 100000 });
  assert.ok(later.percent > early.percent); assert.ok(later.percent < 48);
  assert.equal(later.timing, 'available'); assert.equal(later.estimate.sampleCount, 5);
  assert.equal(early.estimate.latestAt, later.estimate.latestAt, 'polling cannot move the promised window into the future');
  assert.doesNotMatch(JSON.stringify(later), /magiclight|provider|taskId|sample@example|url/i);
});
test('stale observations freeze the last estimate and suppress the countdown', () => {
  const film = job(), fresh = productionProgressSnapshot({ job: film, history, now: NOW });
  const stale = productionProgressSnapshot({ job: film, history, now: NOW + 601000 });
  assert.equal(stale.percent, fresh.percent); assert.equal(stale.timing, 'stale'); assert.equal(stale.estimate, null);
});
test('overdue jobs cannot crawl into finishing or report zero time remaining', () => {
  const film = { ...job(), lastCheckedAt: at(2000) };
  const result = productionProgressSnapshot({ job: film, history, now: NOW + 2000000 });
  assert.equal(result.timing, 'delayed'); assert.equal(result.estimate, null); assert.ok(result.percent < 48);
  assert.equal(result.stage, 'creating');
});
test('weighted completed work and delivery verification control later stages', () => {
  const film = job(); film.shots[0].status = 'completed';
  assert.equal(productionProgressSnapshot({ job: film, now: NOW }).percent, 47);
  film.status = 'awaiting-assembly'; assert.equal(productionProgressSnapshot({ job: film, now: NOW }).percent, 90);
  film.status = 'completed'; assert.equal(productionProgressSnapshot({ job: film, now: NOW }).percent, 90);
  assert.equal(productionProgressSnapshot({ job: film, mediaReady: true, now: NOW }).percent, 100);
  assert.equal(productionProgressSnapshot({ job: film, needsAttention: true, now: NOW }).percent, 90);
});
test('legacy pilot timing never borrows full-film estimates', () => {
  const film = { ...job(), status: 'prepared' };
  const result = productionProgressSnapshot({ job: film, history, attempt: { status: 'processing', submittedAt: at(-200), updatedAt: at(0) }, now: NOW });
  assert.equal(result.stage, 'creating'); assert.equal(result.estimate, null);
});
test('timing profiles separate model versions, runtimes, quality and sound', () => {
  const film = job(), adapter = { id: 'magiclight', environment: 'production', timingVersion: 1 }, original = productionTimingProfile(film, adapter);
  for (const change of [{ timingVersion: 2 }, { environment: 'sandbox' }, { id: 'other' }]) assert.notEqual(productionTimingProfile(film, { ...adapter, ...change }), original);
  for (const change of [{ targetDurationSeconds: 120 }, { style: 'Documentary' }, { qualityPreference: 'draft' }, { sound: { musicRequested: false } }])
    assert.notEqual(productionTimingProfile({ ...film, manifest: { ...film.manifest, ...change } }, adapter), original);
});
test('visual finishing learns new timing history without invalidating legacy profiles', () => {
  const film = job(), adapter = { id: 'magiclight', environment: 'production', timingVersion: 1 };
  const legacy = productionTimingProfile(film, adapter);
  assert.equal(legacy, '56a63e5b824fcb87f976ea076f9a30ec94cd33597863aa7d029f1667d44c0a8b');
  film.manifest.visualContinuity = { version: 1 };
  const reviewed = productionTimingProfile(film, adapter);
  assert.notEqual(reviewed, legacy, 'older finishing durations cannot supply new visual-review ETAs');
  film.manifest.visualContinuity.version = 2;
  assert.notEqual(productionTimingProfile(film, adapter), reviewed);
});

test('recording samples is idempotent, private and excludes test/uncertain runs', async () => {
  const records = new Map(); let serial = 0;
  const read = async path => structuredClone(records.get(path) || null);
  const write = async (path, value, etag) => { if (records.get(path)?.etag !== etag) throw Error('conflict'); records.set(path, { value, etag: String(++serial) }); };
  const service = createProductionProgress({ read, write, now: () => NOW });
  const film = { ...job(), status: 'completed', media: { pathname: 'PRIVATE' }, authorization: { environment: 'production' }, timingProfile: 'a'.repeat(64), finishingStartedAt: at(-20), completedAt: at(0) };
  await Promise.all([service.record(film), service.record(film)]);
  assert.equal([...records.values()][0].value.samples.length, 1);
  for (const patch of [{ mode: 'operator-test' }, { timingDisrupted: true }, { authorization: { environment: 'sandbox' } }, { completedAt: at(1) }, { media: undefined }])
    await service.record({ ...film, id: 'new-film', ...patch });
  assert.equal([...records.values()][0].value.samples.length, 1);
  assert.doesNotMatch(JSON.stringify([...records.values()]), /PRIVATE|sample@example|magiclight|ownerHash/);
  const baseline = await service.calibrate(film); assert.equal(baseline.samples.length, 1);
});
test('private generation request maps to customer attention without leaking diagnostics', async () => {
  const film = { ...job(), status: 'prepared' }, value = { version: 1, id: film.id, ownerEmail: email, filmId: film.filmId, manifestHash: film.manifestHash,
    status: 'uncertain', submittedAt: at(-400), updatedAt: at(0), diagnostic: { code: 'MAGICLIGHT_TIMEOUT' }, keyFingerprint: 'PRIVATE' };
  const service = createProductionProgress({ now: () => NOW, read: async () => ({ value }) });
  const result = await service.snapshot({ job: film, email }); assert.equal(result.stage, 'attention'); assert.equal(result.percent, 10);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|MAGICLIGHT|diagnostic|sample@example/);
  value.ownerEmail = 'other@example.invalid'; assert.equal((await service.snapshot({ job: film, email })).stage, 'waiting');
});
