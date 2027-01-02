import { digest } from './auth.mjs';

// A private receipt collection, separate from jobs, consent, media and funding.
// There is no HTTP import action. The release operator writes a verified set once.
export const archivePath = owner => 'pac-films/' + owner + '/imports/receipts-v1.json';

function check(ok) {
  if (!ok) throw Error('Invalid historical film receipt.');
}

const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function usd(nanos) {
  const digits = nanos.toString().padStart(10, '0');
  return '$' + digits.slice(0, -9) + '.' + digits.slice(-9, -7) + digits.slice(-7).replace(/0+$/, '');
}

function project(owner, film, charges) {
  const { title, provider, createdAt, scenes, slug } = film;
  const runway = provider === 'runway-kling-4';
  check((runway || provider === 'fal') && typeof title === 'string' && /^[A-Za-z0-9 ()+.,-]{1,150}$/.test(title)
    && typeof slug === 'string' && /^[a-z0-9-]{1,64}$/.test(slug) && typeof createdAt === 'string'
    && Number.isFinite(Date.parse(createdAt)) && new Date(createdAt).toISOString() === createdAt
    && Array.isArray(scenes) && scenes.length > 0 && scenes.length <= 30);
  const id = digest(JSON.stringify(['pac-archive-v1', owner, provider, slug]));
  const filmId = [id.slice(0,8), id.slice(8,12), '8' + id.slice(13,16), 'a' + id.slice(17,20), id.slice(20,32)].join('-');
  const fmt = n => runway ? n + ' credits (' + usd(n * 10_000_000n) + ')' : usd(n);
  const lines = ['Imported test film. Scene charges (USD)' + (runway ? ' at $0.01 per credit.' : ' after discounts.')];
  let total = 0n, sources = 0n, reused = false;
  const included = new Set();
  for (const [i, scene] of scenes.entries()) {
    check(Array.isArray(scene) && scene.length >= 1 && scene.length <= 10 && new Set(scene).size === scene.length);
    let price = 0n, failures = 0, failedCost = 0n, originals = 0;
    const labels = [];
    for (const ref of scene) {
      const receipt = charges.get(ref);
      check(receipt && receipt.provider === provider);
      const value = BigInt(receipt.amount);
      if (receipt.slug === slug) {
        check(receipt.number === i + 1 && !included.has(ref));
        price += value;
        if (receipt.failed) { failures++; failedCost += value; }
        else originals++;
      } else {
        check(!receipt.failed);
        labels.push(receipt.model + ' #' + receipt.number + ' ' + fmt(value));
        reused = true;
      }
      if (!included.has(ref)) sources += value;
      included.add(ref);
    }
    check(originals === 1 || (labels.length && !failures));
    total += price;
    const failed = failures ? ' (' + failures + ' failed, ' + fmt(failedCost) + ' included)' : '';
    const reuse = labels.length ? ' new, reused ' + labels.join(' + ') : '';
    lines.push((i+1) + ' ' + fmt(price) + failed + reuse);
  }
  for (const [ref, r] of charges) if (r.provider === provider && r.slug === slug) check(included.has(ref));
  if (reused) lines.push('Unique source footage ' + fmt(sources) + ' including prior charges. Count those only once.');
  lines.push((reused ? 'New generation for this edit ' : 'Film total ') + fmt(total) + '.');
  const message = lines.join('\n');
  check(message.length <= 1000);
  return { id, filmId, title, provider, status: 'completed', progress: 100, createdAt,
    currency: 'USD', shotCount: scenes.length, archived: true, message };
}

export function archivedFilms(data, owner, provider) {
  if (!data) return [];
  check(hash(owner) && data.owner === owner && data.version === 1
    && Array.isArray(data.films) && data.films.length <= 100
    && Array.isArray(data.attempts) && data.attempts.length <= 1000);
  const charges = new Map(), slugs = new Set();
  for (const f of data.films) {
    check(!slugs.has(f.slug));
    slugs.add(f.slug);
  }
  for (const r of data.attempts) {
    check(hash(r.ref) && !charges.has(r.ref) && typeof r.failed === 'boolean'
      && Number.isSafeInteger(r.amount) && r.amount >= 0 && Number.isInteger(r.number) && r.number > 0
      && (r.provider === 'fal' ? ['Seedance 2.5 US','Seedance 2.6','Kling 4.5 Preview'].includes(r.model)
        : r.provider === 'runway-kling-4' && r.model === 'Kling 4.0')
      && data.films.some(f => f.slug === r.slug && f.provider === r.provider));
    charges.set(r.ref, r);
  }
  return data.films.map(f => project(owner, f, charges)).filter(f => f.provider === provider);
}
