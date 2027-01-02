import { normalizeFilmOrder, type FilmOrder } from "./checkout-contract";
import { normalizeLibraryEntry, libraryCanWatch, libraryFilmLink, type LibraryEntry } from "./film-library";
import { normalizeFilmProgress } from "./film-production-progress";

type Request = (path: string, body?: unknown) => Promise<unknown>;
export function paymentViewReentered(previous: { orderId: string | null; visible: boolean }, current: { orderId: string | null; visible: boolean }, order: FilmOrder | null) {
  return Boolean(current.orderId && previous.orderId === current.orderId && !previous.visible && current.visible
    && order?.id === current.orderId && order.checkoutBlock === "production-funding");
}
export function confirmedFilmPayment(order: FilmOrder | null) {
  return Boolean(order?.status === "captured" && order.charged === true && order.receiptAvailable
    && !order.requiresReview && order.refundedCents === 0);
}
export function checkingExistingPayment(order: FilmOrder | null) {
  return Boolean(order && !order.checkoutBlock && (order.status === "awaiting-payment" && !order.requiresReview
    || order.status === "uncertain" && order.confirmationPending === true));
}
function paymentFilmMatches(order: FilmOrder, entry: LibraryEntry) {
  return entry.kind === "plan" && entry.id === order.preparedId && entry.filmId === order.filmId
    && entry.payments.some(payment => payment.id === order.id && payment.amountCents === order.amountCents
      && payment.currency === order.currency && payment.sandbox === order.sandbox
      && payment.status === order.status && payment.refundedCents === order.refundedCents
      && payment.requiresReview === order.requiresReview && payment.receiptAvailable === order.receiptAvailable);
}
export function paidFilmPlaybackLink(order: FilmOrder | null, entry: LibraryEntry | null): string | null {
  if (!order || !entry || !confirmedFilmPayment(order) || !paymentFilmMatches(order, entry) || !libraryCanWatch(entry)) return null;
  return libraryFilmLink(entry.id);
}
export function verifyPaymentReturnOrder(value: unknown, id: string, previous?: FilmOrder | null): FilmOrder {
  const order = normalizeFilmOrder(value);
  if (!order || order.id !== id || previous && (["quoteId", "preparedId", "filmId", "amountCents", "currency", "sandbox", "checkoutMethod"] as const)
    .some(key => order[key] !== previous[key])) throw new Error("Your payment could not be verified. Do not pay again. Please check its status.");
  return order;
}
export async function readPaymentConfirmation(request: Request, id: string, previous?: FilmOrder | null, reconcile = true) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Choose a saved payment from your film library.");
  let order = verifyPaymentReturnOrder(await request(`/api/studio?action=order&id=${id}`), id, previous);
  if (checkingExistingPayment(order) && reconcile) order = verifyPaymentReturnOrder(await request("/api/studio", { action: "checkPayment", orderId: id }), id, order);
  return order;
}
export async function readPaymentFilm(request: Request, order: FilmOrder): Promise<LibraryEntry> {
  const value = await request(`/api/library?action=detail&kind=plan&id=${order.preparedId}`) as { entry?: unknown };
  const entry = normalizeLibraryEntry(value?.entry);
  if (!paymentFilmMatches(order, entry))
    throw new Error("The film for this payment could not be verified. Your payment remains saved.");
  return entry;
}

