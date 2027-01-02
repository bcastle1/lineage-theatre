import test from "node:test";
import assert from "node:assert/strict";
import { digest, userPath } from "../api/_lib/auth.mjs";
import { OWNER_EMAIL } from "../api/_lib/access.mjs";
import { createFilmProductionService, fictionalOperatorProject, productionJobPath } from "../api/_lib/film-production.mjs";
import { createProductionQueue, productionQueuePath } from "../api/_lib/production-queue.mjs";
import { markFinishingFailure } from "../api/_lib/film-finishing-diagnostics.mjs";

const email = "customer@example.invalid", orderId = "a".repeat(64);
const actor = { email, role: "customer", status: "active", approvedBy: "owner@example.invalid", approvedAt: "2026-09-20T00:00:00Z" };
function fixture({ unavailable = false, submitFails = false, account = actor } = {}) {
  const email = account.email;
  let time = Date.parse("2026-09-20T12:00:00Z"), revision = 0;
  const records = new Map(), calls = { submit: 0, reconcile: 0, assembly: 0 };
  const read = async path => structuredClone(records.get(path) || null);
  const write = async (path, value, etag) => {
    if (records.has(path) ? records.get(path).etag !== etag : etag !== undefined) throw new Error("precondition failed");
    const result = { value: structuredClone(value), etag: `r${++revision}` }; records.set(path, result); return result;
  };
  // The customer branch uses an in-memory production-environment mock. No real
  // provider, merchant approval, payment or production evidence is represented.
  const grant = async ({ manifestHash }) => ({ allowed: true, manifestHash, environment: "production", budgetCents: 300, expiresAt: new Date(time + 60_000).toISOString(), fictionalOnly: false });
  const adapter = { id: "magiclight", available: true, environment: "production", outputHosts: ["media.example.invalid"],
    evidence: { apiVerified: true, qualityVerified: true, commercialTermsVerified: true, reconciliationVerified: true },
    validateManifest: async () => ({ ready: true, maximumCostCents: 300 }), quote() {},
    submitShot: async ({ shot }) => { calls.submit++; if (submitFails) throw new Error("signed-url-must-not-leak"); return { status: "queued", providerJobId: shot.id }; },
    reconcileShot: async () => { calls.reconcile++; return { status: "uncertain" }; },
    pollShot: async ({ shot }) => ({ status: "completed", providerJobId: shot.id, output: { url: "https://media.example.invalid/clip.mp4", contentType: "video/mp4", sizeBytes: 100, durationSeconds: 5 } }) };
  const film = createFilmProductionService({ readRecordImpl: read, writeRecordImpl: write, now: () => time,
    ...(unavailable ? {} : { adapter }), authorize: grant, verifyAssembledMedia: async ({ artifact }) => artifact });
  const listBlobs = async ({ cursor, limit }) => {
    const all = [...records.keys()].filter(path => path.startsWith("production/queue/")), start = Number(cursor || 0);
    return { blobs: all.slice(start, start + limit).map(pathname => ({ pathname })), hasMore: start + limit < all.length, cursor: String(start + limit) };
  };
  const dependencies = { read, write, listBlobs, now: () => time, film, paymentService: { authorizeProduction: grant } };
  const queue = createProductionQueue(dependencies);
  const assemble = async ({ id, job }) => { calls.assembly++; return { playable: true, manifestHash: job.manifestHash,
    pathname: `production/media/${digest(email)}/${id}/${"b".repeat(64)}.mp4`, sha256: "b".repeat(64), contentType: "video/mp4", sizeBytes: 100, durationSeconds: 15, width: 1920, height: 1080, frameRate: 24 }; };
  return { queue, film, records, calls, read, write, dependencies, assemble, advanceTime: () => { time += 400_000; },
    async prepare() { await write(userPath(email), account); return film.prepare({ email, project: fictionalOperatorProject(), preparationConsent: true, idempotencyKey: "queue-test-preparation-001" }); } };
}

