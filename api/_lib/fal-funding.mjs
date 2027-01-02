import { head, list } from '@vercel/blob';
import { randomUUID } from 'node:crypto';
import { digest, readRecord, writeRecord } from './auth.mjs';
import { OWNER_EMAIL } from './access.mjs';

export const FAL_FUNDING_PATH = 'production/fal/funding-reservations-v1.json';
export const cutawayFundingId = originalFundingId => digest(`prerender-cutaway-funding:${originalFundingId}`);
const HASH = /^[a-f0-9]{64}$/, UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const MAX_ORDERS = 1000, MAX_BYTES = 64 * 1024;
const activeStatuses = new Set(['submitting', 'uncertain', 'awaiting-payment', 'captured', 'partially-refunded', 'refunded']);
const cents = value => Number.isSafeInteger(value) && value > 0 && value <= 100_000_000;
const unavailable = () => Object.assign(new Error('Production funding could not be reserved.'), { code: 'FAL_FUNDING_UNAVAILABLE' });
const requireValue = value => { if (!value) throw unavailable(); };
const identityFields = ['orderId', 'ownerHash', 'preparedId', 'manifestHash', 'quoteId'];
const sameIdentity = (a, b) => identityFields.every(field => a[field] === b[field]);
const same = (a, b) => sameIdentity(a, b) && a.maximumCostCents === b.maximumCostCents;
const releasePath = entry => `production/fal/funding-releases/${entry.orderId}/${entry.quoteId}.json`;
const retirementKind = 'retired-owner-test-order';
const isPac = entry => entry.orderId === digest('pac-film-funding-v1:' + entry.quoteId);
const planKey = entry => [entry.ownerHash, entry.preparedId, entry.manifestHash].join('/');
const samePlan = (entry, job) => job?.id === entry.preparedId && job.ownerHash === entry.ownerHash
  && job.manifestHash === entry.manifestHash && job.manifest && digest(JSON.stringify(job.manifest)) === entry.manifestHash;

// Keep a bounded audit trail in the same conditional write as the release.
// No second write can lose a receipt or record a release that did not commit.
function withoutCompleted(ledger, removed, at) {
  const revision = ledger.revision + 1, releasedAt = new Date(at).toISOString();
  const events = removed.map(({ entry, mediaHash }) => ({
    orderId: entry.orderId, quoteId: entry.quoteId, maximumCostCents: entry.maximumCostCents,
    revision, releasedAt, ...(mediaHash ? { mediaHash } : {}),
  }));
  const ids = new Set(events.map(event => event.orderId));
  return { ...ledger, revision, entries: ledger.entries.filter(entry => !ids.has(entry.orderId)),
    recentCompletions: [...(ledger.recentCompletions || []), ...events].slice(-64) };
}

async function boundedJson(response) {
  requireValue(response.body);
  const reader = response.body.getReader(), chunks = []; let length = 0;
  try {
    for (;;) {
      const next = await reader.read(); if (next.done) break;
      length += next.value.byteLength; requireValue(length <= MAX_BYTES); chunks.push(next.value);
    }
    return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
  } finally { await reader.cancel().catch(() => {}); }
}

