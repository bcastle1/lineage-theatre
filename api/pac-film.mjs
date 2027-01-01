import { createHash, timingSafeEqual } from 'node:crypto';
import { accessStatusForUser } from './_lib/access.mjs';
import { audit } from './_lib/admin.mjs';
import { getSession, limitAction, readBody, readRecord, userPath } from './_lib/auth.mjs';
import { passwordSetupRequired } from './_lib/auth-security.mjs';
import { streamPrivateVideo } from './_lib/local-video-handler.mjs';
import { createPacFilmService, PacFilmError } from './_lib/pac-film.mjs';

const ACTIONS = new Set(['capabilities', 'quote', 'start', 'status', 'history']);
const PROVIDERS = new Set(['fal', 'runway-kling-4']);
const ID = /^[a-f0-9]{64}$/;
const hash = value => createHash('sha256').update(value).digest();
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (code, message, status = 400) => { throw new PacFilmError(code, message, status); };

function privateRequest(req, env) {
  const secret = env.PAC_FILM_KEY;
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(secret) || secret === env.PAC_LOCAL_VIDEO_KEY)
    fail('PAC_FILM_NOT_CONFIGURED', 'The paid film connection needs a separate private key.', 503);
  const given = req.headers?.authorization;
  if (typeof given !== 'string' || given.length > 1024 || req.headersDistinct?.authorization?.length > 1
    || !timingSafeEqual(hash(given), hash(`Bearer ${secret}`)))
    fail('PAC_FILM_AUTHORIZATION_REQUIRED', 'Private PAC film authentication required.', 401);
}

function approved(actor, email) {
  if (!actor || actor.email !== email || passwordSetupRequired(actor) || accessStatusForUser(actor) !== 'approved')
    fail('PAC_FILM_ACCOUNT_UNAVAILABLE', 'The configured film account is unavailable.', 403);
  return actor;
}

function videoId(params) {
  const id = params.get('id');
  if (params.get('action') !== 'video' || !ID.test(id || '')
    || (params.has('download') && params.get('download') !== '1')
    || params.size !== (params.has('download') ? 3 : 2))
    fail('PAC_FILM_ARGUMENTS_INVALID', 'Use the saved film id and video action.');
  return id;
}

async function envelope(req, readBodyImpl) {
  let body;
  try { body = await readBodyImpl(req, 200_000); }
  catch { fail('PAC_FILM_ARGUMENTS_INVALID', 'Use valid JSON within 200,000 characters.'); }
  if (!plain(body) || Object.keys(body).length !== 3
    || !['action', 'provider', 'input'].every(key => Object.hasOwn(body, key))
    || !ACTIONS.has(body.action) || !PROVIDERS.has(body.provider) || !plain(body.input))
    fail('PAC_FILM_ARGUMENTS_INVALID', 'Supply a film action, provider (fal or runway-kling-4), and input object.');
  return body;
}

// PAC authorizes production actions. Only the signed-in owner of this film
// can stream it. Neither path accepts a worker action or caller-selected URL.
export function createPacFilmHandler({ env = process.env, service,
  accountFor = async email => (await readRecord(userPath(email)))?.value,
  sessionFor = getSession, limiter = limitAction, readBodyImpl = readBody, auditImpl = audit, getBlob } = {}) {
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Vary', 'Cookie, Authorization');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const send = (status, body) => {
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json');
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify(body));
    };
    try {
      const email = env.PAC_FILM_ACCOUNT_EMAIL;
      if (env.PAC_FILM_ENABLED !== 'true' || typeof email !== 'string' || email !== email.trim().toLowerCase()
        || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
        fail('PAC_FILM_NOT_CONFIGURED', 'The private PAC film connection requires an enabled account.', 503);
      const url = new URL(req.url, 'https://lineagetheater.com');
      if (req.method === 'GET' || req.method === 'HEAD') {
        const id = videoId(url.searchParams);
        if (req.headers?.authorization !== undefined)
          fail('PAC_FILM_SESSION_REQUIRED', 'Sign in to Lineage Theater to watch this film.', 401);
        const session = await sessionFor(req);
        if (!session?.user) fail('PAC_FILM_SESSION_REQUIRED', 'Sign in to watch this film.', 401);
        const actor = approved(session.user, email);
        service ??= createPacFilmService({ env });
        const media = await service.video(actor, id);
        if (media?.contentType !== 'video/mp4' || !Number.isSafeInteger(media.sizeBytes) || media.sizeBytes < 1
          || !ID.test(media.sha256 || '') || typeof media.pathname !== 'string' || !media.pathname
          || /[:?#\\]|^\/|(?:^|\/)\.\.(?:\/|$)/.test(media.pathname))
          fail('PAC_FILM_MEDIA_UNAVAILABLE', 'The finished film could not be verified.', 503);
        return await streamPrivateVideo(req, res, media, url.searchParams.has('download'),
          { getBlob, filename: 'lineage-film.mp4' });
      }
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'GET, HEAD, POST');
        fail('PAC_FILM_METHOD_INVALID', 'Use POST for PAC film actions.', 405);
      }
      if (url.search) fail('PAC_FILM_ARGUMENTS_INVALID', 'Supply production actions in the request body.');
      privateRequest(req, env);
      if (!await limiter('pac-film', 60, 60_000))
        fail('PAC_FILM_RATE_LIMITED', 'Wait before making another PAC film request.', 429);
      const body = await envelope(req, readBodyImpl);
      const actor = approved(await accountFor(email), email);
      service ??= createPacFilmService({ env });
      const result = await service.execute(actor, body);
      // A logging outage cannot turn a durable enqueue into an apparent failure.
      try {
        await auditImpl('private-ai-core', 'pac-film.' + body.action, body.provider,
          { renderId: typeof result?.id === 'string' && ID.test(result.id) ? result.id : null });
      } catch {}
      return send(body.action === 'start' ? 202 : 200, result);
    } catch (error) {
      if (res.headersSent || res.destroyed) { res.destroy?.(); return; }
      for (const header of ['Content-Length', 'Content-Range', 'Accept-Ranges', 'Content-Disposition']) res.removeHeader?.(header);
      if (error instanceof PacFilmError) return send(error.status, { error_code: error.code, message: error.message });
      if (error?.status === 416) return send(416, { error_code: 'PAC_FILM_RANGE_INVALID', message: 'Invalid video range.' });
      return send(503, { error_code: 'PAC_FILM_UNAVAILABLE',
        message: 'The private film service is unavailable. Check the existing request before retrying.' });
    }
  };
}

export default createPacFilmHandler();
