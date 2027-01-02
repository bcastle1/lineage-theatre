import { readRecord, writeRecord, digest, userPath } from "./auth.mjs";
import { list } from "@vercel/blob";
import { accessStatusForUser } from "./access.mjs";
import { productionQueue } from "./production-queue.mjs";

const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const PREFIX = "production/automatic-starts/";
export const automaticProductionPath = id => {
  if (!HASH.test(id || "")) throw new Error("Choose a saved payment.");
  return `${PREFIX}${id}.json`;
};

// This durable outbox connects recorded payment to the existing, independently
// authorized production queue. It never submits to a provider or changes money.
export function createAutomaticProduction({ read = readRecord, write = writeRecord,
  listBlobs = list, queue = productionQueue, now = Date.now, eager = true } = {}) {
  function eligible(order, id) {
    return order?.id === id && order.version === 1 && order.provider === "quickbooks"
      && order.checkoutMethod === "quickbooks-hosted-invoice" && order.status === "captured"
      && order.sandbox !== true && order.merchantBinding?.environment === "production"
      && order.confirmationSource === "quickbooks-accounting" && order.productionConsent === true
      && typeof order.productionConsentAt === "string" && Date.parse(order.productionConsentAt) <= now()
      && typeof order.capturedAt === "string" && Date.parse(order.capturedAt) <= now()
      && (order.refundedCents ?? 0) === 0 && !order.refundOperation
      && (!order.refunds || Array.isArray(order.refunds) && order.refunds.length === 0)
      && UUID.test(order.preparedId || "") && HASH.test(order.manifestHash || "")
      && typeof order.customerEmail === "string" && order.customerEmail === order.customerEmail.trim().toLowerCase()
      && /^[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+$/.test(order.customerEmail);
  }
  async function context(id) {
    const order = (await read(`payments/orders/${id}.json`))?.value;
    if (!eligible(order, id)) return null;
    const actor = (await read(userPath(order.customerEmail)))?.value;
    if (!actor || actor.email !== order.customerEmail || actor.mustChangePassword || accessStatusForUser(actor) !== "approved") return null;
    const job = (await read(`production/jobs/${digest(actor.email)}/${order.preparedId}.json`))?.value;
    if (!job || job.ownerTestRetirement || job.id !== order.preparedId || job.mode !== "customer" || job.status === "failed" || job.ownerHash !== digest(actor.email)
      || job.filmId !== order.filmId || job.manifestHash !== order.manifestHash
      || !job.manifest || digest(JSON.stringify(job.manifest)) !== order.manifestHash) return null;
    return { order, actor };
  }
  function matches(ticket, order) {
    return ticket?.version === 1 && ticket.id === order.id && ticket.email === order.customerEmail
      && ticket.preparedId === order.preparedId && ticket.manifestHash === order.manifestHash;
  }
  async function schedule({ id }) {
    const path = automaticProductionPath(id), current = await context(id);
    if (!current) return { state: "skipped" };
    const old = await read(path);
    if (old) {
      if (!matches(old.value, current.order)) throw new Error("The saved production assignment changed.");
      if (eager && old.value.state === "pending") {
        try { return await advance(id); } catch { /* Durable retry remains pending. */ }
      }
      return { state: old.value.state };
    }
    const ticket = { version: 1, id, email: current.actor.email, preparedId: current.order.preparedId,
      manifestHash: current.order.manifestHash, state: "pending", createdAt: new Date(now()).toISOString() };
    try { await write(path, ticket); }
    catch {
      const saved = await read(path);
      if (!matches(saved?.value, current.order)) throw new Error("Production scheduling could not be confirmed.");
      return { state: saved.value.state };
    }
    if (eager) { try { return await advance(id); } catch { /* The server sweep retries safely. */ } }
    return { state: "pending" };
  }
  async function advance(id) {
    const path = automaticProductionPath(id), old = await read(path);
    if (!old || old.value.state !== "pending") return { state: "skipped" };
    const current = await context(id);
    if (!current || !matches(old.value, current.order)) return { state: "skipped" };
    // Persist the reference-only queue entry as soon as captured payment and
    // saved consent are confirmed. The worker performs fresh live reversal,
    // provider readiness and spend-budget checks before any paid submission.
    try {
      const enqueue = queue.enqueueAutomatic || queue.enqueue;
      await enqueue.call(queue, { actor: current.actor, id: current.order.preparedId, orderId: id });
    } catch {
      const attemptedAt = new Date(now()).toISOString();
      const retry = { ...old.value, attempts: (Number.isSafeInteger(old.value.attempts) ? old.value.attempts : 0) + 1,
        lastAttemptAt: attemptedAt, lastFailureCode: "HANDOFF_RETRY" };
      try { await write(path, retry, old.etag); }
      catch {
        const saved = await read(path);
        if (!matches(saved?.value, current.order) || !["pending", "queued"].includes(saved.value.state)) throw new Error("Production handoff status could not be saved.");
        if (saved.value.state === "queued") return { state: "queued" };
      }
      return { state: "pending" };
    }
    try { await write(path, { ...old.value, state: "queued", queuedAt: new Date(now()).toISOString() }, old.etag); }
    catch {
      const saved = await read(path);
      if (!matches(saved?.value, current.order) || saved.value.state !== "queued") throw new Error("Production queue receipt could not be saved.");
    }
    return { state: "queued" };
  }
  async function run() {
    const result = { queued: 0, pending: 0, skipped: 0 };
    const cursorPath = "production/automatic-start-cursor.json", old = await read(cursorPath);
    // Keep each sweep bounded and resume its saved position. Enqueue only saves
    // references; the production worker performs live authorization before spend.
    const page = await listBlobs({ prefix: PREFIX, limit: 100, ...(old?.value.cursor ? { cursor: old.value.cursor } : {}) });
    let attempted = false, nextIndex = 0;
    const offset = Number.isSafeInteger(old?.value.index) ? old.value.index : 0;
    for (const [index, blob] of page.blobs.entries()) {
      if (index < offset) continue;
      const id = blob.pathname.startsWith(PREFIX) ? blob.pathname.slice(PREFIX.length, -5) : "";
      if (!HASH.test(id) || blob.pathname !== automaticProductionPath(id)) { result.skipped++; continue; }
      if ((await read(blob.pathname))?.value.state !== "pending") { result.skipped++; continue; }
      attempted = true;
      try { result[(await advance(id)).state]++; } catch { result.pending++; }
      nextIndex = index + 1;
      break;
    }
    const resume = attempted && nextIndex < page.blobs.length;
    try { await write(cursorPath, { cursor: resume ? old?.value.cursor || null : page.hasMore ? page.cursor : null, index: resume ? nextIndex : 0 }, old?.etag); } catch { /* Next scan is safe to repeat. */ }
    return result;
  }
  return { schedule, advance, run };
}

export const automaticProduction = createAutomaticProduction();
