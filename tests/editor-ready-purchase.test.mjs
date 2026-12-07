import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('the editor offers the frozen price only for the exact finished film, with one link for changed drafts', async () => {
  const vite = await createServer({ configFile: false, logLevel: 'silent', esbuild: { jsx: 'automatic' },
    server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const { FinishedFilmPaymentAction } = await vite.ssrLoadModule('/src/studio/FilmCheckout.tsx');
    const prepared = { id: '00000000-0000-4000-8000-000000000001', manifestHash: 'a'.repeat(64) };
    const status = { ...prepared, status: 'completed', deliveryFlow: 'render-before-payment-v1', artifactReady: true,
      purchaseReady: true, paymentLocked: true, price: { preparedId: prepared.id, manifestHash: prepared.manifestHash, currency: 'USD', amountCents: 2880 } };
    let reviews = 0;
    const draw = (changes = {}) => renderToStaticMarkup(React.createElement(FinishedFilmPaymentAction,
      { status, prepared, currentPlan: true, quoteOpen: false, busy: false, onReview: () => { reviews++; }, ...changes }));
    for (const change of [{ status: 'queued' }, { purchaseReady: false }, { artifactReady: false }, { paymentLocked: false },
      { needsAttention: true }, { id: '00000000-0000-4000-8000-000000000002' }, { price: { ...status.price, manifestHash: 'b'.repeat(64) } }])
      assert.equal(draw({ status: { ...status, ...change } }), '');
    assert.match(draw(), /<button[^>]*>Pay \$28\.80 to unlock film<\/button>/);
    assert.equal(draw({ quoteOpen: true }), '');
    for (const quoteOpen of [true, false]) {
      const changed = draw({ currentPlan: false, quoteOpen });
      assert.ok(changed.includes(`href="#library?film=${prepared.id}"`)); assert.match(changed, /Pay \$28\.80 to unlock the saved film/);
      assert.doesNotMatch(changed, /<button/);
    }
    assert.equal(reviews, 0, 'readiness and rendering alone never initiate checkout');
  } finally { await vite.close(); }
});

test('the first unavailable status is retried automatically through queue, verification and priced checkout', async () => {
  const vite = await createServer({ configFile: false, logLevel: 'silent', esbuild: { jsx: 'automatic' },
    server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const { startEditorStatusChecks, FinishedFilmPaymentAction } = await vite.ssrLoadModule('/src/studio/FilmCheckout.tsx');
    const expected = { id: '00000000-0000-4000-8000-000000000002', manifestHash: 'b'.repeat(64) };
    const queued = { ...expected, status: 'queued', deliveryFlow: 'render-before-payment-v1', completedShots: 0, shotCount: 2,
      artifactReady: false, purchaseReady: false, paymentLocked: true, price: { preparedId: expected.id, manifestHash: expected.manifestHash, currency: 'USD', amountCents: 1399 } };
    const ready = { ...queued, status: 'completed', completedShots: 2, artifactReady: true, purchaseReady: true };
    const responses = [new Error('temporary outage'), queued, new Error('temporary interruption'), ready];
    const timers = new Map(), observed = [], requests = [];
    let serial = 0;
    const checks = startEditorStatusChecks({ expected, visible: () => true,
      request: async path => {
        requests.push(path); const response = responses.shift();
        if (response instanceof Error) throw response;
        return response;
      },
      onStatus: status => observed.push(renderToStaticMarkup(React.createElement(FinishedFilmPaymentAction,
        { status, prepared: expected, currentPlan: true, quoteOpen: false, busy: false, onReview: () => assert.fail('No checkout on refresh') }))),
      schedule: (fn, delay) => { const key = ++serial; timers.set(key, { fn, delay }); return key; },
      cancel: key => timers.delete(key),
    });
    const settle = () => new Promise(resolve => setImmediate(resolve));
    const tick = async expectedDelay => {
      assert.equal(timers.size, 1);
      const [key, timer] = timers.entries().next().value; timers.delete(key);
      assert.equal(timer.delay, expectedDelay); timer.fn(); await settle();
    };
    await settle(); assert.deepEqual(observed, []);
    await tick(10_000); assert.deepEqual(observed, ['']);
    await tick(3_000); assert.deepEqual(observed, ['']);
    await tick(10_000); assert.match(observed[1], /Pay \$13\.99 to unlock film/);
    checks.stop(); assert.equal(timers.size, 0);
    assert.deepEqual(requests, Array(4).fill(`/api/studio?action=productionStatus&id=${expected.id}`));
  } finally { await vite.close(); }
});
