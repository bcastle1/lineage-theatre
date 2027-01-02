import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../api/_lib/auth.mjs';
import { OWNER_EMAIL } from '../api/_lib/access.mjs';
import { createFalFunding, cutawayFundingId, FAL_FUNDING_PATH, readFalCreditCents, releaseCompletedFilm } from '../api/_lib/fal-funding.mjs';

const env = { FAL_BILLING_KEY: 'synthetic-billing-only-key', FAL_BILLING_ACCOUNT: 'fictional-account' };
const now = Date.parse('2026-10-20T12:00:00Z');
const json = value => new Response(JSON.stringify(value));
const billing = balance => ({ username: env.FAL_BILLING_ACCOUNT, credits: { current_balance: balance, currency: 'USD' } });
const input = (name = 'first', maximumCostCents = 600) => ({
  orderId: digest(`order:${name}`), customerEmail: `${name}@example.invalid`,
  quoteId: digest(`quote:${name}`),
  preparedId: `${digest(name).slice(0, 8)}-1234-5678-9876-123456789012`,
  manifestHash: digest(JSON.stringify({ shots: [{ id: name }] })), maximumCostCents,
});
const failure = promise => assert.rejects(promise, error => error.code === 'FAL_FUNDING_UNAVAILABLE'
  && error.message === 'Production funding could not be reserved.');
function fixture(options = {}) {
  let serial = 0, balance = options.balance ?? 10;
  const records = new Map(), requests = [], writes = [];
  const seed = (path, value) => records.set(path, { etag: `etag-${++serial}`, value: structuredClone(value) });
  const read = async path => { await options.beforeRead?.(path); return structuredClone(records.get(path) || null); };
  const write = async (path, value, etag) => {
    await options.beforeWrite?.(path, value, etag);
    const prior = records.get(path);
    if (prior ? prior.etag !== etag : Boolean(etag)) throw Error('Synthetic conditional conflict');
    writes.push({ path, value: structuredClone(value) }); seed(path, value);
    await options.afterWrite?.(path, value);
    return read(path);
  };
  const listBlobs = options.listBlobs || (async () => ({ hasMore: false,
    blobs: [...records.keys()].filter(path => path.startsWith('payments/orders/')).map(pathname => ({ pathname })) }));
  const fetchImpl = async (url, init) => { requests.push({ url, init }); return json(billing(balance)); };
  const dependencies = { read, write, listBlobs, fetchImpl, headBlob: options.headBlob, env: options.env || env, now: options.now || (() => now) };
  const service = createFalFunding(dependencies);
  const order = (value, status = 'awaiting-payment') => {
    seed(`payments/orders/${value.orderId}.json`, { id: value.orderId, customerEmail: value.customerEmail,
      preparedId: value.preparedId, manifestHash: value.manifestHash, quoteId: value.quoteId, providerCostCents: value.maximumCostCents,
      merchantBinding: { environment: 'production' }, currency: 'USD', status });
  };
  const completed = (value, name) => {
    const ownerHash = digest(value.customerEmail), sha256 = digest('fictional completed film');
    const path = `production/jobs/${ownerHash}/${value.preparedId}.json`;
    seed(path, { status: 'completed', id: value.preparedId, ownerHash, manifestHash: value.manifestHash,
      manifest: { shots: [{ id: name }] }, media: { sha256, contentType: 'video/mp4',
        pathname: `production/media/${ownerHash}/${value.preparedId}/${sha256}.mp4` } });
    return path;
  };
  return { service, seed, read, records, writes, requests, order, completed, dependencies,
    peer: () => createFalFunding(dependencies), balance: value => { balance = value; } };
}

function completedFixture(options = {}) {
  const main = input('completed', 600), other = input('other', 100);
  const hold = ({ customerEmail, ...fields }) => ({ ...fields, ownerHash: digest(customerEmail), createdAt: new Date(now).toISOString() });
  const extra = { ...main, orderId: cutawayFundingId(main.orderId), quoteId: digest('cutaway'), maximumCostCents: 210 };
  const h = fixture({ headBlob: async pathname => ({ pathname, contentType: 'video/mp4', size: 1024 }), ...options });
  const ledger = { version: 1, account: env.FAL_BILLING_ACCOUNT, revision: 10, entries: [main, other, extra].map(hold) };
  h.seed(FAL_FUNDING_PATH, ledger);
  const path = h.completed(main, 'completed'), job = h.records.get(path).value;
  Object.assign(job.media, { sizeBytes: 1024, durationSeconds: 30 });
  return { ...h, job, path, main, ledger };
}

