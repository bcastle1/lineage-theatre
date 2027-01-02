import { useEffect, useRef, useState } from "react";
import { CheckCircle2, CircleAlert, Clock, ExternalLink, Loader2, RefreshCw } from "lucide-react";
import { api } from "./model";
import { paymentStatusMessage, type FilmOrder } from "./checkout-contract";
import { libraryFilmLink, type LibraryEntry } from "./film-library";
import { checkingExistingPayment, confirmedFilmPayment, paidFilmPlaybackLink, paymentProductionSummary, paymentViewReentered, readPaymentFilm, watchPaymentConfirmation } from "./payment-confirmation";
import { completePaymentWindow, paymentWindowJustClosed, rememberPaymentWindow, reservePaymentWindow } from "./payment-window";
import FilmProductionProgress from "./FilmProductionProgress";
import "./payment-confirmation.css";

export default function PaymentConfirmation({ orderId, visible, productionAvailable, onPaid }: {
  orderId: string | null; visible: boolean; productionAvailable?: boolean; onPaid: (id: string) => void;
}) {
  const [savedOrder, setOrder] = useState<FilmOrder | null>(null), [film, setFilm] = useState<LibraryEntry | null>(null);
  const order = savedOrder?.id === orderId ? savedOrder : null;
  const [error, setError] = useState(""), [checking, setChecking] = useState(true), [reload, setReload] = useState(0);
  const [opening, setOpening] = useState(false);
  const latest = useRef({ visible, onPaid }); latest.current = { visible, onPaid };
  const heading = useRef<HTMLHeadingElement>(null);
  const previousView = useRef({ orderId, visible });
  const currentWatcher = useRef<ReturnType<typeof watchPaymentConfirmation> | null>(null);
  const wasVisible = useRef(visible);
  const reentered = paymentViewReentered(previousView.current, { orderId, visible }, order);
  useEffect(() => { setOrder(null); setFilm(null); }, [orderId]);
  useEffect(() => {
    previousView.current = { orderId, visible };
    if (!reentered) return;
    // A server-fenced unused checkout can reuse the order ID with a fresh
    // quote. Bind that current cycle on explicit navigation back to this view.
    setOrder(null); setFilm(null); setReload(value => value + 1);
  }, [orderId, visible, reentered]);
  useEffect(() => { if (visible) { heading.current?.focus({ preventScroll: true }); heading.current?.scrollIntoView({ block: "start" }); } }, [visible, orderId]);
  useEffect(() => {
    setError(""); setChecking(true);
    if (!orderId) { setChecking(false); return; }
    let active = true;
    const watcher = watchPaymentConfirmation({ id: orderId, request: api,
      isVisible: () => latest.current.visible && document.visibilityState === "visible",
      onPaid: saved => { latest.current.onPaid(saved.id); completePaymentWindow(saved.id); },
      onOrder: async saved => {
        if (!active) return;
        setOrder(saved); setError(""); setChecking(false);
        if (confirmedFilmPayment(saved) || checkingExistingPayment(saved) && latest.current.visible) {
          try { const entry = await readPaymentFilm(api, saved); if (active) setFilm(entry); }
          catch { if (active) { setFilm(null); setError(confirmedFilmPayment(saved)
            ? "Payment received. Film status is temporarily unavailable. Check again or open your film library; do not pay again."
            : "Film status is temporarily unavailable. You can check again or open your film library."); } }
        } else setFilm(null);
      },
      onError: message => { if (active) { setChecking(false); setError(message); } },
    });
    currentWatcher.current = watcher;
    const refresh = () => { if (document.visibilityState === "visible") void watcher.refresh(); };
    window.addEventListener("focus", refresh); window.addEventListener("pageshow", refresh); document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false; watcher.stop(); currentWatcher.current = null;
      window.removeEventListener("focus", refresh); window.removeEventListener("pageshow", refresh); document.removeEventListener("visibilitychange", refresh);
    };
  }, [orderId, reload]);
  useEffect(() => {
    if (visible && !wasVisible.current) void currentWatcher.current?.refresh();
    wasVisible.current = visible;
  }, [visible]);
  const pending = checkingExistingPayment(order);
  useEffect(() => {
    if (!orderId || !pending) return;
    const timer = setInterval(() => { if (paymentWindowJustClosed(orderId)) void currentWatcher.current?.refresh(); }, 1_000);
    return () => clearInterval(timer);
  }, [orderId, pending]);
  const paid = confirmedFilmPayment(order);
  const playbackLink = paid ? paidFilmPlaybackLink(order, film) : null;
  const ready = Boolean(playbackLink);
  const matchingFilm = film?.id === order?.preparedId && film?.filmId === order?.filmId ? film : null;
  const production = matchingFilm?.production;
  useEffect(() => {
    if (!visible || reentered || !playbackLink) return;
    if (window.location.hash !== playbackLink) window.location.hash = playbackLink;
  }, [visible, reentered, playbackLink]);
  function openPayment() {
    if (!order?.invoiceUrl || order.status !== "awaiting-payment" || order.requiresReview || opening) return;
    setOpening(true);
    const handle = reservePaymentWindow();
    if (handle.open(order.invoiceUrl)) { rememberPaymentWindow(order.id, handle); setError(""); }
    else setError("Your browser did not open the invoice. Allow pop-ups for Lineage Theatre, then select View existing QuickBooks invoice.");
    handle.close(); setOpening(false);
  }
  return <section hidden={!visible} className="payment-confirmation" aria-labelledby="paid-film-heading">
    <p className="eyebrow">LINEAGE THEATRE · PAYMENT & PRODUCTION</p>
    <h1 id="paid-film-heading" tabIndex={-1} ref={heading}>Your paid film</h1>
    {!orderId ? <p className="feedback warning" role="alert">This payment link is incomplete. Open your film library to find your saved order.</p> : <>
      <div className="payment-confirmation-status" role="status" data-tone={paid ? "paid" : checking ? "checking" : pending ? "awaiting" : "review"}>
        {paid ? <CheckCircle2 size={26} aria-hidden="true" /> : checking ? <Loader2 size={26} className="spin" aria-hidden="true" /> : pending ? <Clock size={26} aria-hidden="true" /> : <CircleAlert size={26} aria-hidden="true" />}
        <div><h2>{paid ? order?.sandbox ? "Test payment confirmed" : "Payment received" : checking ? "Checking your payment" : order?.checkoutBlock === "production-funding" ? "Payment page not created" : pending ? "Waiting for payment confirmation" : "Payment needs review"}</h2>
          {order && <p>{order.filmTitle} · {(order.amountCents / 100).toLocaleString(undefined, { style: "currency", currency: "USD" })}{paid ? order.sandbox ? " test payment" : " paid to BROCOTech" : order.checkoutBlock === "production-funding" ? " quoted total" : " invoice total"}</p>}
        </div>
      </div>
      {paid ? <p className="payment-confirmation-summary">{paymentProductionSummary(order, film, productionAvailable)}</p>
        : pending ? <p>We’re checking this invoice with QuickBooks. If you’ve submitted payment, you can stay on this page. {production?.artifactReady
          ? "Your finished film opens automatically once payment is confirmed." : "Once payment is confirmed, you can follow your film here."}</p>
          : order ? <p>{paymentStatusMessage(order)}</p> : <p>We verify your saved order before confirming a purchase. Opening this page does not charge you.</p>}
      {order && production?.status !== "retired" && <FilmProductionProgress filmKey={order.preparedId} paid={paid} paymentPending={pending}
        studioFunded={production?.deliveryFlow === "render-before-payment-v1"} ready={ready || (!paid && production?.artifactReady === true)} available={productionAvailable} status={production?.status}
        completedShots={production?.completedShots} shotCount={production?.shotCount} progress={production?.progress}
        needsAttention={production?.needsAttention} workerReady={production?.workerReady} message={production?.message} />}
      {order?.invoiceNumber && <p className="field-note">Invoice {order.invoiceNumber} · Confirmation is checked with QuickBooks.</p>}
      {error && <p className="feedback error" role="alert">{error}</p>}
      <div className="action-group">
        {pending && order?.status === "awaiting-payment" && order.invoiceUrl && <button className="button secondary" disabled={opening} onClick={openPayment}><ExternalLink size={16} />View existing QuickBooks invoice</button>}
        <button className={pending ? "button primary" : "button secondary"} disabled={checking} onClick={() => void currentWatcher.current?.refresh()}><RefreshCw size={16} />Check payment status</button>
        {order && <a className={`button ${ready ? "primary" : "secondary"}`} href={libraryFilmLink(order.preparedId)}>{ready ? "Watch your film" : "View saved film"}</a>}
        <a className="text-button payment-confirmation-help" href={`mailto:admin@brocotech.ai?subject=${encodeURIComponent(`Lineage Theatre payment ${orderId}`)}`}>Get help</a>
      </div>
      {ready && film?.mediaUrl && <video controls preload="metadata" src={film.mediaUrl} aria-label="Your finished paid film" />}
      {paid && production?.status !== "retired" && <p className="field-note">Your payment and saved film stay in your account. Watch and download become available here and in your film library when the finished video is verified.</p>}
    </>}
    {!orderId && <a className="button secondary" href="#library">Open film library</a>}
  </section>;
}