// The key is billing:usage:read only, on the same fal account as generation.
// No wallet amount, provider response or credential is returned to a customer.
export async function readFalCreditCents({ env = process.env, fetchImpl = fetch } = {}) {
  try {
    requireValue(typeof env.FAL_BILLING_KEY === 'string' && env.FAL_BILLING_KEY.length > 0
      && typeof env.FAL_BILLING_ACCOUNT === 'string' && /^[\w.-]{1,100}$/.test(env.FAL_BILLING_ACCOUNT));
    const response = await fetchImpl('https://api.fal.ai/v1/account/billing?expand=credits', {
      method: 'GET', headers: { Authorization: `Key ${env.FAL_BILLING_KEY}`, Accept: 'application/json' },
      redirect: 'error', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) { await response.body?.cancel(); throw unavailable(); }
    const body = await boundedJson(response), balance = body.credits?.current_balance;
    requireValue(body.username === env.FAL_BILLING_ACCOUNT && body.credits?.currency === 'USD'
      && typeof balance === 'number' && Number.isFinite(balance) && balance >= 0 && balance <= 10_000_000);
    // Round available funds down. A fractional cent cannot fund a whole cent.
    return Math.floor(balance * 100);
  } catch { throw unavailable(); }
}

function entryFor(input) {
  requireValue(input && HASH.test(input.orderId || '') && UUID.test(input.preparedId || '')
    && HASH.test(input.manifestHash || '') && HASH.test(input.quoteId || '') && cents(input.maximumCostCents)
    && typeof input.customerEmail === 'string' && input.customerEmail.length <= 254
    && input.customerEmail === input.customerEmail.trim().toLowerCase()
    && /^[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+$/.test(input.customerEmail));
  return { orderId: input.orderId, ownerHash: digest(input.customerEmail), preparedId: input.preparedId,
    manifestHash: input.manifestHash, quoteId: input.quoteId, maximumCostCents: input.maximumCostCents };
}
function validEntry(value) {
  return value && HASH.test(value.orderId || '') && HASH.test(value.ownerHash || '')
    && UUID.test(value.preparedId || '') && HASH.test(value.manifestHash || '') && HASH.test(value.quoteId || '') && cents(value.maximumCostCents)
    && Number.isFinite(Date.parse(value.createdAt));
}
function orderEntry(value) {
  return entryFor({ orderId: value.id, customerEmail: value.customerEmail, preparedId: value.preparedId,
    manifestHash: value.manifestHash, quoteId: value.quoteId, maximumCostCents: value.providerCostCents ?? value.providerCostEstimateCents });
}
export function fundingCycleCanExpire(value, at = Date.now()) {
  const absent = field => value?.[field] === null || value?.[field] === undefined;
  return Boolean(value && value.checkoutMethod === 'quickbooks-hosted-invoice' && value.merchantBinding?.environment === 'production'
    && ['submitting', 'uncertain'].includes(value.status)
    && ['invoiceAttemptedAt', 'invoiceId', 'invoiceNumber', 'invoiceUrl', 'capturedAt', 'providerChargeId'].every(absent)
    && (!value.accountingPayments || Array.isArray(value.accountingPayments) && value.accountingPayments.length === 0)
    && (!value.paymentIds || Array.isArray(value.paymentIds) && value.paymentIds.length === 0)
    && typeof value.expiresAt === 'string' && Number.isFinite(Date.parse(value.expiresAt)) && Date.parse(value.expiresAt) <= at);
}
function releaseMatches(value, entry) {
  return value?.version === 1 && value.kind === 'unattempted-funding-cycle-release' && sameIdentity(value, entry)
    && UUID.test(value.releaseId || '') && typeof value.releasedAt === 'string' && Number.isFinite(Date.parse(value.releasedAt));
}
async function batches(values, callback) {
  const results = [];
  for (let index = 0; index < values.length; index += 8) results.push(...await Promise.all(values.slice(index, index + 8).map(callback)));
  return results;
}

// Reserve the entire quoted budget before opening a payable invoice. A shared
// conditional-write ledger serializes concurrent checkouts. Existing open
// production orders are also counted, including orders from before this guard.
// Holds never expire merely because a quote or external payment link is old.
export function createFalFunding({ env = process.env, read = readRecord, write = writeRecord, headBlob = head,
  listBlobs = list, fetchImpl = fetch, now = Date.now,
  correctionContext = async input => {
    const { readCorrectionFulfillment } = await import('./narration-successor.mjs');
    return readCorrectionFulfillment(input);
  } } = {}) {
  function validLedger(saved) {
    const ledger = saved?.value;
    return typeof saved?.etag === 'string' && ledger?.version === 1
      && ledger.account === env.FAL_BILLING_ACCOUNT && Array.isArray(ledger.entries)
      && Number.isSafeInteger(ledger.revision) && ledger.revision > 0 && ledger.revision < Number.MAX_SAFE_INTEGER
      && ledger.entries.length <= MAX_ORDERS && ledger.entries.every(validEntry)
      && new Set(ledger.entries.map(entry => entry.orderId)).size === ledger.entries.length;
  }
  // Initial admission already reserved this entire execution ceiling. Provider
  // debits reduce the wallet during rendering; comparing that smaller wallet
  // with the original ceiling again would count completed shots twice. Ongoing
  // work may only reuse the exact durable, unreleased reservation. This neither
  // admits another film nor changes or replenishes the existing allowance.
  async function verifyReservation(input) {
    try {
      const wanted = entryFor(input);
      requireValue(typeof env.FAL_BILLING_ACCOUNT === 'string' && /^[\w.-]{1,100}$/.test(env.FAL_BILLING_ACCOUNT));
      const held = async () => {
        const saved = await read(FAL_FUNDING_PATH);
        requireValue(validLedger(saved));
        const entry = saved.value.entries.find(value => value.orderId === wanted.orderId);
        requireValue(entry && same(entry, wanted));
        return entry;
      };
      const entry = await held();
      // Any receipt at this exact release path, even malformed, needs review.
      requireValue(!(await read(releasePath(wanted))));
      const confirmed = await held();
      requireValue(digest(JSON.stringify(confirmed)) === digest(JSON.stringify(entry)));
      requireValue(!(await read(releasePath(wanted))));
      return true;
    } catch { throw unavailable(); }
  }
  async function wasReleased(order) {
    try {
      const entry = orderEntry(order), fence = order.fundingRelease;
      if (!fundingCycleCanExpire(order, now()) || !releaseMatches(fence, entry)) return false;
      const receipt = (await read(releasePath(entry)))?.value;
      return releaseMatches(receipt, entry) && receipt.releaseId === fence.releaseId && receipt.releasedAt === fence.releasedAt;
    } catch { return false; }
  }
  // Only the private, owner-approved close of an unstarted test can suppress
  // import of its paid order. The payment stays captured and cannot be reused.
  async function retiredTest(entry, jobRecord) {
    const job = jobRecord.value, marker = job.ownerTestRetirement;
    if (entry.ownerHash !== digest(OWNER_EMAIL) || job.ownerHash !== entry.ownerHash
      || job.id !== entry.preparedId || job.manifestHash !== entry.manifestHash
      || !job.manifest || digest(JSON.stringify(job.manifest)) !== entry.manifestHash
      || job.status !== 'prepared' || job.media || job.lease || job.provider || job.authorization
      || !job.shots?.length || !job.shots.every(shot => shot.status === 'prepared')
      || marker.version !== 1 || !HASH.test(marker.receiptHash || '')) return null;
    const orderPath = `payments/orders/${entry.orderId}.json`, receiptPath = releasePath(entry);
    const [sale, release] = await Promise.all([read(orderPath), read(receiptPath)]);
    const order = sale?.value, receipt = release?.value;
    if (!jobRecord.etag || !sale?.etag || !release?.etag || !order || !receipt
      || order.customerEmail !== OWNER_EMAIL || order.status !== 'captured' || order.refundedCents !== 0
      || order.merchantBinding?.environment !== 'production' || order.productionConsent || order.deliveryFlow
      || order.checkoutMethod !== 'quickbooks-hosted-invoice' || order.provider !== 'quickbooks'
      || !order.invoiceId || !order.capturedAt || order.filmId !== job.filmId || !same(orderEntry(order), entry)
      || order.id !== digest(OWNER_EMAIL + ':production:' + entry.manifestHash)
      || receipt.version !== 1 || receipt.kind !== retirementKind || !same(receipt, entry)
      || receipt.account !== env.FAL_BILLING_ACCOUNT || !HASH.test(receipt.scopeHash || '')
      || receipt.saleHash !== digest(JSON.stringify([order.invoiceId, order.capturedAt, order.amountCents]))
      || !Number.isFinite(Date.parse(receipt.retiredAt)) || Date.parse(receipt.retiredAt) > now()
      || receipt.retiredAt !== marker.retiredAt || digest(JSON.stringify(receipt)) !== marker.receiptHash) return null;
    return async () => {
      const paths = [orderPath, receiptPath, `production/jobs/${entry.ownerHash}/${entry.preparedId}.json`];
      const checked = await Promise.all(paths.map(path => read(path)));
      requireValue(checked[0]?.etag === sale.etag && checked[1]?.etag === release.etag && checked[2]?.etag === jobRecord.etag);
    };
  }
  async function completedCorrection(entry) {
    try {
      // A correction has a different preparation. Its original failed job and
      // paid order remain intact; only a verified delivered replacement can
      // satisfy this exact original commitment during later admission.
      const order = (await read(`payments/orders/${entry.orderId}.json`))?.value;
      requireValue(order && same(orderEntry(order), entry));
      const context = await correctionContext({ email: order.customerEmail, orderId: entry.orderId, read, now });
      const grant = context?.grant, target = context?.job, partial = grant?.partial;
      requireValue((partial?.version === 1 && partial.kind === 'seedance-single-scene-correction-v1'
        || partial?.version === 2 && partial.kind === 'seedance-single-scene-narration-successor-v1'
        || partial?.version === 3 && partial.kind === 'seedance-single-scene-context-successor-v1')
        && partial.billingAccount === env.FAL_BILLING_ACCOUNT
        && partial.fundingKind === 'original-reservation' && same(partial.originalReservation || {}, entry)
        && grant.originalOrderId === entry.orderId && grant.originalPreparedId === entry.preparedId
        && grant.originalManifestHash === entry.manifestHash && context.order?.id === entry.orderId
        && context.order.quoteId === entry.quoteId && context.order.customerEmail === order.customerEmail
        && same(orderEntry(context.order), entry));
      requireValue(target?.status === 'completed' && target.id === grant.preparedId && target.id !== entry.preparedId
        && target.ownerHash === entry.ownerHash && target.manifestHash === grant.manifestHash
        && digest(JSON.stringify(target.manifest)) === target.manifestHash
        && target.authorization?.correctionId === grant.id && target.authorization.originalOrderId === entry.orderId
        && target.authorization.environment === 'production' && target.authorization.manifestHash === target.manifestHash
        && target.authorization.quoteReference === grant.quote?.quoteReference
        && target.authorization.budgetCents === grant.quote?.maximumCostCents
        && grant.quote.maximumCostCents === entry.maximumCostCents
        && target.provider?.id === 'fal' && target.provider.model === grant.model && target.provider.recipe === grant.recipe);
      const { validateStoredProductionMedia } = await import('./production-media.mjs');
      validateStoredProductionMedia(target, order.customerEmail);
      requireValue(typeof context.recheck === 'function');
      await context.recheck();
      return { job: target, recheck: context.recheck };
    } catch { return null; }
  }
  async function completionProof(entries, target, snapshot) {
    const [entry] = entries;
    const path = `production/jobs/${entry.ownerHash}/${entry.preparedId}.json`;
    const record = snapshot || await read(path), original = record?.value;
    if (!record?.etag || !samePlan(entry, original) || original.ownerTestRetirement) return null;
    let correction, matched = entries;
    if (original.status === 'failed') {
      for (const candidate of entries) {
        if (target && candidate.orderId !== target.authorization?.originalOrderId) continue;
        correction = await completedCorrection(candidate);
        // Only the exact reservation validated by the correction can close.
        if (correction) { matched = [candidate]; break; }
      }
    }
    const job = correction?.job || original;
    if (job.status !== 'completed' || job.finishingFailure || job.ownerTestRetirement) return null;
    if (target && (job.id !== target.id || job.manifestHash !== target.manifestHash || job.ownerHash !== target.ownerHash
      || job.media?.sha256 !== target.media?.sha256)) return null;
    const { validateProductionMediaByOwnerHash } = await import('./production-media.mjs');
    const media = validateProductionMediaByOwnerHash(job, entry.ownerHash);
    const stored = await headBlob(media.pathname, { abortSignal: AbortSignal.timeout(10_000) });
    requireValue(stored?.pathname === media.pathname && stored.size === media.sizeBytes && stored.contentType === media.contentType);
    return { matched, mediaHash: media.sha256, recheck: async () => {
      if (correction) await correction.recheck();
      requireValue((await read(path))?.etag === record.etag);
    } };
  }
  // No provider calls, invoice changes or generation retries. The ledger itself
  // supplies the retry list even if the worker stops just after saving a film.
  async function releaseCompleted(target) {
    if (target && target.status !== 'completed') return { released: 0 };
    let candidates;
    for (let attempt = 0; attempt < 3; attempt++) {
      const saved = await read(FAL_FUNDING_PATH);
      if (!saved) return { released: 0 };
      requirePacLedger(saved);
      const ledger = saved.value, groups = new Map();
      for (const entry of ledger.entries) {
        if (candidates && !candidates.has(digest(JSON.stringify(entry)))) continue;
        if (isPac(entry)) continue; // PAC has a separate verified media store and completion proof.
        if (target && (entry.ownerHash !== target.ownerHash ||
          (entry.preparedId !== target.id && entry.orderId !== target.authorization?.originalOrderId))) continue;
        const key = planKey(entry);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(entry);
      }
      // Scan a rotating window on the minute cron. A blocked early job cannot
      // starve later jobs. Never split a film and its supplemental reservations.
      const page = target ? 0 : Math.floor(now() / 60_000) % Math.max(1, Math.ceil(groups.size / 8));
      const start = page * 8;
      const window = [...groups.values()].slice(start, start + 8);
      const proofs = await Promise.all(window.map(async entries => {
        try {
          return await completionProof(entries, target);
        } catch {
          console.warn('Film completion could not be verified. Reservation retained for reconciliation.');
          return null;
        }
      }));
      const completed = proofs.filter(Boolean);
      if (!completed.length) return { released: 0 };
      const removed = completed.flatMap(({ matched, mediaHash }) => matched.map(entry => ({ entry, mediaHash })));
      candidates = new Set(removed.map(({ entry }) => digest(JSON.stringify(entry))));
      const next = withoutCompleted(ledger, removed, now());
      await Promise.all(completed.map(proof => proof.recheck()));
      try { await write(FAL_FUNDING_PATH, next, saved.etag); } catch { /* Read back a possible lost reply. */ }
      const confirmed = await read(FAL_FUNDING_PATH);
      requirePacLedger(confirmed);
      if (!confirmed.value.entries.some(e => removed.some(r => r.entry.orderId === e.orderId)))
        return { released: removed.length };
    }
    throw unavailable();
  }
  async function releaseExpiredOrder(orderId, expectedQuoteId) {
    try {
      requireValue(HASH.test(orderId || '') && HASH.test(expectedQuoteId || ''));
      const path = `payments/orders/${orderId}.json`;
      for (let attempt = 0; attempt < 3; attempt++) {
        let record = await read(path), value = record?.value;
        requireValue(record?.etag && value?.id === orderId && value.quoteId === expectedQuoteId && fundingCycleCanExpire(value, now()));
        const entry = orderEntry(value);
        if (!releaseMatches(value.fundingRelease, entry)) {
          const fence = { version: 1, kind: 'unattempted-funding-cycle-release',
            ...Object.fromEntries(identityFields.map(field => [field, entry[field]])),
            releaseId: randomUUID(), releasedAt: new Date(now()).toISOString() };
          const next = { ...value, status: 'uncertain', checkoutBlock: 'production-funding',
            fundingRelease: fence, changeId: randomUUID(), updatedAt: fence.releasedAt };
          // Fencing the order first invalidates every in-flight invoice claimant's
          // old ETag. A release receipt can never precede that durable fence.
          try { await write(path, next, record.etag); } catch { continue; }
          record = await read(path);
          if (!record?.value || digest(JSON.stringify(record.value)) !== digest(JSON.stringify(next))) continue;
          value = record.value;
        }
        const receiptPath = releasePath(entry), receipt = value.fundingRelease;
        let saved = await read(receiptPath);
        if (!saved) {
          try { await write(receiptPath, receipt); } catch { /* An uncertain immutable write requires exact readback. */ }
          saved = await read(receiptPath);
        }
        requireValue(saved?.value && digest(JSON.stringify(saved.value)) === digest(JSON.stringify(receipt)));
        return record;
      }
      throw unavailable();
    } catch { throw unavailable(); }
  }
  async function reserveAttempt(input, original, pac) {
    const wanted = entryFor(input);
    requireValue(typeof env.FAL_BILLING_KEY === 'string' && env.FAL_BILLING_KEY.length > 0
      && typeof env.FAL_BILLING_ACCOUNT === 'string' && /^[\w.-]{1,100}$/.test(env.FAL_BILLING_ACCOUNT));
    for (let attempt = 0; attempt < 3; attempt++) {
      const saved = await read(FAL_FUNDING_PATH), ledger = saved?.value;
      if (pac) requirePacLedger(saved);
      else requireValue(!saved || validLedger(saved));
      const holds = new Map((ledger?.entries || []).map(entry => [entry.orderId, entry]));
      // Immutable receipts remain valid after a newer checkout cycle replaces
      // the unattempted order. They cannot release that newer quote's budget.
      if (!pac) await batches([...holds.values()], async entry => {
        if (releaseMatches((await read(releasePath(entry)))?.value, entry)) holds.delete(entry.orderId);
      });
      const existing = holds.get(wanted.orderId);
      if (pac) requireValue(existing ? same(existing, wanted) : pac.firstShot);
      const paths = [], cursors = new Set();
      let cursor;
      do {
        const page = await listBlobs({ prefix: 'payments/orders/', limit: Math.min(1000, MAX_ORDERS - paths.length), ...(cursor ? { cursor } : {}) });
        requireValue(page && Array.isArray(page.blobs));
        for (const blob of page.blobs) {
          requireValue(/^payments\/orders\/[a-f0-9]{64}\.json$/.test(blob.pathname || ''));
          paths.push(blob.pathname);
        }
        requireValue(paths.length <= MAX_ORDERS && (!page.hasMore || page.blobs.length > 0
          && paths.length < MAX_ORDERS && typeof page.cursor === 'string' && page.cursor.length > 0 && !cursors.has(page.cursor)));
        if (page.hasMore) cursors.add(page.cursor);
        cursor = page.hasMore ? page.cursor : null;
      } while (cursor);
      requireValue(new Set(paths).size === paths.length);
      const orders = await batches(paths, async path => {
        const value = (await read(path))?.value;
        requireValue(value && path === `payments/orders/${value.id}.json`);
        if (value.merchantBinding?.environment === 'sandbox') return null;
        requireValue(value.merchantBinding?.environment === 'production');
        if (['declined', 'cancelled'].includes(value.status)) return null;
        requireValue(activeStatuses.has(value.status) && value.currency === 'USD');
        const budget = value.providerCostCents ?? value.providerCostEstimateCents;
        const entry = orderEntry(value);
        if (pac) {
          // PAC may observe a verified release but must never fence or expire a customer order.
          requireValue(entry.orderId !== wanted.orderId);
          if (await wasReleased(value)) return null;
        } else if (fundingCycleCanExpire(value, now())) {
          await releaseExpiredOrder(value.id, value.quoteId);
          if (holds.get(entry.orderId)?.quoteId === entry.quoteId) holds.delete(entry.orderId);
          return null;
        }
        const held = holds.get(entry.orderId);
        // A saved allowance may exceed the customer's original provider cost.
        const allowance = (await read(`production/allowances/${entry.orderId}.json`))?.value;
        if (allowance) {
          requireValue(allowance.orderId === entry.orderId && allowance.customerEmail === value.customerEmail
            && allowance.preparedId === entry.preparedId && allowance.manifestHash === entry.manifestHash
            && cents(allowance.maximumCostCents) && allowance.maximumCostCents >= budget);
          entry.maximumCostCents = allowance.maximumCostCents;
        }
        requireValue(!held || sameIdentity(held, entry));
        entry.maximumCostCents = Math.max(entry.maximumCostCents, held?.maximumCostCents || 0);
        return { ...entry, createdAt: held?.createdAt || new Date(now()).toISOString() };
      });
      for (const entry of orders.filter(Boolean)) holds.set(entry.orderId, entry);
      // Keep an existing owner test hold until its explicit ledger close.
      // Afterwards, a matching retirement prevents the paid order reappearing.
      const jobReads = new Map(), directProofs = new Map();
      const completed = await batches([...holds.values()], async entry => {
        if (isPac(entry)) return null;
        // Leave all existing reservations in place. Only exclude fulfilled legacy imports.
        if (pac && ledger.entries.some(prior => prior.orderId === entry.orderId)) return null;
        const key = planKey(entry);
        if (!jobReads.has(key)) jobReads.set(key, read(`production/jobs/${entry.ownerHash}/${entry.preparedId}.json`));
        const jobRecord = await jobReads.get(key);
        const job = jobRecord?.value;
        if (job?.ownerTestRetirement) {
          requireValue(entry.orderId !== wanted.orderId);
          if (ledger?.entries.some(prior => prior.orderId === entry.orderId)) return null;
          const recheck = await retiredTest(entry, jobRecord);
          return recheck ? { orderId: entry.orderId, recheck } : null;
        }
        // A checkout racing a completion must enforce the same storage and
        // identity checks as the worker before removing an existing hold.
        if (ledger?.entries.some(prior => prior.orderId === entry.orderId)) {
          if (!jobRecord) return null;
          // Share one private object check across the film and its cutaway.
          // A temporarily unavailable master must never authorize another start.
          let proof;
          if (job?.status === 'completed') {
            requireValue(entry.orderId !== wanted.orderId && entry.orderId !== original?.orderId);
            if (!directProofs.has(key)) directProofs.set(key, completionProof([entry], null, jobRecord).catch(() => null));
            proof = await directProofs.get(key);
          } else if (job?.status === 'failed') {
            proof = await completionProof([entry], null, jobRecord).catch(() => null);
          }
          return proof ? { orderId: entry.orderId, entry, mediaHash: proof.mediaHash, recheck: proof.recheck } : null;
        }
        if (job?.status === 'completed' && samePlan(entry, job)
          && HASH.test(job.media?.sha256 || '') && job.media.contentType === 'video/mp4'
          && job.media.pathname === `production/media/${entry.ownerHash}/${entry.preparedId}/${job.media.sha256}.mp4`)
          return { orderId: entry.orderId };
        const correction = await completedCorrection(entry);
        return correction ? { orderId: entry.orderId, recheck: correction.recheck } : null;
      });
      for (const fulfilled of completed.filter(Boolean)) holds.delete(fulfilled.orderId);
      // Both holds refer to the same preparation. The normal completed-media
      // check above retires them together. Only a live original studio hold
      // may admit a supplemental hold in this same ledger revision.
      if (original) requireValue(same(holds.get(original.orderId) || {}, original)
        && !(await read(releasePath(original))));
      requireValue(!completed.some(value => value?.orderId === wanted.orderId));
      const release = await read(releasePath(wanted));
      requireValue(pac ? !release : !releaseMatches(release?.value, wanted) && release?.value?.kind !== retirementKind);
      const current = holds.get(wanted.orderId);
      requireValue(!current || same(current, wanted));
      holds.set(wanted.orderId, { ...wanted, createdAt: existing?.createdAt || new Date(now()).toISOString() });
      requireValue(holds.size <= MAX_ORDERS);
      const required = [...holds.values()].reduce((total, entry) => total +
        (pac && !pac.firstShot && entry.orderId === wanted.orderId ? pac.remainingCostCents : entry.maximumCostCents), 0);
      requireValue(Number.isSafeInteger(required) && required <= await readFalCreditCents({ env, fetchImpl }));
      for (const fulfilled of completed) if (fulfilled?.recheck) await fulfilled.recheck();
      // A retry or later shot may only use the same hold. Never replenish it after provider debits.
      if (pac && existing) {
        const confirmed = await read(FAL_FUNDING_PATH);
        requirePacLedger(confirmed);
        if (confirmed.etag !== saved.etag) continue;
        requireValue(same(confirmed.value.entries.find(entry => entry.orderId === wanted.orderId) || {}, wanted));
        return true;
      }
      const released = completed.filter(item => item?.entry);
      const history = released.length ? withoutCompleted(ledger, released, now()).recentCompletions : ledger?.recentCompletions;
      const next = { version: 1, account: env.FAL_BILLING_ACCOUNT, revision: (ledger?.revision || 0) + 1,
        ...(history ? { recentCompletions: history } : {}),
        checkedAt: new Date(now()).toISOString(), entries: [...holds.values()].sort((a, b) => a.orderId.localeCompare(b.orderId)) };
      try {
        await write(FAL_FUNDING_PATH, next, saved?.etag);
        // An uncertain write cannot authorize an invoice. Read back this exact
        // ledger version; another writer forces the next full balance check.
        const confirmed = await read(FAL_FUNDING_PATH);
        if (confirmed?.value && digest(JSON.stringify(confirmed.value)) === digest(JSON.stringify(next)))
          return pac ? true : { recheck: async () => { await reserve(input); return true; } };
      } catch { /* Conditional conflict: bounded reread, never invoice here. */ }
    }
    throw unavailable();
  }
  async function reserve(input) {
    try { return await reserveAttempt(input); } catch { throw unavailable(); }
  }
  async function reserveCutaway(originalInput, input) {
    try {
      const original = entryFor(originalInput), wanted = entryFor(input);
      requireValue(wanted.orderId === cutawayFundingId(original.orderId) && wanted.ownerHash === original.ownerHash
        && wanted.preparedId === original.preparedId && wanted.manifestHash === original.manifestHash
        && wanted.maximumCostCents <= 2280 && wanted.maximumCostCents <= original.maximumCostCents);
      await verifyReservation(originalInput);
      const saved = await read(FAL_FUNDING_PATH);
      requireValue(validLedger(saved));
      // Polling an existing operation must never replenish a partially spent allowance.
      if (!saved.value.entries.some(entry => entry.orderId === wanted.orderId)) await reserveAttempt(input, original);
      await verifyReservation(originalInput);
      return await verifyReservation(input);
    } catch { throw unavailable(); }
  }
  function requirePacLedger(saved) {
    requireValue(typeof env.FAL_BILLING_ACCOUNT === 'string' && /^[\w.-]{1,100}$/.test(env.FAL_BILLING_ACCOUNT)
      && validLedger(saved) && saved.etag.length > 0);
  }
  function pacInput(input) {
    requireValue(input && !Object.hasOwn(input, 'orderId') && typeof input.quoteId === 'string' && HASH.test(input.quoteId));
    return { ...input, orderId: digest('pac-film-funding-v1:' + input.quoteId) };
  }
  async function pacAvailableCents(balanceCents) {
    try {
      requireValue(Number.isSafeInteger(balanceCents) && balanceCents >= 0);
      const saved = await read(FAL_FUNDING_PATH);
      requirePacLedger(saved);
      return Math.max(0, saved.value.entries.reduce((left, entry) => left - entry.maximumCostCents, balanceCents));
    } catch { throw unavailable(); }
  }
  async function reservePac(input, firstShot, remainingCostCents) {
    try {
      requireValue(typeof firstShot === 'boolean' && cents(remainingCostCents) && remainingCostCents <= input.maximumCostCents);
      return await reserveAttempt(pacInput(input), null, { firstShot, remainingCostCents });
    } catch { throw unavailable(); }
  }
  // The caller verifies durable completed media first. An uncertain render keeps its hold.
  async function releasePac(input) {
    try {
      const wanted = entryFor(pacInput(input));
      for (let attempt = 0; attempt < 3; attempt++) {
        const saved = await read(FAL_FUNDING_PATH);
        requirePacLedger(saved);
        const ledger = saved.value, held = ledger.entries.find(entry => entry.orderId === wanted.orderId);
        if (!held) return true;
        requireValue(same(held, wanted));
        const next = withoutCompleted(ledger, [{ entry: held }], now());
        try { await write(FAL_FUNDING_PATH, next, saved.etag); } catch { /* Reconcile a lost response by readback. */ }
        const confirmed = await read(FAL_FUNDING_PATH);
        requirePacLedger(confirmed);
        if (!confirmed.value.entries.some(entry => entry.orderId === wanted.orderId)) return true;
      }
      throw unavailable();
    } catch { throw unavailable(); }
  }
  return { reserve, reserveCutaway, verifyReservation, releaseExpiredOrder, wasReleased, pacAvailableCents, reservePac, releasePac, releaseCompleted };
}

export async function releaseCompletedFilm(job, options = {}) {
  if (!(options.env ?? process.env).FAL_BILLING_ACCOUNT) return { released: 0 };
  try { return await createFalFunding(options).releaseCompleted(job); }
  catch {
    console.warn('Film funding release pending. The scheduled reconciliation will retry.');
    return { released: 0, pending: true };
  }
}