test('verified completion frees only its own studio and cutaway holds together without a checkout', async () => {
  const h = completedFixture();
  h.order(h.main, 'captured');
  const before = structuredClone(h.records);
  assert.deepEqual(await releaseCompletedFilm(h.job, h.dependencies), { released: 2 });
  assert.deepEqual(await h.service.releaseCompleted(h.job), { released: 0 });
  const saved = (await h.read(FAL_FUNDING_PATH)).value;
  assert.deepEqual(saved.entries, [h.ledger.entries[1]]);
  assert.equal(saved.revision, 11);
  assert.equal(saved.recentCompletions.length, 2);
  assert.ok(saved.recentCompletions.every(x => x.revision === 11 && x.mediaHash === h.job.media.sha256));
  assert.equal(h.requests.length, 0);
  assert.equal(h.writes.length, 1);
  for (const [path, record] of before) if (path !== FAL_FUNDING_PATH) assert.deepEqual(await h.read(path), record);
  await h.service.reserve(input('next', 500));
  assert.deepEqual((await h.read(FAL_FUNDING_PATH)).value.recentCompletions, saved.recentCompletions);
  assert.ok(!(await h.read(FAL_FUNDING_PATH)).value.entries.some(x => x.preparedId === h.main.preparedId));
});

test('a release needs the durable, exact completed plan, validated private media and a matching callback', async () => {
  for (const change of [
    h => { h.job.status = 'awaiting-assembly'; }, h => { h.job.status = 'uncertain'; },
    h => { h.job.status = 'failed'; }, h => { h.job.finishingFailure = { state: 'attention' }; },
    h => { h.job.manifest.shots = []; }, h => { h.job.ownerHash = digest('different owner'); },
    h => { h.job.media.pathname = 'archive/unrelated.mp4'; }, h => { h.job.id = input('other').preparedId; },
    h => { h.job.media.contentType = 'video/webm'; }, h => { h.job.media.sizeBytes = 1023; },
    h => { h.records.delete(h.path); }, h => { h.job = { ...h.job, media: { sha256: digest('stale callback') } }; },
    h => { h.records.get(FAL_FUNDING_PATH).value.account = 'different-account'; },
  ]) {
    const h = completedFixture();
    change(h);
    assert.equal((await releaseCompletedFilm(h.job, h.dependencies)).released, 0);
    assert.equal(h.writes.length, 0);
  }
});

test('checkout shares the storage check and cannot reuse a completed hold during a storage outage', async () => {
  let checks = 0;
  const h = completedFixture({ headBlob: async () => { checks++; throw Error('offline'); } });
  await h.service.reserve(input('unrelated', 50));
  assert.equal(checks, 1);
  await failure(h.service.reserve(h.main));
  assert.equal(h.writes.length, 1);
  assert.equal((await h.read(FAL_FUNDING_PATH)).value.entries.length, 4);
});

test('private storage outage and a failed ledger write retain funds until a background retry, without submitting work', async () => {
  let offline = true, locked = true;
  const h = completedFixture({ headBlob: async pathname => {
    if (offline) throw Error('offline');
    return { pathname, size: 1024, contentType: 'video/mp4' };
  }, beforeWrite: () => { if (locked) throw Error('locked'); } });
  assert.equal((await h.service.releaseCompleted(h.job)).released, 0);
  offline = false;
  assert.equal((await releaseCompletedFilm(h.job, h.dependencies)).pending, true);
  assert.equal(h.writes.length, 0);
  locked = false;
  assert.equal((await h.peer().releaseCompleted()).released, 2);
  assert.deepEqual((await h.read(FAL_FUNDING_PATH)).value.entries, [h.ledger.entries[1]]);
  assert.equal(h.requests.length, 0);
});

test('concurrent callbacks and a lost acknowledgement produce one committed release', async () => {
  const h = completedFixture({ afterWrite: () => { throw Error('response lost'); } });
  await Promise.all([h.service.releaseCompleted(h.job), h.peer().releaseCompleted()]);
  assert.equal(h.writes.length, 1);
  assert.equal((await h.read(FAL_FUNDING_PATH)).value.recentCompletions.length, 2);
});

