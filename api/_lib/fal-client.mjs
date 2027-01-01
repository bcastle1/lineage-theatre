import { digest, readRecord, writeRecord } from './auth.mjs';
import { policyMemoryPath, seedancePolicyBinding } from './fal-policy-cutaway.mjs';

export const FAL_MODELS = Object.freeze({
  seedance26: 'bytedance/seedance-2.6/reference-to-video',
  seedance26Text: 'bytedance/seedance-2.6/text-to-video',
  kling45: 'kling/v4.5-preview/reference-to-video',
  kling45Text: 'kling/v4.5-preview/text-to-video',
  kling: 'fal-ai/kling-video/o3/pro/reference-to-video',
  seedance: 'bytedance/seedance-2.5/us/reference-to-video',
  seedanceText: 'bytedance/seedance-2.5/us/text-to-video',
  // Historical endpoint identities remain readable for reconciliation.
  wan: 'alibaba/wan-3.0/reference-to-video',
  reference: 'fal-ai/nano-banana-pro',
});
export const FAL_MEDIA_HOSTS = Object.freeze(['v3.fal.media', 'v3b.fal.media', 'v3c.fal.media', 'fal.media']);
export const ROUTED_ENDPOINTS = Object.freeze([FAL_MODELS.seedance26, FAL_MODELS.seedance26Text,
  FAL_MODELS.kling45, FAL_MODELS.kling45Text]);
const policyEndpoints = [FAL_MODELS.seedance, FAL_MODELS.seedanceText, ...ROUTED_ENDPOINTS];
const ID = /^[a-zA-Z0-9_-]{8,100}$/;
const HASH = /^[a-f0-9]{64}$/;
const failure = code => Object.assign(new Error('The video provider request needs attention.'), { code });

export function falMediaUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw failure('FAL_MEDIA_INVALID'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash
    || !FAL_MEDIA_HOSTS.includes(url.hostname) || value.length > 8192) throw failure('FAL_MEDIA_INVALID');
  return url.href;
}

// Convenience URLs are supplied by fal, but are still untrusted input. Never
// forward a credential to a different origin, endpoint namespace, or request.
export function falRequestUrl(value, endpoint, requestId, kind) {
  let url;
  try { url = new URL(value); } catch { throw failure('FAL_RECEIPT_INVALID'); }
  const root = endpoint.split('/').slice(0, 2).join('/');
  const endings = kind === 'status' ? [`/requests/${requestId}/status`] : [`/requests/${requestId}`, `/requests/${requestId}/response`];
  if (!ID.test(requestId) || url.origin !== 'https://queue.fal.run' || url.username || url.password || url.search || url.hash
    || ![root, endpoint].some(prefix => endings.some(end => url.pathname === `/${prefix}${end}`))) throw failure('FAL_RECEIPT_INVALID');
  return url.href;
}

async function boundedJson(response) {
  if (!response.body) throw failure('FAL_RESPONSE_INVALID');
  const reader = response.body.getReader(); let size = 0; const chunks = [];
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > 2_000_000) throw failure('FAL_RESPONSE_INVALID');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch { throw failure('FAL_RESPONSE_INVALID'); }
  finally { await reader.cancel().catch(() => {}); }
}

export const falRequestPath = identity => {
  if (!HASH.test(identity || '')) throw failure('FAL_IDENTITY_INVALID');
  return `production/fal/requests/${identity}.json`;
};

export function falDownstreamFailure(body) {
  const errors = Array.isArray(body?.detail) ? body.detail : [];
  return errors.length === 1 && errors[0]?.type === 'downstream_service_error'
    && errors[0].msg === 'Downstream service error' && Array.isArray(errors[0].loc)
    && errors[0].loc.length === 1 && errors[0].loc[0] === 'body' && !body.video && !body.images;
}

function contentPolicyViolation(body) {
  const detail = body?.detail;
  return Array.isArray(detail) && detail.length === 1 && detail[0]?.type === 'content_policy_violation'
    && Array.isArray(detail[0].loc) && detail[0].loc.length === 1 && detail[0].loc[0] === 'body'
    && !body.video && !body.images;
}