test("retired owner plans cannot be queued or sent directly to an available provider", async () => {
  const account = { email: OWNER_EMAIL, role: "owner" }, f = fixture({ account });
  const { id } = await f.prepare(), path = productionJobPath(account.email, id), plan = await f.read(path);
  await f.write(path, { ...plan.value, ownerTestRetirement: { version: 1 } }, plan.etag);
  const request = { actor: account, id, orderId };
  const status = await f.queue.status({ email: account.email, id, orderId });
  assert.equal(status.status, "retired");
  assert.equal(status.id, id);
  assert.equal(status.manifestHash, plan.value.manifestHash);
  assert.equal(status.shotCount, plan.value.shots.length);
  assert.equal(status.completedShots, 0);
  assert.equal(status.preparationOnly, false);
  assert.equal(status.mediaReady, false);
  assert.equal(status.needsAttention, false);
  assert.equal(status.ownerTestRetirement, undefined);
  await assert.rejects(f.film.quoteForPayment(fictionalOperatorProject(), account, {
    idempotencyKey: "retired-production-price", preparedId: id }), { code: "PRODUCTION_RETIRED" });
  await assert.rejects(f.film.quoteForProductionBudget({ email: account.email, preparedId: id,
    manifestHash: plan.value.manifestHash, environment: "production", budgetCents: 300 }), { code: "PRODUCTION_RETIRED" });
  await assert.rejects(f.queue.enqueue(request), { code: "PRODUCTION_RETIRED" });
  await assert.rejects(f.queue.enqueueAutomatic(request), { code: "PRODUCTION_RETIRED" });
  await assert.rejects(f.film.advance({ email: account.email, id, authorizationReference: orderId }), { code: "PRODUCTION_RETIRED" });
  assert.equal(await f.read(productionQueuePath(account.email, id)), null);
  assert.equal(f.calls.submit, 0);
  assert.equal((await f.read(path)).value.status, "prepared");
});

test("persisted legacy owner and administrator accounts can queue and process their paid plan", async () => {
  for (const account of [{ email: OWNER_EMAIL, role: "owner" }, { email: "admin@example.invalid", role: "admin" }]) {
    const f = fixture({ account }), job = await f.prepare();
    assert.equal((await f.queue.enqueue({ actor: account, id: job.id, orderId })).status, "queued");
    assert.deepEqual(await f.queue.runTicket(productionQueuePath(account.email, job.id)), { state: "pending" });
    assert.equal(f.calls.submit, 1);
  }
});

test("stale sessions cannot queue suspended, unapproved, setup-incomplete, missing or mismatched accounts", async () => {
  const legacyOwner = { email: OWNER_EMAIL, role: "owner" };
  for (const [session, current] of [
    [legacyOwner, { ...legacyOwner, status: "suspended" }],
    [legacyOwner, { ...legacyOwner, mustChangePassword: true }],
    [legacyOwner, { ...legacyOwner, role: "customer" }],
    [legacyOwner, null],
    [legacyOwner, { email: "another@example.invalid", role: "admin" }],
    [actor, { email, role: "customer", status: "active" }],
    [actor, { ...actor, status: "pending" }],
  ]) {
    const f = fixture({ account: session }), job = await f.prepare(), path = userPath(session.email);
    const saved = await f.read(path);
    if (current) await f.write(path, current, saved.etag); else f.records.delete(path);
    await assert.rejects(f.queue.enqueue({ actor: session, id: job.id, orderId }), error => error.code === "PRODUCTION_ACCESS_REQUIRED");
    assert.equal(f.records.has(productionQueuePath(session.email, job.id)), false);
    assert.equal(f.calls.submit, 0);
  }
});