test('a replacement hold with the same order ID and a changed job during verification remain protected', async () => {
  let change = true;
  const h = completedFixture({ beforeWrite: () => {
    if (!change) return;
    change = false;
    h.seed(FAL_FUNDING_PATH, { ...h.ledger, revision: 11, entries: [{ ...h.ledger.entries[0], quoteId: digest('replacement') }] });
  } });
  assert.equal((await h.service.releaseCompleted(h.job)).released, 0);
  assert.equal(h.writes.length, 0);
  const changed = completedFixture({ headBlob: async pathname => {
    changed.seed(changed.path, { ...changed.job, status: 'failed' });
    return { pathname, contentType: 'video/mp4', size: 1024 };
  } });
  await failure(changed.service.releaseCompleted(changed.job));
  assert.equal(changed.writes.length, 0);
});

test('a minute sweep rotates beyond older unfinished films and never releases private PAC jobs', async () => {
  let minute = 0;
  const h = completedFixture({ now: () => minute * 60_000 });
  const pac = { ...h.ledger.entries[0], quoteId: digest('private job') };
  pac.orderId = digest('pac-film-funding-v1:' + pac.quoteId);
  const others = Array.from({ length: 8 }, (_, i) => ({ ...h.ledger.entries[1],
    orderId: digest('other-' + i), preparedId: input('other-' + i).preparedId }));
  h.seed(FAL_FUNDING_PATH, { ...h.ledger, entries: [pac, ...others, h.ledger.entries[0]] });
  assert.equal((await h.service.releaseCompleted()).released, 0);
  minute++;
  assert.equal((await h.service.releaseCompleted()).released, 1);
  assert.deepEqual((await h.read(FAL_FUNDING_PATH)).value.entries, [pac, ...others]);
});

function retiredFixture(h, customerEmail = OWNER_EMAIL) {
  const manifest = { shots: [{ id: 'pilot' }] }, ownerHash = digest(customerEmail);
  const request = { ...input('pilot', 220), customerEmail };
  request.orderId = digest(customerEmail + ':production:' + request.manifestHash);
  const { orderId, preparedId, manifestHash, quoteId, maximumCostCents } = request;
  const entry = { orderId, preparedId, manifestHash, quoteId, maximumCostCents, ownerHash };
  const orderPath = 'payments/orders/' + orderId + '.json';
  const jobPath = 'production/jobs/' + ownerHash + '/' + preparedId + '.json';
  const releasePath = 'production/fal/funding-releases/' + orderId + '/' + quoteId + '.json';
  const order = { ...entry, id: orderId, customerEmail, filmId: 'film', status: 'captured', currency: 'USD',
    providerCostCents: 220, refundedCents: 0, provider: 'quickbooks', merchantBinding: { environment: 'production' },
    invoiceId: '101', amountCents: 300, capturedAt: '2026-09-24T15:01:00Z', checkoutMethod: 'quickbooks-hosted-invoice' };
  const retiredAt = new Date(now - 60_000).toISOString();
  const receipt = { ...entry, version: 1, kind: 'retired-owner-test-order', scopeHash: digest('private approval'),
    account: env.FAL_BILLING_ACCOUNT, retiredAt, saleHash: digest(JSON.stringify([order.invoiceId, order.capturedAt, order.amountCents])) };
  const job = { id: preparedId, ownerHash, manifest, manifestHash, filmId: order.filmId, status: 'prepared',
    shots: [{ status: 'prepared' }], ownerTestRetirement: { version: 1, retiredAt, receiptHash: digest(JSON.stringify(receipt)) } };
  h.seed(orderPath, order); h.seed(releasePath, receipt); h.seed(jobPath, job);
  const ledger = { version: 1, account: env.FAL_BILLING_ACCOUNT, revision: 4, entries: [] };
  h.seed(FAL_FUNDING_PATH, ledger);
  return { orderPath, releasePath, jobPath, request, entry, job, receipt, order, ledger };
}

