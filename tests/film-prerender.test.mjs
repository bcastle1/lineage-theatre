import test from 'node:test';
import assert from 'node:assert/strict';
import { digest, userPath } from '../api/_lib/auth.mjs';
import { createFilmPreRenderService, preRenderPath, preRenderPresentation, authorizeFilmProduction, PRERENDER_FLOW } from '../api/_lib/film-prerender.mjs';
import { requireFinishedFilmPayment } from '../api/_lib/production-media.mjs';
import { createProductionQueue } from '../api/_lib/production-queue.mjs';
import { createFilmProductionService, fictionalOperatorProject } from '../api/_lib/film-production.mjs';
import { SEEDANCE_RECIPE_VERSION } from '../api/_lib/fal-production.mjs';
import { createProductionWorkerHandler } from '../api/production-worker.mjs';
import { createFalFunding, FAL_FUNDING_PATH } from '../api/_lib/fal-funding.mjs';
import { nativeSpeechReceipt } from './fixtures/paced-speech.mjs';
import { falRequestPath } from '../api/_lib/fal-client.mjs';

const email = 'customer@example.invalid', id = '12345678-1234-5678-9876-123456789012', otherId = '22345678-1234-5678-9876-123456789012';
const actor = { email, role: 'customer', status: 'active', approvedAt: '2026-11-01T00:00:00Z', approvedBy: 'owner@example.invalid' };
const now = Date.parse('2026-11-22T18:00:00Z'), env = { QUICKBOOKS_ENVIRONMENT: 'production', LINEAGE_PAYMENT_ACCESS: 'approved' };
function fixture(options = {}) {
  const records = new Map(), writes = [], fundingCalls = [], fundingChecks = [], quotes = []; let serial = 0;
  const seed = (path, value) => records.set(path, { value: structuredClone(value), etag: String(++serial) });
  const read = async path => structuredClone(records.get(path) || null);
  const write = async (path, value, etag) => {
    if (records.get(path)?.etag !== etag) throw Error('precondition failed');
    writes.push(path); seed(path, value); await options.afterWrite?.(path, value); return read(path);
  };
  seed(userPath(email), actor);
  seed('production/worker-health.json', { version: 1, ready: true, model: 'seedance', recipe: 'fixture-seedance-v1',
    preRenderAuthorizationVersion: 1, deliveryChecksVersion: 1, checkedAt: new Date(now).toISOString() });
  function plan(preparedId = id) {
    const manifest = { filmId: preparedId, title: 'Fictional garden', targetDurationSeconds: 15, shots: [{ id: 'shot-001' }] };
    const job = { id: preparedId, ownerHash: digest(email), filmId: preparedId, manifest, manifestHash: digest(JSON.stringify(manifest)),
      mode: 'customer', status: 'prepared', shots: [{ id: 'shot-001', status: 'prepared' }], provider: { id: 'fal', model: 'seedance', recipe: 'fixture-seedance-v1' } };
    seed(`production/jobs/${digest(email)}/${preparedId}.json`, job); return job;
  }
  const job = plan(), jobPath = value => `production/jobs/${digest(email)}/${value}.json`;
  const film = {
    getPrepared: async ({ email: owner, id: preparedId }) => {
      if (owner !== email) throw Error('wrong owner');
      return (await read(jobPath(preparedId)))?.value;
    },
    quoteForProductionBudget: async input => {
      quotes.push(input);
      return { ...input, currency: 'USD', providerCostCents: 1000, maximumCostCents: 1000, quoteReference: 'fixture-price-v1',
        expiresAt: new Date(now + 60000).toISOString(), apiVerified: true, qualityVerified: true, commercialTermsVerified: true, ...options.quote };
    },
    status: async ({ id: preparedId }) => ({ ...(await read(jobPath(preparedId))).value, preparationOnly: false }),
    readiness: () => ({ available: true }),
  };
  const funding = {
    reserve: async input => { fundingCalls.push(structuredClone(input)); if (options.fundingFailure) throw Error('private budget response'); return { recheck: async () => true }; },
    verifyReservation: async input => {
      fundingChecks.push(structuredClone(input));
      if (options.fundingVerificationFailure) throw Error('missing original budget hold');
      assert.deepEqual(input, fundingCalls.find(saved => saved.orderId === input.orderId), 'Continuation must verify its exact original allowance');
      return true;
    },
  };
  const deps = { read, write, now: () => now, env: { ...env, ...options.env }, film, funding, pricingSettings: async () => ({ revision: 2, markupBasisPoints: 5000 }),
    headBlob: async pathname => {
      const media = [...records.values()].map(record => record.value.media).find(media => media?.pathname === pathname);
      if (!media || options.missingArtifact) throw Error('not found');
      return { pathname, size: media.sizeBytes, contentType: media.contentType };
    } };
  const service = createFilmPreRenderService(deps);
  const start = (preparedId = id) => service.start(actor, { preparedId, acceptedPriceCents: 1500, productionConsent: true });
  async function complete(preparedId = id) {
    const grant = (await read(preRenderPath(email, preparedId))).value;
    const saved = (await read(jobPath(preparedId))).value, sha256 = digest(`existing demonstration ${preparedId}`);
    const completed = { ...saved, status: 'completed', shots: saved.shots.map(shot => ({ ...shot, status: 'completed' })),
      authorization: { environment: 'production', manifestHash: saved.manifestHash, budgetCents: grant.maximumCostCents, quoteReference: grant.quoteReference },
      media: { pathname: `production/media/${digest(email)}/${preparedId}/${sha256}.mp4`, sha256, contentType: 'video/mp4', sizeBytes: 400, durationSeconds: 15 } };
    seed(jobPath(preparedId), completed); return completed;
  }
  function paid(completed, changes = {}) {
    const grant = records.get(preRenderPath(email, completed.id)).value;
    const order = { id: grant.orderId, customerEmail: email, preparedId: completed.id, manifestHash: completed.manifestHash,
      filmId: completed.filmId, status: 'captured', capturedAt: new Date(now).toISOString(), currency: 'USD', amountCents: 1500, providerCostCents: 1000,
      refundedCents: 0, provider: 'quickbooks', merchantBinding: { environment: 'production', grantId: 'a'.repeat(64), realmId: '12' },
      checkoutMethod: 'quickbooks-hosted-invoice', confirmationSource: 'quickbooks-accounting', invoiceId: '10', balanceCents: 0,
      accountingCheckedAt: new Date(now).toISOString(), accountingPayments: [{ id: '20', allocatedCents: 1500 }],
      deliveryFlow: PRERENDER_FLOW, preRenderGrantId: grant.id, artifactSha256: completed.media.sha256, ...changes };
    seed(`payments/orders/${grant.orderId}.json`, order); return order;
  }
  return { ...deps, service, seed, records, writes, fundingCalls, fundingChecks, quotes, job, plan, start, complete, paid, jobPath, peer: () => createFilmPreRenderService(deps) };
}