// This watcher stays mounted in the signed-in workspace, including while the
// payment tab is foreground or the customer visits another studio section.
// It only reconciles an existing order; it never creates an invoice or charge.
export function watchPaymentConfirmation({ id, request, onOrder, onPaid, onError, isVisible = () => true,
  setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now }: {
  id: string; request: Request; onOrder: (order: FilmOrder) => void | Promise<void>;
  onPaid: (order: FilmOrder) => void; onError: (message: string) => void; isVisible?: () => boolean;
  setTimer?: typeof setTimeout; clearTimer?: typeof clearTimeout; now?: () => number;
}) {
  let stopped = false, inFlight = false, notified = false, returnedDuringCheck = false, previous: FilmOrder | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined, lastCheck = -Infinity, retryAfter = 0, failures = 0, confirmedAt: number | null = null;
  const started = now(), accountingChecks: number[] = [];
  const clear = () => { if (timer !== undefined) clearTimer(timer); timer = undefined; };
  const schedule = (delay: number, returned = false) => { clear(); if (!stopped) timer = setTimer(() => void refresh(returned), delay); };
  async function refresh(returned = true) {
    if (stopped) return;
    if (inFlight) { if (returned) returnedDuringCheck = true; return; }
    const at = now(), eligibleAt = Math.max(lastCheck + 2_000, retryAfter);
    if (at < eligibleAt) { schedule(eligibleAt - at, returned); return; }
    if (previous && !checkingExistingPayment(previous) && !isVisible()) { schedule(30_000); return; }
    clear(); inFlight = true; lastCheck = at;
    try {
      // Keep headroom below the account reconciliation limit. Once the active
      // window or hourly budget is used, keep reading the order updated by cron.
      while (accountingChecks.length && accountingChecks[0] <= at - 3_600_000) accountingChecks.shift();
      const allowReconcile = accountingChecks.length < 48 && (returned || at - started < 24 * 60_000);
      const order = await readPaymentConfirmation((path, body) => {
        if (body) accountingChecks.push(at);
        return request(path, body);
      }, id, previous, allowReconcile);
      if (stopped) return;
      previous = order;
      if (confirmedFilmPayment(order) && !notified) { notified = true; confirmedAt = now(); onPaid(order); }
      await onOrder(order);
      failures = 0; retryAfter = 0;
    } catch (cause) {
      if (!stopped) {
        const status = (cause as { status?: number })?.status;
        if (status === 401 || status === 403 || status === 404) {
          stopped = true;
          onError("This saved payment is unavailable to this session. Sign in to the account used for the purchase, or contact the studio. Do not pay again.");
        } else {
          failures++;
          retryAfter = now() + (status === 429 ? 60_000 : Math.min(60_000, 5_000 * 2 ** Math.min(failures - 1, 4)));
          onError("We could not refresh your payment or film status. We’ll check again automatically. If you submitted payment, please do not pay again.");
        }
      }
    }
    finally {
      inFlight = false;
      const age = now() - (confirmedAt ?? started), returned = returnedDuringCheck;
      const delay = returned ? Math.max(0, lastCheck + 2_000 - now()) : age < 30_000 ? 5_000 : age < 120_000 ? 10_000 : 30_000;
      returnedDuringCheck = false;
      if (!stopped) schedule(Math.max(delay, retryAfter - now()), returned);
    }
  }
  void refresh();
  return { refresh, stop: () => { stopped = true; clear(); } };
}
export function paymentProductionSummary(order: FilmOrder | null, film: LibraryEntry | null, available?: boolean) {
  if (!confirmedFilmPayment(order)) return "We are waiting for confirmed payment before showing production progress.";
  if (!film) return "Payment received. We are checking your saved film's production status.";
  if (film.production.status === "retired") return "This test order was retired. The saved plan and original payment receipt remain available in your library.";
  if (libraryCanWatch(film)) return "Your finished film is ready to watch and download.";
  if (!film.production.needsAttention && film.production.status === "uncertain"
    && normalizeFilmProgress(film.production.progress)?.stage === "reconciling")
    return "Your payment is confirmed. We are checking your existing production request automatically. You do not need to pay again.";
  if (film.production.needsAttention || ["failed", "uncertain"].includes(film.production.status)) return "Your payment is confirmed. The studio needs to resolve a production issue before your film can continue. You do not need to pay again.";
  if (film.production.status === "queued") return film.production.message || "Your payment is confirmed and your film is queued for production.";
  if (["processing", "submitting", "verifying", "completed"].includes(film.production.status)) return "Your payment is confirmed and your film is in production. Follow its progress below.";
  return available === false ? "Your payment is confirmed, but film production is currently unavailable and your film has not started. The studio must resolve this before a delivery time can be estimated. You do not need to pay again."
    : "Your payment is confirmed. Your saved film is waiting for production to start; its delivery estimate will appear when production timing is available.";
}