test('both funding paths skip a closed owner test, preserve unrelated commitments and keep the paid receipt', async () => {
  for (const pac of [true, false]) {
    const h = fixture(), f = retiredFixture(h);
    const other = input('other', 300), next = input('new', 700);
    h.order(other, 'captured');
    if (pac) { delete next.orderId; await h.service.reservePac(next, true, 700); }
    else await h.service.reserve(next);
    const entries = (await h.read(FAL_FUNDING_PATH)).value.entries;
    assert.deepEqual(entries.map(x => x.maximumCostCents).sort(), [300, 700]);
    assert.ok(entries.some(x => x.orderId === other.orderId));
    assert.deepEqual((await h.read(f.orderPath)).value, f.order);
    assert.equal(await h.service.wasReleased(f.order), false, 'not an expired invoice');
    await failure(h.service.reserve(f.request));
    await failure(h.service.verifyReservation(f.request));
    assert.deepEqual(h.writes.map(w => w.path), [FAL_FUNDING_PATH]);
  }
});

test('pending retirement cannot spend or silently release a hold before the explicit ledger close', async () => {
  const h = fixture(), f = retiredFixture(h);
  h.seed(FAL_FUNDING_PATH, { ...f.ledger, entries: [{ ...f.entry, createdAt: f.order.capturedAt }] });
  await failure(h.service.verifyReservation(f.request));
  await failure(h.service.reserve(f.request));
  await h.service.reserve(input('another', 100));
  assert.equal(await h.service.pacAvailableCents(1000), 680);
  h.records.delete(f.jobPath);
  await failure(h.service.reserve(f.request));
});

test('ordinary customers and missing, stale or mismatched retirement evidence never reduce a paid commitment', async () => {
  for (const change of [
    (h, f) => h.records.delete(f.releasePath),
    (h, f) => h.seed(f.releasePath, { ...f.receipt, maximumCostCents: 1 }),
    (h, f) => h.seed(f.orderPath, { ...f.order, invoiceId: '102' }),
    (h, f) => h.seed(f.orderPath, { ...f.order, productionConsent: true }),
    (h, f) => h.seed(f.jobPath, { ...f.job, ownerTestRetirement: null }),
    (h, f) => h.seed(f.jobPath, { ...f.job, status: 'processing' }),
    (h, f) => h.seed(f.jobPath, { ...f.job, manifest: { shots: [] } }),
    (h, f) => h.seed(f.jobPath, { ...f.job, shots: [{ status: 'submitted' }] }),
    'customer',
  ]) {
    const h = fixture(), f = retiredFixture(h, change === 'customer' ? 'customer@example.invalid' : OWNER_EMAIL);
    if (typeof change === 'function') change(h, f);
    await failure(h.service.reserve(input('new', 781)));
    assert.equal(h.writes.length, 0);
  }
});

test('a concurrent change to the retirement, plan or payment stops admission before the ledger write', async () => {
  for (const field of ['orderPath', 'jobPath', 'releasePath']) {
    let reads = 0, f;
    const h = fixture({ beforeRead(path) {
      if (path === f[field] && ++reads === (field === 'orderPath' ? 3 : 2)) h.records.delete(path);
    } });
    f = retiredFixture(h);
    const next = input('new', 800); delete next.orderId;
    await failure(h.service.reservePac(next, true, 800));
    assert.equal(h.writes.length, 0);
  }
});

test('billing uses only the fixed account endpoint and rounds available cents down', async () => {
  let request;
  const amount = await readFalCreditCents({ env, fetchImpl: async (url, init) => {
    request = { url, init }; return json(billing(7.929));
  } });
  assert.equal(amount, 792);
  assert.equal(request.url, 'https://api.fal.ai/v1/account/billing?expand=credits');
  assert.equal(request.init.method, 'GET');
  assert.equal(request.init.headers.Authorization, 'Key synthetic-billing-only-key');
  assert.equal(request.init.redirect, 'error');
  assert.equal(request.init.cache, 'no-store');
  assert.equal(request.init.credentials, 'omit');
});

test('missing billing configuration, malformed balances, account mismatch and failed reads fail privately', async () => {
  for (const configured of [{}, { ...env, FAL_BILLING_KEY: '' }, { ...env, FAL_BILLING_ACCOUNT: '' }])
    await failure(readFalCreditCents({ env: configured, fetchImpl: () => assert.fail('No configured request') }));
  for (const body of [{}, { ...billing(10), username: 'different-account' }, billing(null), billing('10'), billing(-1),
    billing(10_000_001), { username: env.FAL_BILLING_ACCOUNT, credits: { current_balance: 10, currency: 'EUR' } }])
    await failure(readFalCreditCents({ env, fetchImpl: async () => json(body) }));
  for (const fetchImpl of [async () => new Response('PRIVATE_PROVIDER_DETAILS', { status: 403 }),
    async () => new Response('not JSON'), async () => new Response('x'.repeat(65_537)),
    async () => { throw Error('PRIVATE_PROVIDER_DETAILS'); }])
    await failure(readFalCreditCents({ env, fetchImpl }));
});