function reservedBudgetFixture() {
  const h = fixture(), billingAccount = 'offline-studio';
  let balanceCents = 1000, balanceReads = 0;
  const funding = createFalFunding({ read: h.read, write: h.write, now: h.now,
    env: { FAL_BILLING_KEY: 'offline-billing-read-only', FAL_BILLING_ACCOUNT: billingAccount },
    listBlobs: async ({ prefix }) => ({ blobs: [...h.records.keys()].filter(path => path.startsWith(prefix)).map(pathname => ({ pathname })), hasMore: false }),
    fetchImpl: async (url, request) => {
      assert.equal(url, 'https://api.fal.ai/v1/account/billing?expand=credits'); assert.equal(request.method, 'GET');
      balanceReads++;
      return Response.json({ username: billingAccount, credits: { current_balance: balanceCents / 100, currency: 'USD' } });
    } });
  const film = { ...h.film, getPrepared: async ({ email: owner, id: preparedId }) =>
    (await h.read(`production/jobs/${digest(owner)}/${preparedId}.json`))?.value };
  const service = createFilmPreRenderService({ ...h, film, funding });
  const start = () => service.start(actor, { preparedId: id, acceptedPriceCents: 1500, productionConsent: true });
  async function lease() {
    const path = `production/queue/${digest(email)}/${id}.json`, ticket = (await h.read(path)).value;
    h.seed(path, { ...ticket, lease: { token: 'same-film-worker-lease', expiresAt: now + 60000 } });
    return { email, preparedId: id, manifestHash: h.job.manifestHash, orderId: ticket.orderId };
  }
  return { ...h, service, start, lease, funding, billingAccount, balanceReads: () => balanceReads,
    debit: cents => { balanceCents -= cents; assert.ok(balanceCents >= 0); } };
}

test('an unstarted legacy outline repeating only an ancestor name cannot spend studio credit', async () => {
  const h = fixture(), job = h.job;
  job.manifest.ancestor = 'Ada Sample';
  job.manifest.screenplay = { scenes: [
    { visual: 'A family portrait.', narration: 'Ada Sample. Ada Sample. Ada Sample.', dialogue: '' },
    { visual: 'A family portrait.', narration: '', dialogue: '' },
  ] };
  job.manifestHash = digest(JSON.stringify(job.manifest));
  h.seed(h.jobPath(id), job);
  await assert.rejects(h.start(), { code: 'SCREENPLAY_NEEDS_DEVELOPMENT' });
  assert.equal(h.fundingCalls.length, 0);
  assert.equal(h.quotes.length, 0);
});

test('pre-render creates only a studio grant, budget hold and exact queue ticket; restart is idempotent', async () => {
  const h = fixture(), first = await h.start(); await h.start();
  assert.equal(first.deliveryFlow, PRERENDER_FLOW); assert.equal(first.purchaseReady, false); assert.equal(first.paymentLocked, true);
  assert.equal(h.fundingCalls.length, 1); assert.ok(h.writes.every(path => !path.startsWith('payments/')));
  const grant = (await h.read(preRenderPath(email, id))).value;
  assert.equal(grant.amountCents, 1500); assert.equal(grant.maximumCostCents, 1000);
  assert.notEqual(grant.fundingId, grant.orderId); assert.equal(h.fundingCalls[0].orderId, grant.fundingId);
  const ticket = (await h.read(`production/queue/${digest(email)}/${id}.json`)).value;
  assert.equal(ticket.authorizationKind, PRERENDER_FLOW); assert.equal(ticket.preRenderGrantId, grant.id);
  await assert.rejects(h.service.purchaseQuote({ email, preparedId: id }), error => error.code === 'FILM_NOT_READY_FOR_PAYMENT');
});