test("account suspension during payment authorization blocks both new and resumed queue requests", async () => {
  const account = { email: OWNER_EMAIL, role: "owner" };
  for (const resume of [false, true]) {
    const f = fixture({ account }), job = await f.prepare(), path = productionQueuePath(account.email, job.id);
    if (resume) {
      await f.queue.enqueue({ actor: account, id: job.id, orderId });
      const ticket = await f.read(path);
      await f.write(path, { ...ticket.value, state: "attention" }, ticket.etag);
    }
    const queue = createProductionQueue({ ...f.dependencies, paymentService: { authorizeProduction: async input => {
      const saved = await f.read(userPath(account.email));
      await f.write(userPath(account.email), { ...account, status: "suspended" }, saved.etag);
      return f.dependencies.paymentService.authorizeProduction(input);
    } } });
    await assert.rejects(queue.enqueue({ actor: account, id: job.id, orderId }), error => error.code === "PRODUCTION_ACCESS_REQUIRED");
    assert.equal((await f.read(path))?.value.state, resume ? "attention" : undefined);
    assert.equal(f.calls.submit, 0);
  }
});

test("a legacy owner suspended after enqueue cannot start a provider operation", async () => {
  const account = { email: OWNER_EMAIL, role: "owner" }, f = fixture({ account }), job = await f.prepare();
  await f.queue.enqueue({ actor: account, id: job.id, orderId });
  const saved = await f.read(userPath(account.email));
  await f.write(userPath(account.email), { ...account, status: "suspended" }, saved.etag);
  assert.deepEqual(await f.queue.runTicket(productionQueuePath(account.email, job.id)), { state: "attention" });
  assert.equal(f.calls.submit, 0);
});

test("queue requires configured rendering and a saved captured-order authorization", async () => {
  const f = fixture({ unavailable: true }), job = await f.prepare();
  await assert.rejects(f.queue.enqueue({ actor, id: job.id, orderId }), /not available/);
  assert.equal([...f.records.keys()].some(path => path.startsWith("production/queue/")), false);
  const g = fixture(), ready = await g.prepare();
  const queue = createProductionQueue({ ...g.dependencies, paymentService: { authorizeProduction: async () => ({ allowed: false }) } });
  await assert.rejects(queue.enqueue({ actor, id: ready.id, orderId }), /not available/);
  assert.equal(g.calls.submit, 0);
});

test("concurrent starts enqueue one ticket, preserve plan binding and do not call the provider", async () => {
  const f = fixture(), job = await f.prepare();
  const results = await Promise.all([1, 2, 3].map(() => f.queue.enqueue({ actor, id: job.id, orderId })));
  assert.ok(results.every(result => result.status === "queued")); assert.equal(f.calls.submit, 0);
  assert.equal([...f.records.keys()].filter(path => path.startsWith("production/queue/")).length, 1);
  await assert.rejects(f.queue.enqueue({ actor, id: job.id, orderId: "b".repeat(64) }), /different production request/);
});

test("durable queue survives service restart and concurrent workers submit each shot once", async () => {
  const f = fixture(), job = await f.prepare();
  await f.queue.enqueue({ actor, id: job.id, orderId });
  const restarted = createProductionQueue(f.dependencies), path = productionQueuePath(email, job.id);
  for (let step = 0; step < 7; step++) {
    await Promise.all([f.queue.runTicket(path, { assemble: f.assemble }), restarted.runTicket(path, { assemble: f.assemble })]);
    f.advanceTime();
  }
  assert.equal(f.calls.submit, 3); assert.equal(f.calls.assembly, 1);
  assert.equal((await restarted.status({ email, id: job.id })).status, "completed");
  assert.equal((await f.read(path)).value.state, "completed");
  assert.deepEqual(await restarted.runBatch({ assemble: f.assemble }), { completed: 0, pending: 0, attention: 0, skipped: 1, cursor: undefined });
});

test("ambiguous submission is reconciled after restart, never automatically resubmitted", async () => {
  const f = fixture({ submitFails: true }), job = await f.prepare();
  await f.queue.enqueue({ actor, id: job.id, orderId });
  const path = productionQueuePath(email, job.id);
  await f.queue.runTicket(path); f.advanceTime();
  await createProductionQueue(f.dependencies).runTicket(path);
  assert.equal(f.calls.submit, 1); assert.equal(f.calls.reconcile, 1);
  assert.doesNotMatch(JSON.stringify((await f.read(path)).value), /signed-url/);
});