test('full budget is held durably and exact retry/recheck uses fresh balance without another hold', async () => {
  const h = fixture({ balance: 20 }), value = input('first', 1980);
  const reservation = await h.service.reserve(value);
  assert.equal(await reservation.recheck(), true);
  await h.service.reserve(value);
  const ledger = (await h.read(FAL_FUNDING_PATH)).value;
  assert.equal(ledger.revision, 3);
  assert.equal(ledger.account, env.FAL_BILLING_ACCOUNT);
  assert.equal(ledger.entries.length, 1);
  assert.equal(ledger.entries[0].maximumCostCents, 1980);
  assert.equal(ledger.entries[0].ownerHash, digest(value.customerEmail));
  assert.equal(h.requests.length, 3);
  assert.doesNotMatch(JSON.stringify(ledger), /current_balance|synthetic-billing-only-key|@example/);
});

test('insufficient balance blocks admission and a later falling balance blocks final recheck', async () => {
  const low = fixture({ balance: 7.92 });
  await failure(low.service.reserve(input('first', 1980)));
  assert.equal(low.writes.length, 0);
  const h = fixture(), reservation = await h.service.reserve(input());
  h.balance(5.99);
  await failure(reservation.recheck());
  assert.equal((await h.read(FAL_FUNDING_PATH)).value.entries.length, 1);
});

test('concurrent distinct checkouts cannot both reserve the same available credit', async () => {
  const h = fixture();
  const outcomes = await Promise.allSettled([h.service.reserve(input()), h.peer().reserve(input('second'))]);
  assert.equal(outcomes.filter(value => value.status === 'fulfilled').length, 1);
  assert.equal(outcomes.filter(value => value.status === 'rejected').length, 1);
  assert.equal((await h.read(FAL_FUNDING_PATH)).value.entries.length, 1);
});

test('unknown writes are reconciled by exact readback and repeated write failures never admit', async () => {
  let first = true;
  const h = fixture({ afterWrite: () => { if (first) { first = false; throw Error('Uncertain write'); } } });
  await h.service.reserve(input());
  assert.equal((await h.read(FAL_FUNDING_PATH)).value.entries.length, 1);
  let count = 0;
  const broken = fixture({ beforeWrite: () => { count++; throw Error('Storage unavailable'); } });
  await failure(broken.service.reserve(input()));
  assert.equal(count, 3);
  assert.equal(broken.records.has(FAL_FUNDING_PATH), false);
});

test('old unpaid, uncertain, captured and refunded orders each retain a full production commitment', async () => {
  for (const status of ['awaiting-payment', 'submitting', 'uncertain', 'captured', 'partially-refunded', 'refunded']) {
    const h = fixture();
    h.order(input('old', 400), status);
    await failure(h.service.reserve(input('new', 700)));
    assert.equal(h.writes.length, 0, status);
  }
});

test('existing legacy card orders use their provider estimate and explicit sandbox/declined orders are excluded', async () => {
  const h = fixture(), old = input('old', 400);
  h.order(old);
  const path = `payments/orders/${old.orderId}.json`, order = (await h.read(path)).value;
  delete order.providerCostCents; order.providerCostEstimateCents = 400; h.seed(path, order);
  await failure(h.service.reserve(input('new', 700)));
  h.seed(path, { ...order, merchantBinding: { environment: 'sandbox' } });
  await h.service.reserve(input('new', 700));
  const declined = fixture(); declined.order(old, 'declined');
  await declined.service.reserve(input('new', 700));
});

test('an owner allowance raises the existing commitment rather than using its original customer price', async () => {
  const h = fixture(), old = input('old', 100); h.order(old, 'captured');
  h.seed(`production/allowances/${old.orderId}.json`, {
    orderId: old.orderId, customerEmail: old.customerEmail, preparedId: old.preparedId,
    manifestHash: old.manifestHash, maximumCostCents: 400,
  });
  await failure(h.service.reserve(input('new', 700)));
});