test('concurrent different films cannot spend twice for one unpaid customer', async () => {
  const h = fixture(); h.plan(otherId);
  const results = await Promise.allSettled([h.start(), h.peer().start(actor, { preparedId: otherId, acceptedPriceCents: 1500, productionConsent: true })]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(h.fundingCalls.length, 1);
  assert.equal([...h.records.keys()].filter(path => path.startsWith('production/queue/')).length, 1);
});

test('an abandoned completed film stays private and blocks another free film until genuine payment', async () => {
  const h = fixture(); await h.start(); const completed = await h.complete(); h.plan(otherId);
  const view = await preRenderPresentation({ email, id, job: completed, read: h.read, now: h.now });
  assert.equal(view.artifactReady, true); assert.equal(view.purchaseReady, true); assert.equal(view.paymentLocked, true);
  assert.equal(view.mediaUrl, undefined);
  await assert.rejects(h.start(otherId), error => error.code === 'UNPAID_FILM_EXISTS');
  await assert.rejects(requireFinishedFilmPayment({ job: completed, email, actor, read: h.read, now: h.now }));
  h.paid(completed); await h.start(otherId);
  assert.equal(h.fundingCalls.length, 2);
});

test('funding failure cannot queue rendering and does not create any payment record', async () => {
  const h = fixture({ fundingFailure: true }); await assert.rejects(h.start());
  assert.equal([...h.records.keys()].some(path => path.startsWith('production/queue/') || path.startsWith('payments/')), false);
  assert.equal(h.fundingCalls.length, 1);
});

test('an old or stale worker cannot begin prepayment production, and missing private media cannot be sold', async () => {
  for (const health of [{ preRenderAuthorizationVersion: undefined }, { checkedAt: new Date(now - 180001).toISOString() }, { recipe: 'old-recipe' }]) {
    const h=fixture(),path='production/worker-health.json';
    h.seed(path,{...(await h.read(path)).value,...health});
    await assert.rejects(h.start(),error=>error.code==='PRERENDER_WORKER_REQUIRED');assert.equal(h.fundingCalls.length,0);
    assert.equal([...h.records.keys()].some(path=>path.startsWith('production/queue/')),false);
  }
  const h=fixture({missingArtifact:true});await h.start();await h.complete();
  await assert.rejects(h.service.purchaseQuote({email,preparedId:id}),error=>error.code==='FILM_NOT_READY_FOR_PAYMENT');
  assert.equal([...h.records.keys()].some(path=>path.startsWith('payments/')),false);
});

test('a saved staged grant waits for both worker capabilities before reserving or enqueuing', async () => {
  const h = fixture(), path = 'production/worker-health.json', health = (await h.read(path)).value;
  const manifest = { ...h.job.manifest, productionPlan: { provider: 'seedance', pacingVersion: 1, stagingVersion: 1 } };
  h.seed(h.jobPath(id), { ...h.job, manifest, manifestHash: digest(JSON.stringify(manifest)) });
  for (const capabilities of [{}, { pacedSpeechVersion: 1 }, { stagingVersion: 1 }]) {
    h.seed(path, { ...health, ...capabilities });
    await assert.rejects(h.start(), error => error.code === 'PRERENDER_WORKER_REQUIRED');
    assert.ok((await h.read(preRenderPath(email, id)))?.value);
    assert.equal(h.records.has(`production/queue/${digest(email)}/${id}.json`), false);
    assert.equal(h.fundingCalls.length, 0);
  }
  h.seed(path, { ...health, pacedSpeechVersion: 1, stagingVersion: 1 });
  await h.start();
  assert.equal(h.fundingCalls.length, 1);
  h.seed(path, health);
  await h.start();
  assert.equal(h.fundingCalls.length, 1);
  assert.equal(h.quotes.length, 1);
});

test('a grounded film waits for a supporting worker before reserving, while a briefly old worker cannot restart an admitted film', async () => {
  const h=fixture(), path='production/worker-health.json';
  const health={...(await h.read(path)).value, pacedSpeechVersion:1, stagingVersion:1};
  const manifest={...h.job.manifest, productionPlan:{provider:'seedance',pacingVersion:1,stagingVersion:1,cutGroundingVersion:2}};
  h.seed(h.jobPath(id),{...h.job,manifest,manifestHash:digest(JSON.stringify(manifest))});
  h.seed(path,health);
  await assert.rejects(h.start(),{code:'PRERENDER_WORKER_REQUIRED'});
  assert.equal(h.fundingCalls.length,0);
  h.seed(path,{...health,cutGroundingVersion:2});
  await h.start();
  h.seed(path,health);await h.start();
  assert.equal(h.fundingCalls.length,1);
});

test('a worker rollback after a routed grant is saved blocks the hold and ticket until routing returns', async () => {
  const path = 'production/worker-health.json', grantPath = preRenderPath(email, id);
  const queuePath = `production/queue/${digest(email)}/${id}.json`;
  const h = fixture({ afterWrite: saved => { if (saved === grantPath) h.seed(path, rollback); } });
  const rollback = { ...(await h.read(path)).value, pacedSpeechVersion: 1, stagingVersion: 1, cutGroundingVersion: 2 };
  const ready = { ...rollback, engineRoutingVersion: 1 };
  const manifest = { ...h.job.manifest, productionPlan: { provider: 'seedance', version: 1,
    pacingVersion: 1, stagingVersion: 1, cutGroundingVersion: 2, engineRoutingVersion: 1 } };
  h.seed(h.jobPath(id), { ...h.job, manifest, manifestHash: digest(JSON.stringify(manifest)) });
  h.seed(path, ready);
  await assert.rejects(h.start(), { code: 'PRERENDER_WORKER_REQUIRED' });
  const grant = (await h.read(grantPath)).value;
  for (const engineRoutingVersion of ['1', 2]) {
    h.seed(path, { ...rollback, engineRoutingVersion });
    await assert.rejects(h.start(), { code: 'PRERENDER_WORKER_REQUIRED' });
  }
  assert.equal(h.fundingCalls.length, 0);
  assert.equal(h.records.has(queuePath), false);
  h.seed(path, ready);
  await h.start();
  assert.equal(h.quotes.length, 1);
  assert.equal(h.fundingCalls.length, 1);
  assert.equal(h.fundingCalls[0].orderId, grant.fundingId);
  assert.equal((await h.read(queuePath)).value.preRenderGrantId, grant.id);
});

for (const capability of ['sceneSeparationVersion', 'shotContinuityVersion'])
test(`an older worker missing ${capability} cannot reserve credit on a grant retry`, async () => {
  const path = 'production/worker-health.json', grantPath = preRenderPath(email, id);
  const queuePath = `production/queue/${digest(email)}/${id}.json`;
  const h = fixture({ afterWrite: saved => { if (saved === grantPath) h.seed(path, rollback); } });
  const versions = { stagingVersion: 1, cutGroundingVersion: 2, engineRoutingVersion: 1, sceneSeparationVersion: 1 };
  if (capability === 'shotContinuityVersion') versions.shotContinuityVersion = 1;
  const ready = { ...(await h.read(path)).value, pacedSpeechVersion: 1, ...versions };
  const rollback = { ...ready };
  delete rollback[capability];
  const manifest = { ...h.job.manifest, productionPlan: { provider: 'seedance', version: 1, pacingVersion: 1,
    ...versions } };
  h.seed(h.jobPath(id), { ...h.job, manifest, manifestHash: digest(JSON.stringify(manifest)) });
  h.seed(path, ready);
  await assert.rejects(h.start(), { code: 'PRERENDER_WORKER_REQUIRED' });
  for (const version of ['1', 2]) {
    h.seed(path, { ...rollback, [capability]: version });
    await assert.rejects(h.start(), { code: 'PRERENDER_WORKER_REQUIRED' });
  }
  assert.equal(h.fundingCalls.length, 0);
  assert.equal(h.records.has(queuePath), false);
  h.seed(path, ready);
  await h.start();
  assert.equal(h.quotes.length, 1);
  assert.equal(h.fundingCalls.length, 1);
  assert.equal((await h.read(queuePath)).value.preRenderGrantId, (await h.read(grantPath)).value.id);
});

test('orchestral funding waits for the exact score capability while a frozen chamber film still accepts its legacy worker', async () => {
  for (const version of [1,2]) {
    const h=fixture(), path='production/worker-health.json';
    const health={...(await h.read(path)).value,pacedSpeechVersion:1,stagingVersion:1,trailerScoreVersion:1};
    const manifest={...h.job.manifest,productionPlan:{provider:'seedance',pacingVersion:1,stagingVersion:1,trailerScoreVersion:version}};
    h.seed(h.jobPath(id),{...h.job,manifest,manifestHash:digest(JSON.stringify(manifest))});
    h.seed(path,health);
    if (version===2) {
      for (const capabilities of [{},{trailerScoreVersions:[1]},{trailerScoreVersions:'1,2'}]) {
        h.seed(path,{...health,...capabilities});
        await assert.rejects(h.start(),{code:'PRERENDER_WORKER_REQUIRED'});
        assert.equal(h.fundingCalls.length,0);
      }
      h.seed(path,{...health,trailerScoreVersions:[1,2]});
    }
    await h.start();
    assert.equal(h.fundingCalls.length,1);
  }
});

test('price drift, absent consent, suspended accounts, restricted access and existing orders stop before expense', async () => {
  for (const change of [{ acceptedPriceCents: 1400 }, { productionConsent: false }]) {
    const h = fixture();
    await assert.rejects(h.service.start(actor, { preparedId: id, acceptedPriceCents: 1500, productionConsent: true, ...change }));
    assert.equal(h.fundingCalls.length, 0); assert.equal(h.writes.length, 0);
  }
  for (const access of ['owner', 'invalid']) {
    const h = fixture({ env: { LINEAGE_PAYMENT_ACCESS: access } });
    await assert.rejects(h.start(), error => error.code === 'PRODUCTION_ACCESS_REQUIRED'); assert.equal(h.fundingCalls.length, 0);
  }
  const h = fixture(); h.seed(userPath(email), { ...actor, status: 'suspended' }); await assert.rejects(h.start()); assert.equal(h.writes.length, 0);
  const old = fixture(); old.seed(`payments/orders/${digest(`${email}:production:${old.job.manifestHash}`)}.json`, { status: 'awaiting-payment' });
  await assert.rejects(old.start(), error => error.code === 'ORDER_ALREADY_EXISTS'); assert.equal(old.fundingCalls.length, 0);
});

test('provider authorization derives the exact trusted queue grant and never falls back to a sale', async () => {
  const h = fixture(); await h.start();
  const grant = (await h.read(preRenderPath(email, id))).value;
  const input = { email, preparedId: id, manifestHash: h.job.manifestHash, orderId: grant.orderId };
  const ticketPath = `production/queue/${digest(email)}/${id}.json`;
  h.seed(ticketPath, { ...(await h.read(ticketPath)).value, lease: { token: 'active-worker-lease', expiresAt: now + 60000 } });
  let payments = 0;
  const deps = { read: h.read, preRenderService: h.service, paymentService: { authorizeProduction: async () => { payments++; return {}; } } };
  const permission = await authorizeFilmProduction(input, deps);
  assert.equal(permission.allowed, true); assert.equal(permission.fictionalOnly, false); assert.equal(permission.budgetCents, 1000);
  assert.equal(payments, 0); assert.equal(h.fundingCalls.length, 1); assert.equal(h.fundingChecks.length, 1);
  await authorizeFilmProduction(input, { ...deps, spending: false });
  assert.equal(h.fundingCalls.length, 1, 'Neither video nor visual/finishing permission reserves the original budget again');
  assert.equal(h.fundingChecks.length, 2, 'Both video and visual/finishing permission verify the existing exact hold');
  await assert.rejects(authorizeFilmProduction({ ...input, manifestHash: 'b'.repeat(64) }, deps)); assert.equal(payments, 0);
  h.seed(userPath(email), { ...actor, status: 'suspended' }); await assert.rejects(authorizeFilmProduction(input, deps)); assert.equal(payments, 0);
});

test('an admitted film continues after provider debits without rechecking the full balance, while new admission stays blocked', async () => {
  const h = reservedBudgetFixture(); await h.start(); const input = await h.lease();
  assert.equal(h.balanceReads(), 1);
  const ledgerBefore = structuredClone(h.records.get(FAL_FUNDING_PATH)), writesBefore = h.writes.length;
  h.debit(600); // The provider charged part of this already-reserved $10 allowance.
  for (const spending of [true, false]) {
    const permission = await h.service.authorize(input, { spending });
    assert.equal(permission.allowed, true); assert.equal(permission.budgetCents, 1000);
  }
  assert.equal(h.balanceReads(), 1, 'Continuing the same film must not require its spent budget to remain in the wallet');
  assert.equal(h.writes.length, writesBefore, 'Reservation verification is read-only');
  assert.deepEqual(h.records.get(FAL_FUNDING_PATH), ledgerBefore);

  const nextActor = { ...actor, email: 'next-customer@example.invalid' }, next = h.plan(otherId);
  h.seed(userPath(nextActor.email), nextActor);
  h.seed(`production/jobs/${digest(nextActor.email)}/${otherId}.json`, { ...next, ownerHash: digest(nextActor.email) });
  await assert.rejects(h.service.start(nextActor, { preparedId: otherId, acceptedPriceCents: 1500, productionConsent: true }),
    error => error.code === 'FAL_FUNDING_UNAVAILABLE');
  assert.equal(h.balanceReads(), 2, 'A new admission still checks the available provider balance');
  assert.equal(h.records.has(`production/queue/${digest(nextActor.email)}/${otherId}.json`), false);
  assert.deepEqual(h.records.get(FAL_FUNDING_PATH), ledgerBefore, 'Rejected admission cannot change the existing allowance');
  assert.equal([...h.records.keys()].some(path => path.startsWith('payments/')), false);
  assert.equal((await h.service.authorize(input)).allowed, true, 'Failed new admission does not revoke an exact active reservation');
  assert.equal(h.balanceReads(), 2);
});

test('missing, released, foreign-account or changed durable holds block both video and visual authorization', async () => {
  const changes = [
    h => h.records.delete(FAL_FUNDING_PATH),
    h => { const ledger = h.records.get(FAL_FUNDING_PATH).value; ledger.entries = []; },
    h => { h.records.get(FAL_FUNDING_PATH).value.account = 'another-studio'; },
    h => { h.records.get(FAL_FUNDING_PATH).value.entries[0].maximumCostCents = 999; },
    h => { h.records.get(FAL_FUNDING_PATH).value.entries[0].ownerHash = digest('other@example.invalid'); },
    h => { h.records.get(FAL_FUNDING_PATH).value.entries[0].preparedId = otherId; },
    h => { h.records.get(FAL_FUNDING_PATH).value.entries[0].manifestHash = 'b'.repeat(64); },
    h => { h.records.get(FAL_FUNDING_PATH).value.entries[0].quoteId = 'b'.repeat(64); },
    h => {
      const entry = h.records.get(FAL_FUNDING_PATH).value.entries[0];
      h.seed(`production/fal/funding-releases/${entry.orderId}/${entry.quoteId}.json`, { version: 1,
        kind: 'unattempted-funding-cycle-release', orderId: entry.orderId, ownerHash: entry.ownerHash,
        preparedId: entry.preparedId, manifestHash: entry.manifestHash, quoteId: entry.quoteId,
        releaseId: otherId, releasedAt: new Date(now).toISOString() });
    },
  ];
  for (const change of changes) {
    const h = reservedBudgetFixture(); await h.start(); const input = await h.lease(); change(h);
    const writesBefore = h.writes.length, balanceReadsBefore = h.balanceReads();
    for (const spending of [true, false]) await assert.rejects(h.service.authorize(input, { spending }),
      error => error.code === 'FAL_FUNDING_UNAVAILABLE');
    assert.equal(h.balanceReads(), balanceReadsBefore); assert.equal(h.writes.length, writesBefore);
  }
});

test('verified film price survives later pricing changes; only exact paid artifact unlocks', async () => {
  const h = fixture(); await h.start(); const completed = await h.complete();
  const quote = await h.service.purchaseQuote({ email, preparedId: id });
  assert.equal(quote.amountCents, 1500); assert.equal(quote.artifactSha256, completed.media.sha256);
  const q = { ...quote, customerEmail: email };
  await h.service.verifyPurchase(q);
  await assert.rejects(h.service.verifyPurchase({ ...q, artifactSha256: 'b'.repeat(64) }));
  for (const change of [{ status: 'awaiting-payment' }, { accountingPayments: [] }, { artifactSha256: 'b'.repeat(64) }, { preRenderGrantId: 'c'.repeat(64) }, { refundedCents: 1500 }]) {
    h.paid(completed, change); await assert.rejects(requireFinishedFilmPayment({ job: completed, email, actor, read: h.read, now: h.now }));
  }
  h.paid(completed);
  await requireFinishedFilmPayment({ job: completed, email, actor, read: h.read, now: h.now });
  assert.equal((await preRenderPresentation({ email, id, job: completed, read: h.read, now: h.now })).paymentLocked, false);
});

test('completed unpaid pre-render reports completion without pretending playback is unlocked', async () => {
  const h = fixture(); await h.start(); await h.complete();
  const queue = createProductionQueue({ read: h.read, write: h.write, now: h.now, film: h.film });
  const view = await queue.status({ email, id });
  assert.equal(view.status, 'completed'); assert.equal(view.artifactReady, true); assert.equal(view.purchaseReady, true);
  assert.equal(view.mediaReady, false); assert.notEqual(view.needsAttention, true);
});

async function interruptedFilm({ historical = false, rejection = true, replacement = 'completed', ambiguousSibling = false } = {}) {
  const h = fixture(), calls = { submits: [], collects: [], replacements: 0, authorizations: [], assemblies: 0 };
  let time = now, service;
  const fingerprint = digest('fictional declined prompt'), sourceRequestId = 'offline-source';
  const output = (shot, filename) => ({ url: `https://media.example.invalid/${filename}.mp4`, contentType: 'video/mp4', sizeBytes: 100, durationSeconds: shot.targetDurationMs / 1000 });
  const adapter = { id: 'fal', model: 'seedance', modelVersion: SEEDANCE_RECIPE_VERSION, available: true, environment: 'production', maxConcurrentShots: 4,
    outputHosts: ['media.example.invalid'], evidence: { apiVerified: true, qualityVerified: true, commercialTermsVerified: true, reconciliationVerified: true },
    validateManifest: async () => ({ ready: true, maximumCostCents: 1000 }),
    quote: async ({ manifestHash }) => ({ manifestHash, currency: 'USD', providerCostCents: 1000, quoteReference: 'offline-price', expiresAt: new Date(time + 60000).toISOString() }),
    submitShot: async input => { assert.equal(await input.authorizeSpend(), true); calls.submits.push(input.shot.id); return { status: 'queued', providerJobId: input.shot.id }; },
    reconcileShot: async () => assert.fail('An uncertain submission must never be repeated.'),
    pollShot: async input => ({ providerJobId: input.shot.id, ...(input.shot.id === 'shot-001' ? { status: 'completed', output: output(input.shot, input.shot.id) } : { status: 'failed' }) }),
    pollAcceptedShot: async input => {
      assert.equal(input.authorizeSpend, undefined); calls.collects.push(input.shot.id);
      if (ambiguousSibling && input.shot.id === 'shot-003') return { status: 'uncertain', providerJobId: input.shot.id };
      if (input.shot.id === 'shot-004' && calls.collects.filter(id => id === input.shot.id).length === 1)
        return { status: 'processing', providerJobId: input.shot.id };
      return { status: 'completed', providerJobId: input.shot.id, output: output(input.shot, input.shot.id) };
    },
    classifyPolicyShot: async () => rejection ? { failureType: 'content_policy_violation', operationIdentity: digest('source'), sourceIdentity: digest('source'), sourceRequestId, fingerprint } : null,
    runApprovedCutaway: async (input, { alternativeId, authorizeReplacement }) => {
      assert.equal(input.shot.id, 'shot-002');
      const recovery = { alternativeId, originalIdentity: digest('source'), sourceIdentity: digest('source'), sourceRequestId,
        fingerprint, operationIdentity: digest('replacement'), inputHash: digest('fictional-landscape') };
      if (!calls.replacements) {
        assert.equal(await authorizeReplacement({ ...recovery, productionId: input.productionId, manifestHash: input.manifestHash, shotId: input.shot.id, maximumCostCents: 600 }), true);
        calls.replacements++;
        return { status: 'queued', providerJobId: input.providerJobId, recovery };
      }
      return { status: replacement, providerJobId: input.providerJobId, recovery, output: output(input.shot, 'alternate') };
    } };
  const clock = () => time;
  const film = createFilmProductionService({ readRecordImpl: h.read, writeRecordImpl: h.write, adapter, now: clock,
    authorize: ({ email, id, manifestHash, authorizationReference }) => service.authorize({ email, preparedId: id, manifestHash, orderId: authorizationReference }),
    verifyAssembledMedia: async ({ artifact }) => artifact });
  service = createFilmPreRenderService({ ...h, film, now: clock });
  const queue = createProductionQueue({ read: h.read, write: h.write, film, now: clock,
    authorizeCutaway: async input => {
      const current = await film.getPrepared({ email, id: input.id });
      assert.equal(current.prerenderCutaway.state, 'planned'); assert.equal(current.shots[3].status, 'queued');
      assert.equal(calls.collects.length, 0, 'Start replacement before waiting for accepted siblings');
      calls.authorizations.push(input); return true;
    } });
  const project = fictionalOperatorProject(); project.duration = 32; project.scenes.push({ ...project.scenes[0], title: 'Fictional fourth scene' });
  // Four equal eight-second cuts exercise the interrupted-sibling queue below.
  const lines = ['They loosen the soil.', 'Rain fills the furrows.', 'The first shoots appear.', 'They gather the harvest.'];
  project.scenes.forEach((scene, index) => { scene.narration = lines[index]; scene.dialogue = ''; });
  h.seed('production/worker-health.json', { version: 1, ready: true, model: 'seedance', recipe: SEEDANCE_RECIPE_VERSION,
    preRenderAuthorizationVersion: 1, deliveryChecksVersion: 1, pacedSpeechVersion: 1, stagingVersion: 1, cutGroundingVersion: 2, trailerVersion:1,trailerScoreVersion:1,checkedAt: new Date(time).toISOString() });
  const plan = await film.prepare({ email, project, idempotencyKey: 'four-scene-offline-recovery', preparationConsent: true });
  await service.start(actor, { preparedId: plan.id, productionConsent: true, acceptedPriceCents: 1500 });
  const ticketPath = `production/queue/${digest(email)}/${plan.id}.json`, jobPath = h.jobPath(plan.id);
  const run = async () => { time += 400_000; return queue.runTicket(ticketPath, { assemble: async ({ job }) => {
    calls.assemblies++; const sha256 = digest('fictional final MP4');
    return { playable: true, manifestHash: job.manifestHash, pathname: `production/media/${digest(email)}/${plan.id}/${sha256}.mp4`,
      sha256, contentType: 'video/mp4', sizeBytes: 100, durationSeconds: project.duration, width: 1920, height: 1080, frameRate: 24 };
  } }); };
  const saved = async () => (await h.read(jobPath)).value;
  for (let turn = 0; turn < 5; turn++) await run();
  if (historical) {
    time += 400_000;
    await film.advance({ email, id: plan.id, actor });
    h.seed(ticketPath, { ...(await h.read(ticketPath)).value, state: 'attention', lastResult: 'REVIEW_REQUIRED' });
  }
  const original = (await saved()).shots;
  return { h, plan, queue, run, saved, calls, original, ticketPath, jobPath };
}

async function remainingOriginalsFixture({ ambiguous, unconfirmed = false, revoke = false, planStudioInsert } = {}) {
  const h = fixture(), submits = [], holds = [], checks = [];
  let time = now, service;
  const original = h.job, shots = Array.from({length:12}, (_,i) => ({id:'shot-' + String(i+1).padStart(3,'0'), targetDurationMs:5000}));
  const manifest = { ...original.manifest, targetDurationSeconds:60, productionPlan:{provider:'seedance'}, shots };
  const manifestHash = digest(JSON.stringify(manifest)), recipe = original.provider.recipe;
  const rows = shots.map(shot => ({id:shot.id,status:'prepared',requestKey:digest(`${id}:${manifestHash}:${shot.id}`)}));
  const key = row => digest(`${recipe}:seedance:${row.requestKey}`);
  const output = i => ({url:'https://media.example.invalid/'+i+'.mp4',contentType:'video/mp4',sizeBytes:100,durationSeconds:5});
  h.seed(h.jobPath(id), { ...original, manifest, manifestHash, shots:rows });
  const adapter = { id:'fal',model:'seedance',modelVersion:recipe,available:true,environment:'production',maxConcurrentShots:4,
    outputHosts:['media.example.invalid'], evidence:{apiVerified:true,qualityVerified:true,commercialTermsVerified:true,reconciliationVerified:true},
    validateManifest:async()=>({ready:true,maximumCostCents:7200}),
    quote:async()=>({manifestHash,currency:'USD',providerCostCents:7200,quoteReference:'established-price',expiresAt:new Date(time+60000).toISOString()}),
    classifyPolicyShot:async({providerJobId})=>unconfirmed ? null : {failureType:'content_policy_violation',operationIdentity:providerJobId.slice(4)},
    submitShot:async input=>{
      assert.ok(await input.authorizeSpend()); assert.equal(input.budgetCents,7200);
      assert.ok(!submits.includes(input.shot.id)); submits.push(input.shot.id);
      return {status:'queued',providerJobId:'fal-'+digest(`${recipe}:seedance:${input.idempotencyKey}`)};
    },
    pollAcceptedShot:async({shot,providerJobId})=>({status:'completed',providerJobId,output:output(shot.id)}),
    runApprovedCutaway:async()=>assert.fail('No further video replacements'),
    pollShot:async()=>assert.fail('Only the bound GET collection is needed'), reconcileShot:async()=>assert.fail('No resubmissions')
  };
  const film=createFilmProductionService({readRecordImpl:h.read,writeRecordImpl:h.write,now:()=>time,adapter,planStudioInsert,
    authorize:({email,id,manifestHash,authorizationReference,originalShotId,ticketLeaseToken})=>
      service.authorize({email,preparedId:id,manifestHash,orderId:authorizationReference,originalShotId,ticketLeaseToken})});
  service=createFilmPreRenderService({...h,film,now:()=>time,funding:{
    reserve:async input=>{holds.push(structuredClone(input));return {recheck:async()=>true}},
    verifyReservation:async input=>{checks.push(input);assert.deepEqual(input,holds[0]);return !revoke}
  }});
  await service.start(actor,{preparedId:id,productionConsent:true,acceptedPriceCents:10800});
  const grant=(await h.read(preRenderPath(email,id))).value, path='production/queue/'+digest(email)+'/'+id+'.json';
  for (let i=0;i<4;i++) {
    const row=rows[i]; row.providerJobId='fal-'+key(row);
    if (i===0 || i===3) { row.status='failed';row.failureCode='FAL_CONTENT_POLICY_VIOLATION'; }
    else {row.status='completed';row.output=output(row.id);}
  }
  if (ambiguous==='unknown') rows[5].status='uncertain';
  if (ambiguous==='operation') h.seed(falRequestPath(key(rows[4])),{state:'submitting',identity:key(rows[4])});
  const saved={...original,status:'failed',manifest,manifestHash,shots:rows,
    authorization:{environment:'production',manifestHash,budgetCents:7200,quoteReference:grant.quoteReference}};
  h.seed(h.jobPath(id),saved);
  h.seed(path,{...(await h.read(path)).value,state:'attention',lastResult:'PRERENDER_SHOT_FAILED'});
  const queue=createProductionQueue({read:h.read,write:h.write,film,now:()=>time});
  const run=()=>{time+=400000;return queue.runTicket(path,{assemble:async()=>assert.fail('Failed originals cannot reach assembly')})};
  return {h,originalRows:structuredClone(rows),run,service,film,path,submits,holds,checks};
}

test('an old attention ticket submits eight remaining original cuts once under its unchanged studio grant',async()=>{
  const f=await remainingOriginalsFixture();
  const racers=await Promise.all([f.run(),f.run()]);assert.ok(racers.some(result=>result.state==='skipped'));
  for(let i=0;i<20;i++) if((await f.run()).state==='skipped') break;
  const saved=await f.film.getPrepared({email,id}), ticket=(await f.h.read(f.path)).value;
  assert.deepEqual(f.submits,f.originalRows.slice(4).map(row=>row.id));
  assert.deepEqual(saved.shots.slice(0,4),f.originalRows.slice(0,4));
  assert.equal(saved.shots.filter(row=>row.status==='completed').length,10);
  assert.equal(saved.status,'failed'); assert.equal(ticket.state,'attention'); assert.equal(f.holds.length,1);
  assert.ok(f.checks.length>=16); assert.equal(ticket.originalRecoveryChecked,true);
  assert.equal([...f.h.records.keys()].some(path=>path.startsWith('payments/')),false);
});

test('ambiguous existing operations, missing policy proof or absent original funding prevent new submissions',async()=>{
  for(const options of [{ambiguous:'unknown'},{ambiguous:'operation'},{unconfirmed:true},{revoke:true}]) {
    const f=await remainingOriginalsFixture(options);
    for(let i=0;i<3;i++) if((await f.run()).state==='skipped') break;
    assert.deepEqual(f.submits,[]);assert.equal(f.holds.length,1);
    assert.deepEqual((await f.film.getPrepared({email,id})).shots,f.originalRows);
  }
});

test('only a live insert-capable worker can bind the separately proven local asset and resume the original manifest',async()=>{
  const plans=[];
  const f=await remainingOriginalsFixture({planStudioInsert:async input=>{
    plans.push(input);
    const marker={originalShot:structuredClone(input.job.shots[3])};
    return {marker,output:{kind:'studio-insert',assetId:'fictional-interior',sha256:digest('fixture asset'),sizeBytes:80,
      contentType:'video/mp4',durationSeconds:5},shotBinding:digest(JSON.stringify(marker))};
  }});
  const job=await f.film.getPrepared({email,id}), original4=structuredClone(job.shots[3]);
  job.prerenderCutaway={state:'completed',shotId:job.shots[0].id};
  job.shots[0]={...job.shots[0],status:'completed',recovery:{originalShot:f.originalRows[0]},output:job.shots[1].output};
  delete job.shots[0].failureCode;
  f.h.seed(f.h.jobPath(id),job);
  const input={email,id,manifestHash:job.manifestHash,ticketLeaseToken:'exact-queue-lease',stillOwned:async()=>true};
  assert.equal(await f.film.bindStudioInsert(input),'ineligible'); assert.equal(plans.length,0);
  const health=(await f.h.read('production/worker-health.json')).value;
  f.h.seed('production/worker-health.json',{...health,pacedSpeechVersion:1,stagingVersion:1,studioInsertVersion:1});
  assert.equal(await f.film.bindStudioInsert({...input,stillOwned:async()=>false}),'ineligible');
  assert.equal(await f.film.bindStudioInsert(input),'progress');
  const saved=await f.film.getPrepared({email,id});
  assert.equal(saved.status,'processing'); assert.equal(saved.shots[3].status,'completed');
  assert.equal(saved.shots[3].providerJobId,original4.providerJobId); assert.deepEqual(saved.studioInsert.originalShot,original4);
  assert.equal(saved.shots[3].recovery,undefined); assert.deepEqual(saved.shots[0],job.shots[0]);
  assert.equal(saved.manifestHash,job.manifestHash); assert.deepEqual(f.submits,[]); assert.deepEqual(f.checks,[]);
  assert.equal(await f.film.bindStudioInsert(input),'ineligible'); assert.equal(plans.length,1);
});

test('new and previously stopped unpaid films collect accepted siblings and assemble exactly one confirmed alternative', async () => {
  for (const historical of [false, true]) {
    const f = await interruptedFilm({ historical });
    await f.run();
    const started = await f.saved();
    assert.equal(f.calls.replacements, 1); assert.equal(started.prerenderCutaway.state, 'processing');
    assert.equal(started.shots[3].status, 'processing');
    const status = await f.queue.status({ email, id: f.plan.id });
    assert.equal(status.status, 'processing'); assert.equal(status.progress.stage, 'creating'); assert.ok(status.progress.percent > 10);
    assert.doesNotMatch(JSON.stringify(status), /unpopulated-landscape|offline-source|fictional-landscape/);
    for (let turn = 0; turn < 10 && (await f.saved()).status !== 'completed'; turn++) await f.run();
    const job = await f.saved();
    assert.equal(job.status, 'completed'); assert.equal(f.calls.assemblies, 1);
    assert.deepEqual(f.calls.submits, ['shot-001', 'shot-002', 'shot-003', 'shot-004']);
    assert.deepEqual(f.calls.collects, ['shot-003', 'shot-004', 'shot-004']);
    assert.deepEqual(job.shots[0], f.original[0]);
    assert.deepEqual(job.prerenderCutaway.originalShot, started.shots[1]);
    assert.equal(job.prerenderCutaway.originalShot.status, 'failed');
    assert.equal(job.shots[1].recovery.originalIdentity, digest('source'));
    assert.match(job.shots[1].output.url, /alternate\.mp4$/);
    assert.equal(f.calls.replacements, 1); assert.equal(f.calls.authorizations.length, 1);
    assert.equal(f.calls.authorizations[0].id, f.plan.id); assert.ok(f.calls.authorizations[0].leaseToken);
    assert.equal([...f.h.records.keys()].some(key => key.startsWith('payments/')), false);
    assert.deepEqual(await f.run(), { state: 'skipped' });
  }
});

test('uncertain siblings and replacement responses retain their identities; unbound and non-policy failures stop without new work', async () => {
  for (const options of [{ rejection: false }, { ambiguousSibling: true }, { replacement: 'uncertain' }, { replacement: 'failed' }, { legacy: true }]) {
    const f = await interruptedFilm({ ...options, historical: true });
    if (options.legacy) {
      const ticket = (await f.h.read(f.ticketPath)).value; delete ticket.authorizationKind; f.h.seed(f.ticketPath, ticket);
    }
    for (let attempt = 0; attempt < 25; attempt++) if ((await f.run()).state === 'skipped') break;
    const job = await f.saved();
    assert.equal(job.status, 'failed');
    if (!options.ambiguousSibling) { assert.equal(job.shots[1].status, 'failed'); assert.equal(job.shots[1].output, undefined); }
    assert.equal(f.calls.assemblies, 0); assert.equal(f.calls.submits.length, 4);
    assert.equal(f.calls.replacements, options.replacement || options.ambiguousSibling ? 1 : 0);
    assert.deepEqual(await f.run(), { state: 'skipped' });
    if (options.ambiguousSibling) { assert.equal(job.shots[2].status, 'uncertain'); assert.equal(job.shots[3].status, 'completed'); }
    if (options.legacy) assert.equal(f.calls.collects.length, 0);
  }
});

test('real production and queue services render the immutable unpaid plan once, verify assembly, then wait for purchase', async () => {
  const h=fixture();let time=now,submits=0,polls=0,assemblies=0,reservations=0,reservationChecks=0,reservedInput,preRender;
  const adapter={id:'fal',model:'seedance',modelVersion:SEEDANCE_RECIPE_VERSION,available:true,environment:'production',outputHosts:['media.example.invalid'],
    evidence:{apiVerified:true,qualityVerified:true,commercialTermsVerified:true,reconciliationVerified:true},
    validateManifest:async()=>({ready:true,maximumCostCents:1000}),
    quote:async({manifestHash})=>({manifestHash,currency:'USD',providerCostCents:1000,quoteReference:'exact-studio-execution',
      expiresAt:new Date(time+60000).toISOString()}),
    submitShot:async request=>{assert.equal(await request.authorizeSpend(),true);submits++;return{status:'queued',providerJobId:request.shot.id};},
    reconcileShot:async()=>assert.fail('No uncertain result is injected'),
    pollShot:async({shot})=>{polls++;return{status:'completed',providerJobId:shot.id,output:{url:'https://media.example.invalid/demo.mp4',
      contentType:'video/mp4',sizeBytes:400,durationSeconds:shot.targetDurationMs/1000}};}};
  const film=createFilmProductionService({readRecordImpl:h.read,writeRecordImpl:h.write,now:()=>time,adapter,
    authorize:({email,id,manifestHash,authorizationReference})=>preRender.authorize({email,preparedId:id,manifestHash,orderId:authorizationReference}),
    verifyAssembledMedia:async({artifact})=>artifact});
  preRender=createFilmPreRenderService({...h,film,now:()=>time,funding:{
    reserve:async input=>{reservations++;reservedInput=structuredClone(input);return{recheck:async()=>true};},
    verifyReservation:async input=>{reservationChecks++;assert.deepEqual(input,reservedInput);return true;},
  }});
  h.seed('production/worker-health.json',{version:1,ready:true,model:'seedance',recipe:SEEDANCE_RECIPE_VERSION,
    preRenderAuthorizationVersion:1,deliveryChecksVersion:1,pacedSpeechVersion:1,stagingVersion:1,cutGroundingVersion:2,trailerVersion:1,trailerScoreVersion:1,checkedAt:new Date(time).toISOString()});
  const plan=await film.prepare({email,project:fictionalOperatorProject(),idempotencyKey:'new-render-first-pipeline',preparationConsent:true});
  await preRender.start(actor,{preparedId:plan.id,productionConsent:true,acceptedPriceCents:1500});
  const queue=createProductionQueue({read:h.read,write:h.write,film,now:()=>time}),path=`production/queue/${digest(email)}/${plan.id}.json`;
  const sha256=digest('in-memory verified demonstration');
  const assemble=async({job})=>{assemblies++;assert.equal([...h.records.keys()].some(path=>path.startsWith('payments/')),false);
    return{playable:true,manifestHash:job.manifestHash,pathname:`production/media/${digest(email)}/${plan.id}/${sha256}.mp4`,
      audioReview: nativeSpeechReceipt(job.manifest, job.manifestHash, sha256),
      sha256,contentType:'video/mp4',sizeBytes:400,durationSeconds:15,width:1920,height:1080,frameRate:24};};
  for(let pass=0;pass<12&&(await film.getPrepared({email,id:plan.id})).status!=='completed';pass++) {
    await queue.runTicket(path,{assemble});time+=6000;
  }
  const completed=await film.getPrepared({email,id:plan.id}),status=await queue.status({email,id:plan.id});
  assert.equal(completed.status,'completed');assert.equal(submits,plan.shotCount);assert.equal(polls,plan.shotCount);assert.equal(assemblies,1);
  assert.equal(status.purchaseReady,true);assert.equal(status.mediaReady,false);assert.equal(status.paymentLocked,true);
  assert.equal([...h.records.keys()].some(path=>path.startsWith('payments/')),false);
  assert.equal(reservations,1,'The whole pipeline reserves only once before admission');
  assert.ok(reservationChecks>=submits,'Every new provider submission verifies the original allowance');
  await queue.runTicket(path,{assemble});assert.equal(submits,plan.shotCount);assert.equal(assemblies,1);
  const quote=await preRender.purchaseQuote({email,preparedId:plan.id});assert.equal(quote.artifactSha256,sha256);
});

test('worker web authorization requires the matching new queue lease and preserves legacy payment dispatch', async () => {
  const h=fixture();await h.start();
  const job={...h.job,manifest:{...h.job.manifest,productionPlan:{provider:'seedance',version:1}},
    provider:{id:'fal',model:'seedance',recipe:SEEDANCE_RECIPE_VERSION}};
  // A separately prepared, internally consistent model plan is used for this
  // route-only check; grant validation remains covered by the service tests.
  job.manifestHash=digest(JSON.stringify(job.manifest));
  h.seed(h.jobPath(id),job);
  const orderId=digest(`${email}:production:${job.manifestHash}`),ticketPath=`production/queue/${digest(email)}/${id}.json`;
  h.seed(ticketPath,{version:1,email,id,orderId,manifestHash:job.manifestHash,authorizationKind:PRERENDER_FLOW,
    preRenderGrantId:digest('route-test-grant'),state:'pending',lease:{token:'owned-worker-lease',expiresAt:now+60000}});
  let studioCalls=0,paymentCalls=0;
  const handler=createProductionWorkerHandler({read:h.read,now:h.now,env:{LINEAGE_WORKER_SECRET:'a'.repeat(64)},
    adapter:{model:'seedance',modelVersion:SEEDANCE_RECIPE_VERSION,available:true},limiter:async()=>true,
    preRenderService:{authorize:async input=>{studioCalls++;assert.equal(input.orderId,orderId);return{allowed:true,manifestHash:job.manifestHash};}},
    paymentService:{authorizeProduction:async()=>{paymentCalls++;return{allowed:false};}}});
  const invoke=async(extra={})=>{const res={setHeader(){},end(value){this.body=JSON.parse(value);}};
    await handler({method:'POST',headers:{authorization:`Bearer ${'a'.repeat(64)}`},body:{email,preparedId:id,manifestHash:job.manifestHash,orderId,
      model:'seedance',recipe:SEEDANCE_RECIPE_VERSION,workerProtocol:2,...extra}},res);return res;};
  assert.equal((await invoke()).body.allowed,true);assert.equal(studioCalls,1);assert.equal(paymentCalls,0);
  assert.equal((await invoke({originalShotId:'shot-005'})).statusCode,400);
  assert.equal((await invoke({originalShotId:'shot-005',ticketLeaseToken:'wrong-lease'})).statusCode,409);
  const ticket=(await h.read(ticketPath)).value;h.seed(ticketPath,{...ticket,lease:{...ticket.lease,expiresAt:now-1}});
  assert.equal((await invoke()).statusCode,409);assert.equal(studioCalls,1);
  h.seed(ticketPath,{...ticket,authorizationKind:undefined});assert.equal((await invoke()).body.allowed,false);assert.equal(paymentCalls,1);
  assert.equal((await invoke({originalShotId:'shot-005',ticketLeaseToken:ticket.lease.token})).statusCode,409);
  h.seed(ticketPath,ticket);
  assert.equal((await invoke({originalShotId:'shot-005',ticketLeaseToken:ticket.lease.token})).body.allowed,true);
});