// At most one POST for a durable operation identity, including across workers.
// A timeout or lost receipt never authorizes another submission. An unresolved
// claim is retained for provider reconciliation; polling cannot create work.
export function createFalClient({ key = () => process.env.FAL_KEY, read = readRecord, write = writeRecord,
  fetchImpl = fetch, now = Date.now, submissionEndpoints = [FAL_MODELS.seedance, FAL_MODELS.seedanceText],
  routedKey = () => process.env.FAL_ROUTED_VIDEO_KEY } = {}) {
  function credential(endpoint) {
    const source = ROUTED_ENDPOINTS.includes(endpoint) ? routedKey : key;
    return typeof source === 'function' ? source() : source;
  }
  async function request(endpoint, url, method, body, { terminal = false, requestMatched = false } = {}) {
    const secret = credential(endpoint);
    if (!secret || typeof secret !== 'string') throw failure('FAL_KEY_REQUIRED');
    const response = await fetchImpl(url, { method, redirect: 'error', credentials: 'omit', cache: 'no-store',
      headers: { Authorization: `Key ${secret}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      if (terminal && response.status === 422) {
        const body = await boundedJson(response);
        const errors = Array.isArray(body?.detail) ? body.detail : [];
        if (requestMatched && contentPolicyViolation(body)) {
          throw Object.assign(failure('FAL_RENDER_FAILED'), { failureType: 'content_policy_violation' });
        }
        throw failure(errors.length && errors.every(error => error?.type === 'file_too_large')
          ? 'FAL_REFERENCE_TOO_LARGE' : 'FAL_RENDER_FAILED');
      }
      // A completed request's result repeats the model's own error response.
      // Recognize only this known terminal shape after the queue confirms
      // the exact request. Generic 5xx/transport failures remain unresolved.
      // Provider details can echo private input; retain only the fixed code.
      if (terminal && requestMatched && response.status === 500) {
        const body = await boundedJson(response);
        if (falDownstreamFailure(body))
          throw failure('FAL_DOWNSTREAM_SERVICE_FAILED');
        throw failure('FAL_HTTP_500');
      }
      await response.body?.cancel(); throw failure(`FAL_HTTP_${response.status}`);
    }
    return boundedJson(response);
  }
  async function readPolicyMarker(binding, endpoint) {
    const marker = (await read(policyMemoryPath(binding.ownerHash, binding.fingerprint)))?.value;
    if (!marker) return null;
    if (marker.version !== 1 || marker.ownerHash !== binding.ownerHash || marker.fingerprint !== binding.fingerprint
      || marker.endpoint !== endpoint || !ID.test(marker.sourceRequestId || '') || !HASH.test(marker.sourceInputHash || ''))
      throw failure('FAL_POLICY_RECORD_INVALID');
    const source = (await read(falRequestPath(marker.sourceIdentity)))?.value;
    if (source?.state !== 'failed' || source.blockedBy || source.result || source.identity !== marker.sourceIdentity
      || source.requestId !== marker.sourceRequestId || source.inputHash !== marker.sourceInputHash || source.endpoint !== endpoint
      || (source.policy && (source.policy.ownerHash !== binding.ownerHash || source.policy.fingerprint !== binding.fingerprint)))
      throw failure('FAL_POLICY_RECORD_INVALID');
    return marker;
  }
  async function rememberPolicyRejection(job, binding) {
    const candidate = { version: 1, ...binding, endpoint: job.endpoint, sourceIdentity: job.identity,
      sourceInputHash: job.inputHash, sourceRequestId: job.requestId };
    const path = policyMemoryPath(binding.ownerHash, binding.fingerprint);
    try { await write(path, candidate); } catch { /* Another exact input may have recorded its rejection first. */ }
    const saved = await readPolicyMarker(binding, job.endpoint);
    if (!saved) throw failure('FAL_POLICY_RECORD_UNCONFIRMED');
    return saved;
  }
  async function submit({ identity, endpoint, input, policyAccount }, authorizeBeforePost) {
    if (!Object.values(FAL_MODELS).includes(endpoint)) throw failure('FAL_MODEL_INVALID');
    const path = falRequestPath(identity), inputHash = digest(JSON.stringify(input));
    const existing = await read(path);
    if (existing) {
      if (existing.value.endpoint !== endpoint || existing.value.inputHash !== inputHash) throw failure('FAL_IDEMPOTENCY_CONFLICT');
      // This state is written only when the approval check stopped a known
      // local claim before fetch. A lost provider reply can never enter it.
      if (existing.value.state !== 'awaiting-authorization' || existing.value.requestId || typeof authorizeBeforePost !== 'function') return existing.value;
    }
    if (!submissionEndpoints.includes(endpoint)) throw failure('FAL_LEGACY_SUBMISSION_DISABLED');
    if (!credential(endpoint)) throw failure('FAL_KEY_REQUIRED');
    const policy = policyAccount && policyEndpoints.includes(endpoint)
      ? seedancePolicyBinding(policyAccount, endpoint, input) : null;
    const claim = { version: 1, identity, endpoint, inputHash, state: 'submitting', createdAt: new Date(now()).toISOString(),
      ...(policy ? { policy } : {}) };
    async function blockKnownInput(marker, etag) {
      const stopped = { ...claim, state: 'failed', failureCode: 'FAL_RENDER_FAILED', failureType: 'content_policy_violation',
        checkedAt: new Date(now()).toISOString(), blockedBy: { sourceIdentity: marker.sourceIdentity, sourceRequestId: marker.sourceRequestId } };
      try { await write(path, stopped, etag); } catch { /* Read back the authoritative competing claim. */ }
      const saved = (await read(path))?.value;
      if (saved?.identity !== identity || saved.endpoint !== endpoint || saved.inputHash !== inputHash) throw failure('FAL_CLAIM_UNCONFIRMED');
      return saved;
    }
    // Read before acquiring a claim so a transient policy-store read error can
    // be retried without creating an ambiguous provider submission.
    const known = policy && await readPolicyMarker(policy, endpoint);
    if (known) return blockKnownInput(known, existing?.etag);
    try { await write(path, claim, existing?.etag); }
    catch {
      const saved = await read(path);
      if (saved?.value.endpoint === endpoint && saved.value.inputHash === inputHash) return saved.value;
      throw failure('FAL_CLAIM_UNCONFIRMED');
    }
    const stored = await read(path);
    if (!stored || stored.value.inputHash !== inputHash || stored.value.state !== 'submitting') throw failure('FAL_CLAIM_UNCONFIRMED');
    // Revalidate the grant after the local claim and directly before dispatch.
    // A denied or interrupted approval has sent nothing and can safely resume.
    if (authorizeBeforePost) {
      let permitted = false;
      try { permitted = await authorizeBeforePost() === true; } catch { /* Preserve the known unsubmitted claim. */ }
      if (!permitted) {
        try { await write(path, { ...claim, state: 'awaiting-authorization' }, stored.etag); } catch { /* Reconcile the stored claim. */ }
        throw failure('FAL_AUTHORIZATION_REQUIRED');
      }
    }
    let receipt;
    try {
      const current = policy && await readPolicyMarker(policy, endpoint);
      if (current) return await blockKnownInput(current, stored.etag);
      const result = await request(endpoint, `https://queue.fal.run/${endpoint}`, 'POST', input);
      receipt = { ...claim, state: 'queued', requestId: result.request_id,
        statusUrl: falRequestUrl(result.status_url, endpoint, result.request_id, 'status'),
        responseUrl: falRequestUrl(result.response_url, endpoint, result.request_id, 'result') };
    } catch (error) {
      const uncertain = { ...claim, state: 'uncertain', failureCode: /^FAL_[A-Z0-9_]+$/.test(error?.code || '') ? error.code : 'FAL_TRANSPORT_UNCONFIRMED' };
      try { await write(path, uncertain, stored.etag); } catch { /* Keep the claim; never resubmit. */ }
      return uncertain;
    }
    // Retrying a receipt write is safe. Retrying the generation POST is not.
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await read(path);
      if (current?.value.requestId === receipt.requestId) return current.value;
      if (!current || current.value.requestId || current.value.inputHash !== inputHash) throw failure('FAL_RECEIPT_CONFLICT');
      try { await write(path, receipt, current.etag); return receipt; } catch { /* Re-read before another conditional save. */ }
    }
    throw failure('FAL_RECEIPT_UNCONFIRMED');
  }
  async function poll(identity, { requireRequestMatch = false } = {}) {
    const path = falRequestPath(identity), record = await read(path), job = record?.value;
    if (!job) throw failure('FAL_REQUEST_MISSING');
    if (!Object.values(FAL_MODELS).includes(job.endpoint)) throw failure('FAL_MODEL_INVALID');
    if (['completed', 'failed'].includes(job.state)) return job;
    if (!job.requestId) return { ...job, state: 'uncertain' };
    const status = await request(job.endpoint, falRequestUrl(job.statusUrl, job.endpoint, job.requestId, 'status'), 'GET');
    if ((requireRequestMatch || status.request_id) && status.request_id !== job.requestId) throw failure('FAL_RECEIPT_CONFLICT');
    let next = { ...job, checkedAt: new Date(now()).toISOString() };
    if (status.status === 'COMPLETED') {
      const policyStatus = status.request_id === job.requestId && status.error_type === 'content_policy_violation';
      if ((status.error || status.error_type) && !policyStatus) next.state = 'failed';
      else {
        try {
          const result = await request(job.endpoint, falRequestUrl(job.responseUrl, job.endpoint, job.requestId, 'result'), 'GET', undefined,
            { terminal: true, requestMatched: status.request_id === job.requestId });
          // An error status contradicting a successful result cannot deliver
          // media or qualify as a policy refusal.
          next = policyStatus ? { ...next, state: 'uncertain' } : { ...next, state: 'completed', result };
        } catch (error) {
          if (!['FAL_REFERENCE_TOO_LARGE', 'FAL_RENDER_FAILED', 'FAL_DOWNSTREAM_SERVICE_FAILED'].includes(error.code)) throw error;
          next = { ...next, state: 'failed', failureCode: error.code };
          if (error.failureType === 'content_policy_violation') next.failureType = error.failureType;
        }
      }
    } else if (status.status === 'IN_QUEUE') next.state = 'queued';
    else if (status.status === 'IN_PROGRESS') next.state = 'processing';
    else next.state = 'uncertain';
    try { await write(path, next, record.etag); }
    catch {
      const saved = (await read(path))?.value;
      if (!saved) throw failure('FAL_RECEIPT_UNCONFIRMED');
      return saved;
    }
    if (next.state === 'failed' && next.failureType === 'content_policy_violation' && next.policy)
      await rememberPolicyRejection(next, next.policy);
    return next;
  }
  // Older receipts only record FAL_RENDER_FAILED. Confirm the reason with the
  // exact accepted request, without replacing its receipt or submitting work.
  async function verifyPolicyRejection(identity) {
    const job = (await read(falRequestPath(identity)))?.value;
    if (job?.identity !== identity || job.state !== 'failed' || job.result || !HASH.test(job.inputHash)
      || !policyEndpoints.includes(job.endpoint)
      || !ID.test(job.requestId || '') || (job.failureCode && job.failureCode !== 'FAL_RENDER_FAILED')) return null;
    const status = await request(job.endpoint, falRequestUrl(job.statusUrl, job.endpoint, job.requestId, 'status'), 'GET');
    if (status?.status !== 'COMPLETED' || status.request_id !== job.requestId
      || (status.error_type && status.error_type !== 'content_policy_violation')) return null;
    try {
      await request(job.endpoint, falRequestUrl(job.responseUrl, job.endpoint, job.requestId, 'result'), 'GET', undefined,
        { terminal: true, requestMatched: true });
    } catch (error) {
      if (error.failureType === 'content_policy_violation') {
        return { operationIdentity: identity, requestId: job.requestId, inputHash: job.inputHash, endpoint: job.endpoint,
          failureType: error.failureType, resultHttpStatus: 422 };
      }
      if (['FAL_REFERENCE_TOO_LARGE', 'FAL_RENDER_FAILED', 'FAL_DOWNSTREAM_SERVICE_FAILED'].includes(error.code)) return null;
      throw error;
    }
    return null;
  }
  async function classifyPolicyReceipt({ identity, endpoint, account, input }) {
    const job = (await read(falRequestPath(identity)))?.value;
    if (job?.state !== 'failed' || job.identity !== identity || job.endpoint !== endpoint || job.result) return null;
    const binding = seedancePolicyBinding(account, endpoint, input);
    if (job.inputHash !== digest(JSON.stringify(input)) || (job.policy &&
      (job.policy.fingerprint !== binding.fingerprint || job.policy.ownerHash !== binding.ownerHash))) throw failure('FAL_RECEIPT_CONFLICT');
    let marker = await readPolicyMarker(binding, endpoint);
    if (job.blockedBy) {
      if (job.requestId || job.failureType !== 'content_policy_violation' || !marker
        || marker.sourceIdentity !== job.blockedBy.sourceIdentity || marker.sourceRequestId !== job.blockedBy.sourceRequestId)
        throw failure('FAL_POLICY_RECORD_INVALID');
    } else {
      if (!ID.test(job.requestId || '')) return null;
      const alreadyVerified = marker?.sourceIdentity === identity && marker.sourceRequestId === job.requestId;
      if (!alreadyVerified && job.failureType !== 'content_policy_violation' && !(await verifyPolicyRejection(identity))) return null;
      if (!marker) marker = await rememberPolicyRejection(job, binding);
    }
    return { kind: job.blockedBy ? 'remembered-rejection' : 'provider-rejection', failureType: 'content_policy_violation',
      operationIdentity: identity, requestId: job.requestId || null, inputHash: job.inputHash, endpoint,
      fingerprint: binding.fingerprint, sourceIdentity: marker.sourceIdentity, sourceRequestId: marker.sourceRequestId };
  }
  function submitApproved(input, authorizeBeforePost) {
    if (typeof authorizeBeforePost !== 'function') throw failure('FAL_AUTHORIZATION_REQUIRED');
    return submit(input, authorizeBeforePost);
  }
  return { submit, submitApproved, poll, verifyPolicyRejection, classifyPolicyReceipt, get: async identity => (await read(falRequestPath(identity)))?.value || null };
}