test('only a matching completed private artifact releases the old commitment', async () => {
  const old = input('old', 400);
  const valid = fixture(); valid.order(old); valid.completed(old, 'old');
  await valid.service.reserve(input('new', 700));
  assert.equal((await valid.read(FAL_FUNDING_PATH)).value.entries.length, 1);
  for (const changed of ['status', 'manifest', 'manifestHash', 'ownerHash', 'media']) {
    const h = fixture(); h.order(old); const path = h.completed(old, 'old'), job = (await h.read(path)).value;
    if (changed === 'status') job.status = 'awaiting-assembly';
    if (changed === 'manifest') job.manifest.shots[0].id = 'changed';
    if (changed === 'manifestHash') job.manifestHash = digest('changed');
    if (changed === 'ownerHash') job.ownerHash = digest('changed');
    if (changed === 'media') job.media.pathname = 'production/media/wrong.mp4';
    h.seed(path, job);
    await failure(h.service.reserve(input('new', 700)));
  }
});

test('a hold without an invoice or job never expires and bound fields cannot be changed on retry', async () => {
  const h = fixture(), first = input(); await h.service.reserve(first);
  await failure(h.service.reserve(input('second')));
  for (const change of [{ maximumCostCents: 1 }, { manifestHash: digest('different') },
    { preparedId: input('other').preparedId }, { customerEmail: 'other@example.invalid' }])
    await failure(h.service.reserve({ ...first, ...change }));
  assert.equal((await h.read(FAL_FUNDING_PATH)).value.entries.length, 1);
});

test('unknown order schema and malformed ledger fail closed', async () => {
  const h = fixture(), old = input('old');
  h.order(old, 'unrecognized-status'); await failure(h.service.reserve(input()));
  for (const change of [{ version: 2 }, { account: 'different-account' }, { revision: -1 }, { revision: '1' },
    { entries: [{ invalid: true }] }]) {
    const bad = fixture();
    bad.seed(FAL_FUNDING_PATH, { version: 1, account: env.FAL_BILLING_ACCOUNT, revision: 1, entries: [], ...change });
    await failure(bad.service.reserve(input()));
  }
});

test('order enumeration fails closed at its bound, invalid paths, empty continuation and repeated pages', async () => {
  const blobs = Array.from({ length: 1000 }, (_, index) => ({ pathname: `payments/orders/${digest(String(index))}.json` }));
  for (const page of [{ blobs, hasMore: true, cursor: 'more' }, { blobs: [], hasMore: true, cursor: 'more' },
    { blobs: [{ pathname: 'payments/orders/not-an-order.json' }], hasMore: false }]) {
    const h = fixture({ listBlobs: async () => page });
    await failure(h.service.reserve(input()));
    assert.equal(h.requests.length, 0);
  }
  let calls = 0;
  const h = fixture({ listBlobs: async () => {
    calls++; return { blobs: [{ pathname: `payments/orders/${digest(String(calls))}.json` }], hasMore: true, cursor: 'same' };
  } });
  await failure(h.service.reserve(input())); assert.equal(calls, 2);
});

test('invalid reservation input fails before billing or storage writes', async () => {
  for (const change of [{ orderId: 'bad' }, { preparedId: '../escape' }, { manifestHash: 'bad' },
    { customerEmail: 'UPPER@example.invalid' }, { maximumCostCents: 0 }, { maximumCostCents: 0.1 }]) {
    const h = fixture(); await failure(h.service.reserve({ ...input(), ...change }));
    assert.equal(h.requests.length, 0); assert.equal(h.writes.length, 0);
  }
});

test('expired unattempted order is CAS fenced before its immutable receipt releases the hold', async () => {
  const h = fixture(), old = input('old', 600);
  await h.service.reserve(old); h.order(old, 'uncertain');
  const path = `payments/orders/${old.orderId}.json`;
  h.seed(path, { ...(await h.read(path)).value, checkoutMethod: 'quickbooks-hosted-invoice',
    expiresAt: new Date(now - 1).toISOString(), checkoutBlock: 'production-funding' });
  const unfenced = await h.read(path);
  await h.service.reserve(input('new', 700));
  const fenced = await h.read(path);
  assert.notEqual(fenced.etag, unfenced.etag);
  assert.equal(await h.service.wasReleased(fenced.value), true);
  assert.equal((await h.read(FAL_FUNDING_PATH)).value.entries.length, 1);
  assert.equal((await h.read(FAL_FUNDING_PATH)).value.entries[0].orderId, input('new').orderId);
  const fenceWrite = h.writes.findIndex(value => value.path === path);
  const receiptWrite = h.writes.findIndex(value => value.path.startsWith('production/fal/funding-releases/'));
  assert.ok(fenceWrite >= 0 && receiptWrite > fenceWrite);
  await failure(h.service.reserve(old));
});

