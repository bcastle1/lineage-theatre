import { createHash, timingSafeEqual } from 'node:crypto';
import { accessStatusForUser } from './_lib/access.mjs';

const actions = new Set(['capabilities', 'start', 'status', 'history', 'review']);
const profiles = new Set(['archive', 'ltx']);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, allowed) => plain(value) && Object.keys(value).every(key => allowed.includes(key));
const hash = value => createHash('sha256').update(value).digest();
const authorized = (req, secret) => typeof secret === 'string' && /^[A-Za-z0-9_-]{43,128}$/.test(secret)
  && typeof req.headers?.authorization === 'string' && req.headers.authorization.length <= 1024
  && timingSafeEqual(hash(req.headers.authorization), hash(`Bearer ${secret}`));
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
const send = (res, status, body) => {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
};
const jobMetadata = job => Object.fromEntries(['id', 'filmId', 'title', 'status', 'progress', 'createdAt',
  'mode', 'durationSeconds', 'sizeBytes', 'mediaUrl', 'mediaSha256', 'message']
  .filter(key => job?.[key] !== undefined).map(key => [key, job[key]]));

function validateRequest(body) {
  if (!exactKeys(body, ['action', 'profile', 'input']) || Object.keys(body).length !== 3
    || !actions.has(body.action) || !profiles.has(body.profile) || !plain(body.input))
    fail('PAC_VIDEO_ARGUMENTS_INVALID', 'Use action, profile (archive or ltx), and an input object.');
  if (['capabilities', 'history'].includes(body.action) && Object.keys(body.input).length)
    fail('PAC_VIDEO_ARGUMENTS_INVALID', 'This action requires an empty input object.');
  if (body.action === 'status' && (!exactKeys(body.input, ['id']) || Object.keys(body.input).length !== 1
    || !/^[a-f0-9]{64}$/.test(body.input.id || '')))
    fail('PAC_VIDEO_ARGUMENTS_INVALID', 'Status requires the saved render id.');
  if (body.action === 'start' && !exactKeys(body.input, ['filmId', 'requestId', 'consent', 'title', 'duration', 'scenes',
    ...(body.profile === 'ltx' ? ['mode', 'characters', 'era', 'style', 'voice', 'speed'] : [])]))
    fail('PAC_VIDEO_ARGUMENTS_INVALID', 'Use the local renderer\'s saved film input; account and provider overrides are not accepted.');
  if (body.action === 'review' && (!exactKeys(body.input, ['id', 'sha256', 'decision', 'notes', 'checks'])
    || !/^[a-f0-9]{64}$/.test(body.input.id || '') || !/^[a-f0-9]{64}$/.test(body.input.sha256 || '')
    || !['approve', 'changes'].includes(body.input.decision)))
    fail('PAC_VIDEO_ARGUMENTS_INVALID', 'Review requires id, sha256, and decision (approve or changes).');
  return body;
}

