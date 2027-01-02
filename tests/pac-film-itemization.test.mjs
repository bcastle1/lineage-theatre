import test from 'node:test';
import assert from 'node:assert/strict';
import { failureMessage } from '../api/_lib/pac-film-failure.mjs';
import { falItemizedMessage } from '../api/_lib/pac-film-itemization.mjs';

const film = (charges, count = charges.length) => ({
  provider: 'fal', status: 'completed', estimatedCostCents: 5532,
  scenes: Array.from({ length: count }, () => ({ visual: 'private prompt' })),
  falBilling: { version: 1, charges, requestId: 'private task ID' }
});
const failed = (charges, count, reason = 'input') => ({
  ...film(charges, count), status: 'failed',
  failure: { scene: 2, reason, unit: 'nanoUSD', sceneCharge: 990000000, totalCharge: 1990000000 }
});

test('completed films show exact provider charges in order, including free and fractional-cent scenes', () => {
  const message = falItemizedMessage(film([0, 23500000, 1000000001]));
  assert.equal(message, 'Scene charges (USD)\n1 $0.00\n2 $0.0235\n3 $1.000000001\nFilm total $1.023500001 USD.');
});

test('a rejected scene keeps its reason and review instructions, with only the latest charges', () => {
  const job = failed([200000000, null], 4);
  const pending = falItemizedMessage(job);
  assert.match(pending, /Scene 2 of 4.*input screening.*Review and revise.*Do not retry unchanged/);
  assert.match(pending, /1 \$0\.20\n2 pending\nScenes 3–4 were not submitted\.\nConfirmed subtotal \$0\.20 USD\.\nFilm total pending\./);
  job.falBilling.charges[1] = 0;
  const final = falItemizedMessage(job);
  assert.match(final, /2 \$0\.00\nScenes 3–4 were not submitted\.\nFilm total \$0\.20 USD\./);
  assert.doesNotMatch(pending + final, /0\.99|1\.99|55\.32|private|Scene charge |Film charges so far/);
});

test('pending costs remain distinct from zero, an unsubmitted scene, and a stopped plan', () => {
  assert.equal(falItemizedMessage(film([null])), 'Scene charges (USD)\n1 pending\nFilm total pending.');
  assert.match(falItemizedMessage(failed([null, 0], 3)),
    /1 pending\n2 \$0\.00\nScene 3 was not submitted\.\nConfirmed subtotal \$0\.00 USD\.\nFilm total pending\./);
  assert.match(falItemizedMessage(failed([], 3, 'duplicate')), /previously rejected.*\nNo scenes were submitted\.\nFilm total \$0\.00 USD\./);
  const uncertain = falItemizedMessage({ ...failed([null, null], 2, 'timeout'), uncertain: true });
  assert.match(uncertain, /timed out.*Needs reconciliation\. Do not resubmit\./);
  assert.doesNotMatch(uncertain, /\$|Confirmed subtotal/);
});

test('malformed records cannot produce false totals, expose content or escape the PAC message limit', () => {
  const job = film([1]);
  for (const billing of [null, {}, { version: 2, charges: [1] }, { version: 1, charges: 'invalid' },
    ...[[], [0, 0], Array(1), [1e20], [-1], [12.5], ['1'], [NaN], [Infinity], [{ private: true }]]
      .map(charges => ({ version: 1, charges }))]) {
    assert.equal(falItemizedMessage({ ...job, falBilling: billing }), 'Scene charges and film total unavailable.');
  }
  const max = Array(30).fill(Number.MAX_SAFE_INTEGER);
  const full = falItemizedMessage(failed(max, 30, 'duplicate'));
  assert.ok(full.length <= 1000);
  assert.match(full, /30 \$9007199\.254740991\nFilm total \$270215977\.64222973 USD\./);
  max[0] = null;
  const partial = falItemizedMessage(failed(max, 30, 'output'));
  assert.ok(partial.length <= 1000);
  assert.match(partial, /30 \$9007199\.254740991\nConfirmed subtotal \$261208778\.387488739 USD\.\nFilm total pending\./);
});

test('legacy failures preserve their message and other jobs receive no itemization', () => {
  const job = failed([0], 2);
  delete job.falBilling;
  assert.equal(falItemizedMessage(job), failureMessage(job));
  assert.equal(falItemizedMessage({ ...job, status: 'completed' }), undefined);
  assert.equal(falItemizedMessage({ ...film([0]), status: 'rendering' }), undefined);
  assert.equal(falItemizedMessage({ ...film([0]), provider: 'runway-kling-4' }), undefined);
});