test('missing, uncertain or mismatched expiry receipt cannot authorize restart', async () => {
  const h = fixture(), old = input('old'); h.order(old, 'uncertain');
  const path = `payments/orders/${old.orderId}.json`;
  h.seed(path, { ...(await h.read(path)).value, checkoutMethod: 'quickbooks-hosted-invoice', expiresAt: new Date(now - 1).toISOString() });
  const released = await h.service.releaseExpiredOrder(old.orderId, old.quoteId);
  assert.equal(await h.service.wasReleased(released.value), true);
  const receipt = `production/fal/funding-releases/${old.orderId}/${old.quoteId}.json`;
  h.records.delete(receipt);
  assert.equal(await h.service.wasReleased(released.value), false);
  h.seed(receipt, { ...released.value.fundingRelease, quoteId: digest('different') });
  assert.equal(await h.service.wasReleased(released.value), false);
  await failure(h.service.releaseExpiredOrder(old.orderId, old.quoteId));
});

test('expired attempted, externally identified or paid orders can never be fenced for a fresh invoice', async () => {
  for (const changed of [{ invoiceAttemptedAt: new Date(now - 60_000).toISOString() },
    { invoiceAttemptedAt: '' }, { invoiceId: '30' }, { invoiceNumber: '1001' }, { invoiceUrl: 'https://connect.intuit.com/portal/x' },
    { capturedAt: new Date(now - 60_000).toISOString() }, { status: 'captured' }, { providerChargeId: 'external' },
    { paymentIds: ['40'] }, { accountingPayments: [{ id: '40' }] }]) {
    const h = fixture(), old = input('old'); h.order(old, 'uncertain');
    const path = `payments/orders/${old.orderId}.json`;
    h.seed(path, { ...(await h.read(path)).value, checkoutMethod: 'quickbooks-hosted-invoice',
      expiresAt: new Date(now - 1).toISOString(), ...changed });
    await failure(h.service.releaseExpiredOrder(old.orderId, old.quoteId));
    assert.equal(h.writes.length, 0);
  }
});

test('an old release receipt cannot release a newer quote budget for the same film order', async () => {
  const h = fixture(), old = input('old'); await h.service.reserve(old); h.order(old, 'uncertain');
  const path = `payments/orders/${old.orderId}.json`;
  h.seed(path, { ...(await h.read(path)).value, checkoutMethod: 'quickbooks-hosted-invoice', expiresAt: new Date(now - 1).toISOString() });
  await h.service.releaseExpiredOrder(old.orderId, old.quoteId);
  const next = { ...old, quoteId: digest('fresh quote'), maximumCostCents: 900 };
  h.order(next, 'submitting');
  await h.service.reserve(next);
  await failure(h.service.reserve(input('second', 200)));
  const held = (await h.read(FAL_FUNDING_PATH)).value.entries[0];
  assert.equal(held.quoteId, next.quoteId);
  assert.equal(held.maximumCostCents, 900);
  await failure(h.service.releaseExpiredOrder(old.orderId, old.quoteId));
});

test('a concurrent invoice claim defeats an expired-order release fence', async () => {
  let h, raced = false;
  h = fixture({ beforeWrite: (path, value) => {
    if (path.startsWith('payments/orders/') && value.fundingRelease && !raced) {
      raced = true; h.seed(path, { ...h.records.get(path).value, invoiceAttemptedAt: new Date(now - 2).toISOString() });
    }
  } });
  const old = input('old'); h.order(old, 'uncertain');
  const path = `payments/orders/${old.orderId}.json`;
  h.seed(path, { ...(await h.read(path)).value, checkoutMethod: 'quickbooks-hosted-invoice', expiresAt: new Date(now - 1).toISOString() });
  await failure(h.service.releaseExpiredOrder(old.orderId, old.quoteId));
  assert.equal(h.writes.length, 0);
});