// The caller can never choose an account, URL, model, workflow, shell command,
// provider, or billable generation operation. Customer routes stay retired.
export function createPacLocalVideoHandler({ env = process.env, services, accountFor, limiter, readBodyImpl,
  auditImpl, workerHandlerFor } = {}) {
  let defaults;
  async function dependencies() {
    if (services && accountFor && limiter && readBodyImpl && auditImpl && workerHandlerFor)
      return { services, accountFor, limiter, readBodyImpl, auditImpl, workerHandlerFor };
    defaults ??= (async () => {
      const [auth, video, handler, admin] = await Promise.all([
        import('./_lib/auth.mjs'), import('./_lib/local-video.mjs'),
        import('./_lib/local-video-handler.mjs'), import('./_lib/admin.mjs'),
      ]);
      const selected = services || {
        archive: video.createLocalVideoService({ profile: video.ARCHIVE_PROFILE, accountEmail: env.PAC_LOCAL_VIDEO_ACCOUNT_EMAIL }),
        ltx: video.createLocalVideoService({ profile: video.AI_VIDEO_PROFILE, accountEmail: env.PAC_LOCAL_VIDEO_ACCOUNT_EMAIL }),
      };
      return {
        services: selected,
        accountFor: accountFor || (async email => (await auth.readRecord(auth.userPath(email)))?.value),
        limiter: limiter || auth.limitAction, readBodyImpl: readBodyImpl || auth.readBody,
        auditImpl: auditImpl || admin.audit,
        workerHandlerFor: workerHandlerFor || (profile => handler.createLocalVideoHandler({ service: selected[profile],
          creationEnabled: true, workerKey: () => env[profile === 'ltx' ? 'LINEAGE_AI_VIDEO_WORKER_KEY' : 'LINEAGE_LOCAL_VIDEO_WORKER_KEY'] })),
      };
    })();
    return defaults;
  }
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Vary', 'Authorization');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const email = env.PAC_LOCAL_VIDEO_ACCOUNT_EMAIL;
      if (env.PAC_LOCAL_VIDEO_ENABLED !== 'true' || typeof email !== 'string' || email !== email.trim().toLowerCase()
        || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
        fail('PAC_VIDEO_NOT_CONFIGURED', 'The private PAC renderer needs its enabled setting and approved account.', 503);
      const url = new URL(req.url, 'https://lineagetheater.com');
      const worker = url.searchParams.get('worker') === '1';
      if (worker) {
        const profile = url.searchParams.get('profile');
        if (!profiles.has(profile) || [...url.searchParams.keys()].some(key => !['worker', 'profile', 'action', 'id', 'photo'].includes(key))
          || ['worker', 'profile', 'action', 'id', 'photo'].some(key => url.searchParams.getAll(key).length > 1))
          fail('PAC_VIDEO_ARGUMENTS_INVALID', 'Choose one private worker profile.');
        const key = env[profile === 'ltx' ? 'LINEAGE_AI_VIDEO_WORKER_KEY' : 'LINEAGE_LOCAL_VIDEO_WORKER_KEY'];
        // Existing worker keys allow 40+ characters, including standard base64.
        const given = req.headers?.authorization;
        if (typeof key !== 'string' || key.length < 40 || typeof given !== 'string' || given.length > 1024
          || !timingSafeEqual(hash(given), hash(`Bearer ${key}`)))
          fail('PAC_VIDEO_AUTHORIZATION_REQUIRED', 'Private worker authentication required.', 401);
        const d = await dependencies(), actor = await d.accountFor(email);
        if (!actor || actor.email !== email || actor.mustChangePassword || accessStatusForUser(actor) !== 'approved')
          fail('PAC_VIDEO_ACCOUNT_UNAVAILABLE', 'The configured renderer account is unavailable.', 403);
        return d.workerHandlerFor(profile)(req, res);
      }
      if (req.method !== 'POST') fail('PAC_VIDEO_METHOD_INVALID', 'Use POST for private PAC render actions.', 405);
      if (url.search) fail('PAC_VIDEO_ARGUMENTS_INVALID', 'Supply render actions in the request body.');
      if (!authorized(req, env.PAC_LOCAL_VIDEO_KEY))
        fail('PAC_VIDEO_AUTHORIZATION_REQUIRED', 'Private PAC renderer authentication required.', 401);
      const d = await dependencies();
      if (!await d.limiter('pac-local-video', 60, 60_000)) fail('PAC_VIDEO_RATE_LIMITED', 'Wait before making another private render request.', 429);
      let body;
      try { body = validateRequest(await d.readBodyImpl(req, 200_000)); }
      catch (error) { if (error.code) throw error; fail('PAC_VIDEO_ARGUMENTS_INVALID', 'The render request must be valid JSON within 200,000 characters.'); }
      const actor = await d.accountFor(email);
      if (!actor || actor.email !== email || actor.mustChangePassword || accessStatusForUser(actor) !== 'approved')
        fail('PAC_VIDEO_ACCOUNT_UNAVAILABLE', 'The configured renderer account is unavailable.', 403);
      if (body.action === 'start' && !await d.limiter(`pac-local-video-start:${body.profile}:${email}`, body.profile === 'ltx' ? 6 : 12, 86_400_000))
        fail('PAC_VIDEO_RATE_LIMITED', 'The private account\'s daily render limit is reached.', 429);
      const service = d.services[body.profile];
      const result = body.action === 'capabilities' ? await service.capabilities()
        : body.action === 'history' ? await service.history(actor)
        : body.action === 'status' ? await service.status(actor, body.input.id)
        : body.action === 'review' ? await service.review(actor, body.input)
        : await service.start(actor, body.input);
      // An audit outage cannot turn a durable enqueue into an apparent failure.
      try { await d.auditImpl('private-ai-core', 'local-video.' + body.action, body.profile,
        { renderId: result.id || null, status: result.status || null, preview: true }); } catch {}
      const output = body.action === 'history' ? {
        jobs: (result.jobs || []).slice(0, 10).map(jobMetadata),
        truncated: (result.jobs || []).length > 10, limit: 10,
      } : body.action === 'capabilities' ? result : jobMetadata(result);
      return send(res, body.action === 'start' ? 202 : 200, { ...output,
        source: 'Lineage Theatre private renderer', action: body.action, profile: body.profile,
        preview: true, paidProviderCalls: false, finalQualityVerified: false });
    } catch (error) {
      if (res.headersSent || res.destroyed) { res.destroy?.(); return; }
      const expected = /^PAC_VIDEO_[A-Z_]+$/.test(error.code || '');
      const validation = error.name === 'LocalVideoError' || error.constructor?.name === 'LocalVideoError';
      return send(res, expected ? error.status : validation ? error.status : 503, {
        error_code: expected ? error.code : validation ? 'PAC_VIDEO_RENDER_REJECTED' : 'PAC_VIDEO_UNAVAILABLE',
        message: expected || validation ? error.message : 'The private renderer is temporarily unavailable. Reconcile the same saved request before retrying.',
      });
    }
  };
}
export default createPacLocalVideoHandler();
