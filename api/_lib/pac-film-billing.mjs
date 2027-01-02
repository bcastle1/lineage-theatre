import { ROUTED_ENDPOINTS } from './fal-client.mjs';

const maxScenes = 30;
const eligible = r => r && ['completed', 'failed'].includes(r.state) && !r.blockedBy
  && ROUTED_ENDPOINTS.includes(r.endpoint) && typeof r.identity === 'string' && /^[a-f0-9]{64}$/.test(r.identity)
  && typeof r.requestId === 'string' && /^[a-zA-Z0-9_-]{8,100}$/.test(r.requestId);

async function billingEvents(response) {
  if (response.status !== 200 || response.redirected) { await response.body?.cancel(); return null; }
  const reader = response.body.getReader(), chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 64 * 1024) return null;
      chunks.push(value);
    }
    const page = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
    if (page.has_more !== false || page.next_cursor !== null || !Array.isArray(page.billing_events)
      || page.billing_events.length > maxScenes) return null;
    return page.billing_events;
  } finally { await reader.cancel().catch(() => {}); }
}

// Worker-only, single best-effort lookup. A delayed or unavailable event leaves
// the scene charge unknown. It must never trigger a retry of the film.
export async function falSceneCharges(receipts, { env, fetchImpl = fetch } = {}) {
  const unknown = Array(receipts.length).fill(null), key = env?.PAC_FILM_FAL_BILLING_KEY;
  if (receipts.length > maxScenes || typeof key !== 'string' || !/^[!-~]+$/.test(key)) return unknown;
  const selected = receipts.map((r, i) => eligible(r) && receipts.every((other, j) => i === j
    || (other?.requestId !== r.requestId && other?.identity !== r.identity)) ? r : null);
  const ids = selected.filter(Boolean).map(r => r.requestId);
  if (!ids.length) return unknown;
  try {
    const url = `https://api.fal.ai/v1/models/billing-events?limit=${maxScenes}&request_id=${ids.join(',')}`;
    const events = await billingEvents(await fetchImpl(url, {
      method: 'GET', headers: { Authorization: `Key ${key}`, Accept: 'application/json' },
      redirect: 'error', cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(8_000),
    }));
    if (!events) return unknown;
    return selected.map(r => {
      if (!r) return null;
      const rows = events.filter(event => event?.request_id === r.requestId);
      if (rows.length !== 1 || rows[0].endpoint_id !== r.endpoint) return null;
      // fal defines this field on billed events as cost_total after discounts,
      // in integer billionths of a US dollar. Ignore model price estimates.
      const { cost_estimate_nano_usd: nanos, cost_total: usd } = rows[0];
      if (!Number.isSafeInteger(nanos) || nanos < 0) return null;
      if (usd !== undefined && (!Number.isFinite(usd) || usd < 0 || Math.round(usd * 1e9) !== nanos)) return null;
      return nanos;
    });
  } catch { return unknown; }
}