test('ongoing funded work verifies its hold after provider debit without billing reads or ledger writes', async () => {
  const h = fixture(), first = input('funded', 1000);
  await h.service.reserve(first);
  const saved = await h.read(FAL_FUNDING_PATH), requests = h.requests.length, writes = h.writes.length;
  h.balance(4); // Earlier clips already spent six dollars from the admitted budget.
  assert.equal(await h.service.verifyReservation(first), true);
  assert.equal(await h.service.verifyReservation(first), true);
  assert.equal(h.requests.length, requests); assert.equal(h.writes.length, writes);
  assert.deepEqual(await h.read(FAL_FUNDING_PATH), saved);
  await failure(h.service.reserve(input('another-film', 1)));
  assert.equal(h.requests.length, requests + 1, 'A new film still checks current wallet funds against all commitments');
  assert.equal(h.writes.length, writes, 'No additional allowance is admitted');
  assert.equal(await h.service.verifyReservation(first), true);
});

test('continuation requires exact identity, ceiling and account without creating a missing hold', async () => {
  const first = input();
  for (const change of [{ orderId: digest('other order') }, { customerEmail: 'other@example.invalid' },
    { preparedId: input('other').preparedId }, { manifestHash: digest('other manifest') },
    { quoteId: digest('other quote') }, { maximumCostCents: first.maximumCostCents - 1 }, { maximumCostCents: first.maximumCostCents + 1 }]) {
    const h = fixture(); await h.service.reserve(first); const writes = h.writes.length, reads = h.requests.length;
    await failure(h.service.verifyReservation({ ...first, ...change }));
    assert.equal(h.writes.length, writes); assert.equal(h.requests.length, reads);
  }
  const empty = fixture(); await failure(empty.service.verifyReservation(first));
  assert.equal(empty.writes.length, 0); assert.equal(empty.requests.length, 0);
  for (const change of [{ version: 2 }, { account: 'other-account' }, { revision: 0 }, { entries: [] },
    { entries: [{ invalid: true }] }]) {
    const h = fixture(); await h.service.reserve(first); const previous = (await h.read(FAL_FUNDING_PATH)).value;
    h.seed(FAL_FUNDING_PATH, { ...previous, ...change });
    await failure(h.service.verifyReservation(first));
  }
  const duplicate = fixture(); await duplicate.service.reserve(first);
  const ledger = (await duplicate.read(FAL_FUNDING_PATH)).value;
  duplicate.seed(FAL_FUNDING_PATH, { ...ledger, entries: [ledger.entries[0], ledger.entries[0]] });
  await failure(duplicate.service.verifyReservation(first));
});

test('released or corrupt release evidence blocks continuation while other quote cycles stay isolated', async () => {
  for (const receipt of [{ version: 1, kind: 'unattempted-funding-cycle-release' }, { malformed: true }, null]) {
    const h = fixture(), first = input(); await h.service.reserve(first);
    h.seed(`production/fal/funding-releases/${first.orderId}/${first.quoteId}.json`, receipt);
    await failure(h.service.verifyReservation(first));
  }
  const h = fixture(), first = input(); await h.service.reserve(first);
  h.seed(`production/fal/funding-releases/${first.orderId}/${digest('older-quote')}.json`, { malformed: true });
  assert.equal(await h.service.verifyReservation(first), true);
});

test('a held entry removed during its continuation check cannot authorize work', async () => {
  let h, checking = false;
  h = fixture({ beforeRead: path => {
    if (checking && path.startsWith('production/fal/funding-releases/')) {
      checking = false; const ledger = h.records.get(FAL_FUNDING_PATH).value;
      h.seed(FAL_FUNDING_PATH, { ...ledger, revision: ledger.revision + 1, entries: [] });
    }
  } });
  const first = input(); await h.service.reserve(first); checking = true;
  await failure(h.service.verifyReservation(first));
  assert.equal(h.writes.length, 1, 'Verification cannot restore a removed reservation');
});

test('a release written during the held-entry readback blocks continuation', async () => {
  let h, checking = false, ledgerReads = 0;
  const first = input();
  h = fixture({ beforeRead: path => {
    if (checking && path === FAL_FUNDING_PATH && ++ledgerReads === 2)
      h.seed(`production/fal/funding-releases/${first.orderId}/${first.quoteId}.json`, { released: true });
  } });
  await h.service.reserve(first); checking = true;
  await failure(h.service.verifyReservation(first));
  assert.equal(h.writes.length, 1);
});
