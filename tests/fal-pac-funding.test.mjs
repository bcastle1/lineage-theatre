import assert from 'node:assert/strict';
import test from 'node:test';
import { digest } from '../api/_lib/auth.mjs';
import { createFalFunding, FAL_FUNDING_PATH as ledgerPath } from '../api/_lib/fal-funding.mjs';

const env = { FAL_BILLING_KEY: 'offline', FAL_BILLING_ACCOUNT: 'synthetic' };
const pac = { customerEmail: 'private@example.invalid', preparedId: '01000000-0000-4000-8000-000000000001',
  manifestHash: digest('plan'), quoteId: digest('private'), maximumCostCents: 600 };
const pacId = digest('pac-film-funding-v1:' + pac.quoteId);
const customer = { ...pac, customerEmail: 'customer@example.invalid', orderId: digest('customer'),
  quoteId: digest('studio'), maximumCostCents: 500 };
const reject = promise => assert.rejects(promise, { code: 'FAL_FUNDING_UNAVAILABLE' });
const held = ({ customerEmail, ...fields }) => ({ ...fields, ownerHash: digest(customerEmail),
  createdAt: '2026-01-01T00:00:00Z' });

function fixture(entries = []) {
  const records = new Map(), writes = [];
  let id = 0;
  const seed = (key, value) => records.set(key, { etag: String(++id), value: structuredClone(value) });
  const ledger = () => records.get(ledgerPath)?.value;
  seed(ledgerPath, { version: 1, revision: 1, account: env.FAL_BILLING_ACCOUNT, entries });
  const h = { records, seed, ledger, writes, cents: 1100, calls: 0 };
  const deps = { env, read: async key => structuredClone(records.get(key)),
    listBlobs: async ({ prefix }) => ({ blobs: [...records.keys()].filter(path => path.startsWith(prefix))
      .map(pathname => ({ pathname })) }),
    write: async (key, value, etag) => {
      await h.beforeWrite?.();
      if (records.get(key)?.etag !== etag) throw Error('Conflict');
      writes.push(key);
      seed(key, value);
      await h.afterWrite?.();
    },
    fetchImpl: async () => {
      h.calls++;
      await h.onBalance?.();
      return Response.json({ username: env.FAL_BILLING_ACCOUNT, credits: { current_balance: h.cents / 100, currency: 'USD' } });
    } };
  return Object.assign(h, createFalFunding(deps));
}

test('PAC visibility subtracts every hold and requires an existing matching ledger without writes or billing calls', async () => {
  const h = fixture([held(customer), held({ ...pac, orderId: pacId })]);
  assert.equal(await h.pacAvailableCents(1200), 100);
  assert.equal(await h.pacAvailableCents(500), 0);
  await reject(h.pacAvailableCents(1.5));
  for (const invalidate of [() => { h.ledger().account = 'wrong'; }, () => h.records.delete(ledgerPath)]) {
    invalidate();
    await reject(h.pacAvailableCents(1200));
    await reject(h.reservePac(pac, true, 600));
    await reject(h.releasePac(pac));
  }
  assert.deepEqual(h.writes, []);
  assert.equal(h.calls, 0);
});

test('PAC counts legacy open and expired orders without fencing or reducing existing customer holds', async () => {
  const h = fixture([held(customer)]);
  const historical = { ...customer, orderId: digest('old'), quoteId: digest('older') };
  for (const order of [customer, historical]) {
    h.seed('payments/orders/' + order.orderId + '.json', { ...order, id: order.orderId, providerCostCents: 300,
      merchantBinding: { environment: 'production' }, checkoutMethod: 'quickbooks-hosted-invoice',
      currency: 'USD', status: 'uncertain', expiresAt: '2026-01-01T00:00:00Z' });
  }
  h.cents = 1399;
  await reject(h.reservePac(pac, true, 100));
  assert.deepEqual(h.writes, []);
  h.cents = 1400;
  assert.equal(await h.reservePac(pac, true, 600), true);
  assert.deepEqual(h.writes, [ledgerPath]);
  const byId = new Map(h.ledger().entries.map(entry => [entry.orderId, entry]));
  assert.deepEqual(byId.get(customer.orderId), held(customer));
  assert.equal(byId.get(historical.orderId).maximumCostCents, 300);
  assert.equal(byId.get(pacId).maximumCostCents, 600);
});

test('concurrent customer and PAC reservations cannot both draw the last available credit', async () => {
  const h = fixture();
  h.cents = 1000;
  const results = await Promise.allSettled([h.reservePac(pac, true, 600), h.reserve(customer)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(h.ledger().entries.length, 1);
  assert.equal(h.writes.length, 1);
});

test('later authorizations require the same hold and current funding for other orders plus remaining shots', async () => {
  const h = fixture([held(customer)]);
  await reject(h.reservePac(pac, false, 300));
  await reject(h.reservePac({ ...pac, orderId: customer.orderId }, true, 100));
  await h.reservePac(pac, true, 600);
  await h.reservePac(pac, true, 600);
  h.cents = 800;
  assert.equal(await h.reservePac(pac, false, 300), true);
  await reject(h.reservePac(pac, false, 301));
  await reject(h.reservePac({ ...pac, manifestHash: digest('other') }, false, 10));
  await reject(h.reservePac({ ...pac, maximumCostCents: 300 }, false, 10));
  for (const amount of [0, -1, 1.5, 601, undefined]) await reject(h.reservePac(pac, false, amount));
  assert.equal(h.writes.length, 1);
  assert.equal(h.ledger().entries.find(e => e.orderId === pacId).maximumCostCents, 600);
  h.onBalance = () => {
    h.onBalance = null;
    h.seed(ledgerPath, { ...h.ledger(), revision: 3, entries: [held(customer)] });
  };
  await reject(h.reservePac(pac, false, 300));
  assert.equal(h.writes.length, 1);
});

test('completion releases only the bound PAC hold and preserves concurrent reservations across a lost reply', async () => {
  const h = fixture();
  await h.reservePac(pac, true, 600);
  await reject(h.releasePac({ ...pac, customerEmail: customer.customerEmail }));
  await reject(h.releasePac({ ...pac, maximumCostCents: 599 }));
  assert.equal(h.writes.length, 1);
  h.beforeWrite = () => {
    h.beforeWrite = null;
    h.seed(ledgerPath, { ...h.ledger(), revision: 3, entries: [...h.ledger().entries, held(customer)] });
  };
  h.afterWrite = () => { throw Error('Lost acknowledgment'); };
  assert.equal(await h.releasePac(pac), true);
  assert.equal(await h.releasePac(pac), true);
  assert.equal(h.ledger().revision, 4);
  assert.deepEqual(h.ledger().entries, [held(customer)]);
  assert.deepEqual(h.writes, [ledgerPath, ledgerPath]);
  await reject(h.reservePac(pac, false, 300));
});