test("automatic uncertainty stays checking until the existing retry limit requires review, without another submission", async () => {
  const f = fixture({ submitFails: true }), job = await f.prepare();
  const boundOrder = digest(`${email}:production:${job.manifestHash}`), path = productionQueuePath(email, job.id);
  await f.queue.enqueue({ actor, id: job.id, orderId: boundOrder });
  for (let attempt = 1; attempt <= 10; attempt++) {
    const outcome = await f.queue.runTicket(path), state = await f.queue.status({ email, id: job.id });
    assert.equal((await f.read(path)).value.attempts, attempt);
    assert.equal(outcome.state, attempt < 10 ? "pending" : "attention");
    assert.equal(state.status, "uncertain"); assert.equal(state.progress.stage, attempt < 10 ? "reconciling" : "attention");
    assert.equal(Boolean(state.needsAttention), attempt === 10);
    assert.equal(state.progress.percent, 10); assert.equal(state.progress.estimate, null);
    f.advanceTime();
  }
  assert.equal(f.calls.submit, 1); assert.equal(f.calls.reconcile, 9);
  assert.deepEqual(await f.queue.runTicket(path), { state: "skipped" });
  assert.equal(f.calls.submit, 1);
});

test("suspension after enqueue prevents provider calls and exposes attention without private data", async () => {
  const f = fixture(), job = await f.prepare(); await f.queue.enqueue({ actor, id: job.id, orderId });
  const stored = await f.read(userPath(email)); await f.write(userPath(email), { ...actor, status: "suspended" }, stored.etag);
  assert.deepEqual(await f.queue.runTicket(productionQueuePath(email, job.id)), { state: "attention" });
  assert.equal(f.calls.submit, 0);
  const state = await f.queue.status({ email, id: job.id }); assert.equal(state.needsAttention, true);
  assert.doesNotMatch(JSON.stringify(state), /customer@example|orderId|lease|providerJobId/);
});

test("expired assembly claim cannot mark a film complete", async () => {
  const f = fixture(), job = await f.prepare(); await f.queue.enqueue({ actor, id: job.id, orderId });
  const path = productionQueuePath(email, job.id);
  for (let step = 0; step < 6; step++) { await f.queue.runTicket(path); f.advanceTime(); }
  await f.queue.runTicket(path, { assemble: async input => { for (let i = 0; i < 5; i++) f.advanceTime(); return f.assemble(input); } });
  assert.equal((await f.film.getPrepared({ email, id: job.id })).status, "awaiting-assembly");
});

test("claim is checked again after slow final media verification", async () => {
  const f = fixture(), job = await f.prepare(); await f.queue.enqueue({ actor, id: job.id, orderId });
  const path = productionQueuePath(email, job.id);
  for (let step = 0; step < 6; step++) { await f.queue.runTicket(path); f.advanceTime(); }
  const verifier = createFilmProductionService({ readRecordImpl: f.read, writeRecordImpl: f.write,
    verifyAssembledMedia: async ({ artifact }) => { for (let i = 0; i < 5; i++) f.advanceTime(); return artifact; } });
  const queue = createProductionQueue({ ...f.dependencies, film: verifier });
  await queue.runTicket(path, { assemble: f.assemble });
  assert.equal((await f.film.getPrepared({ email, id: job.id })).status, "awaiting-assembly");
});

test("terminal visual finishing failure persists on both job and ticket without another generation attempt", async () => {
  for (const reason of ['VISUAL_CONTINUITY_MISMATCH', 'VISUAL_EVIDENCE_INSUFFICIENT']) {
  const f = fixture(), job = await f.prepare(); await f.queue.enqueue({ actor, id: job.id, orderId });
  const path = productionQueuePath(email, job.id);
  for (let step = 0; step < 6; step++) { await f.queue.runTicket(path); f.advanceTime(); }
  const error = markFinishingFailure(Error('private response'), 'visual-review', reason);
  assert.deepEqual(await f.queue.runTicket(path, { assemble: async () => { throw error; } }), { state: 'attention' });
  const saved = await f.film.getPrepared({ email, id: job.id });
  assert.equal(saved.finishingFailure.state, 'attention'); assert.equal(saved.finishingFailure.reason, reason);
  assert.equal((await f.queue.status({ email, id: job.id })).progress.stage, 'attention');
  assert.doesNotMatch(JSON.stringify(saved), /private response/);
  await f.queue.enqueue({ actor, id: job.id, orderId }); f.advanceTime();
  assert.deepEqual(await f.queue.runTicket(path, { assemble: f.assemble }), { state: 'skipped' });
  assert.equal(f.calls.submit, 3); assert.equal(f.calls.assembly, 0);
  }
});

