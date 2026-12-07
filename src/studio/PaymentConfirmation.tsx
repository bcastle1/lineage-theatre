import { useEffect, useRef, useState } from "react";
import { CheckCircle2, CircleAlert, Clock, ExternalLink, Loader2, RefreshCw } from "lucide-react";
import { api } from "./model";
import { paymentStatusMessage, type FilmOrder } from "./checkout-contract";
import { libraryFilmLink, type LibraryEntry } from "./film-library";
import { confirmedFilmPayment, paidFilmPlaybackLink, paymentProductionSummary, paymentViewReentered, readPaymentFilm, watchPaymentConfirmation } from "./payment-confirmation";
import { completePaymentWindow, rememberPaymentWindow, reservePaymentWindow } from "./payment-window";
import FilmProductionProgress from "./FilmProductionProgress";
import "./payment-confirmation.css";

export default function PaymentConfirmation({ orderId, visible, productionAvailable, onPaid }: {
  orderId: string | null; visible: boolean; productionAvailable?: boolean; onPaid: (id: string) => void;
}) {
  const [order, setOrder] = useState<FilmOrder | null>(null), [film, setFilm] = useState<LibraryEntry | null>(null);
  const [error, setError] = useState(""), [checking, setChecking] = useState(true), [reload, setReload] = useState(0);
  const [opening, setOpening] = useState(false);
  const latest = useRef({ visible, onPaid }); latest.current = { visible, onPaid };
  const heading = useRef<HTMLHeadingElement>(null);
  const previousView = useRef({ orderId, visible });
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
        if (confirmedFilmPayment(saved) || saved.status === "awaiting-payment" && latest.current.visible) {
          try { const entry = await readPaymentFilm(api, saved); if (active) setFilm(entry); }
          catch { if (active) { setFilm(null); setError(confirmedFilmPayment(saved)
            ? "Payment received. Film status is temporarily unavailable. Check again or open your film library; do not pay again."
            : "Film status is temporarily unavailable. You can check again or open your film library."); } }
        } else setFilm(null);
      },
      onError: message => { if (active) { setChecking(false); setError(message); } },
    });
    const refresh = () => { if (document.visibilityState === "visible") void watcher.refresh(); };
    window.addEventListener("focus", refresh); document.addEventListener("visibilitychange", refresh);
    return () => { active = false; watcher.stop(); window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, [orderId, reload]);
  const paid = order?.id === orderId && confirmedFilmPayment(order);
  const playbackLink = paid ? paidFilmPlaybackLink(order, film) : null;
  const ready = Boolean(playbackLink);
  const matchingFilm = order?.id === orderId && film?.id === order?.preparedId && film?.filmId === order?.filmId ? film : null;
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
    else setError("Your browser did not open the payment tab. Allow pop-ups for Lineage Theatre, then select Open secure payment page. Your saved invoice will be reused.");
    handle.close(); setOpening(false);
  }
  return <section hidden={!visible} className="payment-confirmation" aria-labelledby="paid-film-heading">
    <p className="eyebrow">LINEAGE THEATRE · PAYMENT & PRODUCTION</p>
    <h1 id="paid-film-heading" tabIndex={-1} ref={heading}>Your paid film</h1>
    {!orderId ? <p className="feedback warning" role="alert">This payment link is incomplete. Open your film library to find your saved order.</p> : <>
      <div className="payment-confirmation-status" role="status" data-tone={paid ? "paid" : checking ? "checking" : order?.checkoutBlock !== "production-funding" && order?.status === "awaiting-payment" ? "awaiting" : "review"}>
        {paid ? <CheckCircle2 size={26} aria-hidden="true" /> : checking ? <Loader2 size={26} className="spin" aria-hidden="true" /> : order?.checkoutBlock !== "production-funding" && order?.status === "awaiting-payment" ? <Clock size={26} aria-hidden="true" /> : <CircleAlert size={26} aria-hidden="true" />}
        <div><h2>{paid ? order?.sandbox ? "Test payment confirmed" : "Payment received" : checking ? "Checking your payment" : order?.checkoutBlock === "production-funding" ? "Payment page not created" : order?.status === "awaiting-payment" ? "Waiting for payment confirmation" : "Payment needs review"}</h2>
          {order && <p>{order.filmTitle} · {(order.amountCents / 100).toLocaleString(undefined, { style: "currency", currency: "USD" })}{paid ? order.sandbox ? " test payment" : " paid to BROCOTech" : order.checkoutBlock === "production-funding" ? " quoted total" : " invoice total"}</p>}
        </div>
      </div>
      {paid ? <p className="payment-confirmation-summary">{paymentProductionSummary(order, film, productionAvailable)}</p>
        : order?.status === "awaiting-payment" ? <p>Complete your secure payment in the QuickBooks tab. Keep this Lineage Theatre tab open. We check in the background and return the payment tab here after confirmation, where your film status appears. If your browser prevents the automatic return, come back to this tab.</p>
          : order ? <p>{paymentStatusMessage(order)}</p> : <p>We verify your saved order before confirming a purchase. Opening this page does not charge you.</p>}
      {order && order.id === orderId && <FilmProductionProgress filmKey={order.preparedId} paid={paid} studioFunded={production?.deliveryFlow === "render-before-payment-v1"}
        ready={ready || (!paid && production?.purchaseReady === true)} available={productionAvailable} status={production?.status}
        completedShots={production?.completedShots} shotCount={production?.shotCount} progress={production?.progress}
        needsAttention={production?.needsAttention} workerReady={production?.workerReady} message={production?.message} />}
      {order?.invoiceNumber && <p className="field-note">Invoice {order.invoiceNumber} · Confirmation is checked with QuickBooks.</p>}
      {error && <p className="feedback error" role="alert">{error}</p>}
      <div className="action-group">
        {order?.status === "awaiting-payment" && order.invoiceUrl && !order.requiresReview && <button className="button primary" disabled={opening} onClick={openPayment}><ExternalLink size={16} />Open secure payment page</button>}
        <button className="button secondary" disabled={checking} onClick={() => setReload(value => value + 1)}><RefreshCw size={16} />Check payment status</button>
        {order && <a className={`button ${ready ? "primary" : "secondary"}`} href={libraryFilmLink(order.preparedId)}>{ready ? "Watch your film" : "View saved film"}</a>}
        <a className="text-button payment-confirmation-help" href={`mailto:admin@brocotech.ai?subject=${encodeURIComponent(`Lineage Theatre payment ${orderId}`)}`}>Get help</a>
      </div>
      {ready && film?.mediaUrl && <video controls preload="metadata" src={film.mediaUrl} aria-label="Your finished paid film" />}
      {paid && <p className="field-note">Your payment and saved film stay in your account. Watch and download become available here and in your film library when the finished video is verified.</p>}
    </>}
    {!orderId && <a className="button secondary" href="#library">Open film library</a>}
  </section>;
}
