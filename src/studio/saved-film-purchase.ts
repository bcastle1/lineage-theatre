import { normalizeCheckoutConfiguration, normalizeFilmQuote, quoteMatchesConfiguration, type FilmQuote } from './checkout-contract';
import { normalizeLibraryEntry, type LibraryEntry } from './film-library';
import { preRenderQuoteMatches } from './film-prerender';

type Request = (path: string, body?: unknown) => Promise<unknown>;
const readQuote = async (request: Request, preparedId: string, key: string) =>
  normalizeFilmQuote(await request('/api/studio', { action: 'quote', preparedId, idempotencyKey: key }));

// Reusing the quote key rechecks the finished artifact without opening an invoice.
export async function recheckSavedFilmQuote(reviewed: FilmQuote, key: string, request: Request, now = Date.now) {
  const fresh = await readQuote(request, reviewed.preparedId, key);
  if (!fresh || Date.parse(fresh.expiresAt) <= now()
    || (['id', 'orderId', 'preparedId', 'manifestHash', 'filmId', 'filmTitle', 'amountCents', 'currency', 'expiresAt',
      'method', 'sandbox', 'deliveryFlow', 'deliveryTerms', 'refundTerms'] as const).some(field => fresh[field] !== reviewed[field])) {
    throw Object.assign(new Error('Review the current price and checkout terms before continuing.'), { code: 'QUOTE_EXPIRED' });
  }
}

export async function prepareSavedFilmCheckout({ entry, quoteKey, request, now = Date.now }: {
  entry: LibraryEntry; quoteKey: string; request: Request; now?: () => number;
}) {
  const detail = await request(`/api/library?action=detail&kind=plan&id=${entry.id}`) as { entry?: unknown };
  const current = normalizeLibraryEntry(detail?.entry);
  if (current.kind !== 'plan' || current.id !== entry.id || current.manifestHash !== entry.manifestHash || current.filmId !== entry.filmId
    || !current.production.artifactReady || !current.production.purchaseReady || !current.production.paymentLocked
    || !current.production.price || current.payments.length) throw new Error('This film’s checkout state changed. Refresh its saved status before continuing.');
  const config = normalizeCheckoutConfiguration(await request('/api/studio', { action: 'prepareCheckout' }));
  if (!config.available) throw new Error('Checkout is temporarily unavailable. Your finished film remains saved.');
  const quote = await readQuote(request, entry.id, quoteKey);
  if (!quote || !preRenderQuoteMatches(quote, { ...current, manifestHash: current.manifestHash!, price: current.production.price })
    || (config.readyFilmDeliveryTerms !== undefined && quote.deliveryFlow !== 'render-before-payment-v1')
    || !quoteMatchesConfiguration(quote, config) || Date.parse(quote.expiresAt) <= now())
    throw new Error('The checkout price did not match this finished film. No invoice was requested.');
  return quote;
}