test("a late finishing failure cannot replace completed media or a newer worker claim", async () => {
  for (const completed of [false, true]) {
    const f = fixture(), job = await f.prepare(); await f.queue.enqueue({ actor, id: job.id, orderId });
    const path = productionQueuePath(email, job.id);
    for (let step = 0; step < 6; step++) { await f.queue.runTicket(path); f.advanceTime(); }
    const result = await f.queue.runTicket(path, { assemble: async input => {
      if (completed) await f.film.acceptAssembly({ email, id: job.id, manifestHash: input.job.manifestHash,
        artifact: await f.assemble(input), stillOwned: input.stillOwned });
      else {
        const current = await f.read(path);
        await f.write(path, { ...current.value, lease: { ...current.value.lease, token: 'replacement-claim' } }, current.etag);
      }
      throw markFinishingFailure(Error('late failure'), 'visual-review', 'VISUAL_CONTINUITY_MISMATCH');
    } });
    assert.equal(result.state, completed ? 'completed' : 'skipped');
    const saved = await f.film.getPrepared({ email, id: job.id });
    assert.equal(saved.status, completed ? 'completed' : 'awaiting-assembly'); assert.equal(saved.finishingFailure, undefined);
    if (completed) assert.equal((await f.read(path)).value.state, 'completed');
    else assert.equal((await f.read(path)).value.lease.token, 'replacement-claim');
  }
});

test("transient finishing failure retains bounded backoff and can finish without new provider submissions", async () => {
  const f = fixture(), job = await f.prepare(); await f.queue.enqueue({ actor, id: job.id, orderId });
  const path = productionQueuePath(email, job.id);
  for (let step = 0; step < 6; step++) { await f.queue.runTicket(path); f.advanceTime(); }
  assert.deepEqual(await f.queue.runTicket(path, { assemble: async () => { throw markFinishingFailure(Error('temporary'), 'download'); } }), { state: 'pending' });
  assert.equal((await f.film.getPrepared({ email, id: job.id })).finishingFailure.state, 'retrying');
  assert.equal((await f.read(path)).value.lastResult, 'RETRYABLE_FAILURE');
  assert.equal((await f.queue.status({ email, id: job.id })).progress.stage, 'finishing');
  assert.deepEqual(await f.queue.runTicket(path, { assemble: f.assemble }), { state: 'skipped' });
  f.advanceTime(); assert.deepEqual(await f.queue.runTicket(path, { assemble: f.assemble }), { state: 'completed' });
  assert.equal((await f.film.getPrepared({ email, id: job.id })).finishingFailure, undefined); assert.equal(f.calls.submit, 3);
});

test("owned claims renew during long assembly without permitting a second worker", async () => {
  const f = fixture(), job = await f.prepare(); await f.queue.enqueue({ actor, id: job.id, orderId });
  const path = productionQueuePath(email, job.id);
  for (let step = 0; step < 6; step++) { await f.queue.runTicket(path); f.advanceTime(); }
  let heartbeat, cleared = 0;
  const queue = createProductionQueue({ ...f.dependencies, setIntervalImpl: callback => { heartbeat = callback; return 1; }, clearIntervalImpl: () => { cleared++; } });
  await queue.runTicket(path, { assemble: async input => {
    for (let i = 0; i < 10; i++) { f.advanceTime(); await heartbeat(); assert.deepEqual(await f.queue.runTicket(path), { state: "skipped" }); }
    return f.assemble(input);
  } });
  assert.equal((await f.film.getPrepared({ email, id: job.id })).status, "completed"); assert.ok(cleared > 0);
});
