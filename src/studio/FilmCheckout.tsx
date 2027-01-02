import { useEffect, useMemo, useRef, useState } from "react";
import { CreditCard, Download, ExternalLink, Loader2, Play, RefreshCw, ShieldCheck } from "lucide-react";
import { api, ApiError, normalizePaymentReference, productionInputHash, productionPreparationInput, type Film, type FilmPaymentReference, type PreparedProduction } from "./model";
import {prepareFilmPrice,productionPlanConsent,type FilmPrice} from "./film-pricing";
import { canStartFilmProduction, normalizeCheckoutConfiguration, normalizeFilmOrder, normalizeFilmQuote, normalizeFilmReceipt, paymentStatusMessage, quoteMatchesConfiguration, type CheckoutConfiguration, type FilmOrder, type FilmQuote } from "./checkout-contract";
import { checkFilmPayment, commitFilmPayment, restartableFilmPayment, retryFilmPayment } from "./checkout-payment";
import { createFilmReceiptData, createFilmReceiptHtml } from "./payment-receipt";
import { captchaToken } from "../lib/captcha";
import { reservePaymentWindow, rememberPaymentWindow, paymentReturnLink } from "./payment-window";
import CaptchaNotice from "../CaptchaNotice";
import { loadPaidFilmPlan, paidFilmStartRequest, paidOrderMatches, paidPlanMatches, type PaidFilmPlan } from "./paid-film-plan";
import { startPaymentStatusSync } from "./payment-status-sync";
import { filmFulfillmentProgress, filmReadyToWatch, type ProductionStatus } from "./film-fulfillment";
import { libraryFilmLink, normalizeLibraryEntry, type LibraryEntry } from "./film-library";
import FilmProductionProgress from "./FilmProductionProgress";
import { confirmedFilmPayment, paidFilmPlaybackLink } from "./payment-confirmation";
import { normalizePreRenderStatus, preRenderCanPurchase, preRenderCanResume, preRenderQuoteMatches, preRenderRequest, type PreRenderStatus } from "./film-prerender";
import "./checkout.css";

const money = (cents: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
export function FinishedFilmPaymentAction({ status, prepared, currentPlan, quoteOpen, busy, onReview }: {
  status: PreRenderStatus; prepared: Pick<PreparedProduction, "id" | "manifestHash">; currentPlan: boolean; quoteOpen: boolean; busy: boolean; onReview: () => void;
}) {
  if (!preRenderCanPurchase(status, prepared)) return null;
  const total = money(status.price.amountCents);
  if (!currentPlan) return <a className="button primary" href={libraryFilmLink(status.id)}>Pay {total} to unlock the saved film</a>;
  return quoteOpen ? null : <button type="button" className="button primary" disabled={busy} onClick={onReview}>Pay {total} to unlock film</button>;
}
const problem = (error: unknown) => error instanceof Error ? error.message : "This request could not be completed. Please try again.";
export function startEditorStatusChecks({ expected, onStatus, request = api, visible = () => document.visibilityState === "visible",
  schedule = setTimeout, cancel = clearTimeout }: {
  expected: Pick<PreparedProduction, "id" | "manifestHash">; onStatus: (value: PreRenderStatus | null) => void;
  request?: (path: string) => Promise<unknown>; visible?: () => boolean;
  schedule?: typeof setTimeout; cancel?: typeof clearTimeout;
}) {
  let active = true, reading = false, timer: ReturnType<typeof setTimeout> | undefined;
  const refresh = async () => {
    if (!active || reading || !visible()) return;
    if (timer !== undefined) cancel(timer);
    reading = true;
    let delay: number | null = 10_000;
    try {
      const saved = normalizePreRenderStatus(await request(`/api/studio?action=productionStatus&id=${encodeURIComponent(expected.id)}`), expected);
      if (!active) return;
      onStatus(saved);
      if (!saved) delay = null;
      else if (!saved.artifactReady && (saved.needsAttention || ["queued", "submitting", "processing", "uncertain", "failed"].includes(saved.status))) delay = 3_000;
    } catch (error) {
      // A missing response can occur before the first local snapshot exists.
      // Retry that same saved film; a terminal access error waits for re-entry.
      if (error instanceof ApiError && [401, 403, 404].includes(error.status ?? 0)) {
        delay = null;
        if (active) onStatus(null);
      }
    } finally {
      reading = false;
      if (active && delay !== null) timer = schedule(() => void refresh(), delay);
    }
  };
  void refresh();
  return { refresh, stop() { active = false; if (timer !== undefined) cancel(timer); } };
}

export default function FilmCheckout({ film, productionAvailable, generationAttemptAllowed = false, persistPaymentReference, clearExpiredPaymentReference, onNewFilmCheckout, onPrepared, onBusyChange }: {
  film: Film; productionAvailable: boolean; generationAttemptAllowed?: boolean;
  persistPaymentReference: (reference: FilmPaymentReference) => void;
  clearExpiredPaymentReference: (reference: FilmPaymentReference, order: FilmOrder) => void;
  onNewFilmCheckout: () => void;
  onPrepared: (prepared: PreparedProduction) => void;
  onBusyChange: (message: string) => void;
}) {
  const prepared = film.productionPreparation;
  const payment = normalizePaymentReference(film.paymentReference);
  const [configuration, setConfiguration] = useState<CheckoutConfiguration | null>(null);
  const [quote, setQuote] = useState<FilmQuote | null>(null);
  const [checkoutProductionReady, setCheckoutProductionReady] = useState(false);
  const [price, setPrice] = useState<FilmPrice | null>(null);
  const [preparationConsent, setPreparationConsent] = useState(false);
  const [planRefreshRequired, setPlanRefreshRequired] = useState(false);
  const [savedOrder, setOrder] = useState<FilmOrder | null>(null);
  const [productionStatus, setProduction] = useState<ProductionStatus | null>(null);
  const [preRenderStatus, setPreRender] = useState<PreRenderStatus | null>(null);
  const [renderConsent, setRenderConsent] = useState(false);
  const [delivery, setDelivery] = useState<LibraryEntry | null>(null);
  const [paidPlan, setPaidPlan] = useState<PaidFilmPlan | null>(null);
  const [inputHash, setInputHash] = useState("");
  const [consent, setConsent] = useState(false);
  const [retryProductionConsent, setRetryProductionConsent] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [now, setNow] = useState(Date.now());
  const lock = useRef(false);
  const quoteRequest = useRef<{ hash: string; key: string } | null>(null);
  const preparationRequest = useRef<{input:string;key:string;priceKey:string;renewFrom?:string}|null>(null);
  const checkoutKey = useRef(crypto.randomUUID());
  const attemptedPayment = useRef<FilmPaymentReference | null>(null);
  const mounted = useRef(false);
  const openedFilm = useRef("");
  const input = useMemo(() => JSON.stringify(productionPreparationInput(film)), [film]);
  const currentPlan = Boolean(prepared && inputHash && prepared.inputHash === inputHash);
  const priceCurrent = Boolean(price && prepared && currentPlan && price.preparedId===prepared.id && price.manifestHash===prepared.manifestHash && Date.parse(price.expiresAt)>now);
  const quoteCurrent = Boolean(quote && prepared && quote.preparedId === prepared.id && quote.manifestHash === prepared.manifestHash && currentPlan && quoteMatchesConfiguration(quote, configuration) && Date.parse(quote.expiresAt) > now);
  const paymentReference = payment || attemptedPayment.current;
  const preRender = prepared && preRenderStatus?.id === prepared.id && preRenderStatus.manifestHash === prepared.manifestHash ? preRenderStatus : null;
  const savedPurchaseReady = Boolean(prepared && preRenderCanPurchase(preRender, prepared));
  const purchaseReady = currentPlan && savedPurchaseReady;
  const canResumePreRender = Boolean(prepared && currentPlan && preRenderCanResume(preRender, prepared));
  const order = paidOrderMatches(paymentReference, savedOrder, film.id) ? savedOrder : null;
  const production = productionStatus?.id === paymentReference?.preparedId && productionStatus?.manifestHash === paymentReference?.manifestHash ? productionStatus : null;
  const paymentPreRender = preRender && preRender.id === paymentReference?.preparedId && preRender.manifestHash === paymentReference.manifestHash ? preRender : null;
  const paymentProduction = production ?? paymentPreRender;
  const retired = production?.status === "retired";
  const hostedOrder = order?.checkoutMethod === "quickbooks-hosted-invoice";
  const paidPlanReviewed = paidPlanMatches(paidPlan, paymentReference, order, film.id);
  const canStartProduction = canStartFilmProduction(order, productionAvailable, paidPlanReviewed);
  const readyToWatch = filmReadyToWatch(delivery, paymentReference, film.id);
  const progress = filmFulfillmentProgress(order, production, productionAvailable, readyToWatch);
  const filmStatusLink = paymentReference ? libraryFilmLink(paymentReference.preparedId) : "#library";
  const reviewContext = JSON.stringify([film.id, paymentReference?.orderId, paymentReference?.quoteId, paymentReference?.preparedId, paymentReference?.manifestHash, paymentReference?.sandbox]);
  const latestReviewContext = useRef(reviewContext);
  latestReviewContext.current = reviewContext;

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { setConsent(false); }, [productionAvailable]);
  useEffect(() => { setRetryProductionConsent(false); }, [paymentReference?.orderId, order?.retryAllowed]);
  useEffect(() => { setPlanRefreshRequired(false); }, [input, prepared?.id]);
  useEffect(() => { setRenderConsent(false); }, [input, price?.amountCents, preRender?.id, preRender?.status]);
  useEffect(() => {
    if (!prepared || paymentReference) return;
    const checks = startEditorStatusChecks({ expected: { id: prepared.id, manifestHash: prepared.manifestHash }, onStatus: saved => {
      setPreRender(saved);
      if (!saved && preRenderStatus?.id === prepared.id) {
        setQuote(null); setConsent(false); setCheckoutProductionReady(false);
      }
    } });
    const returned = () => { void checks.refresh(); };
    window.addEventListener("focus", returned); document.addEventListener("visibilitychange", returned);
    return () => { checks.stop(); window.removeEventListener("focus", returned); document.removeEventListener("visibilitychange", returned); };
  }, [prepared?.id, prepared?.manifestHash, paymentReference?.orderId, preRenderStatus?.id]);

  useEffect(() => {
    let active = true; setInputHash(""); setConsent(false); setPreparationConsent(false);
    void productionInputHash(input).then(value => { if (active) setInputHash(value); }).catch(() => { if (active) setError("Your saved plan could not be verified. Reload before requesting a price."); });
    return () => { active = false; };
  }, [input]);
  useEffect(() => {
    let active = true;
    void api("/api/studio?action=checkoutConfiguration")
      .then(value => { if (active) setConfiguration(normalizeCheckoutConfiguration(value)); })
      .catch(() => { if (active) setConfiguration({ available: false }); });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!quote && !price) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [quote, price]);
  useEffect(() => {
    if (!payment?.orderId) return;
    // The active checkout owns its result. A parallel mount read could run
    // before its order record exists and falsely report a missing payment.
    if (lock.current && attemptedPayment.current?.orderId === payment.orderId) return;
    setOrder(null);
    let active = true;
    void api(`/api/studio?action=order&id=${encodeURIComponent(payment.orderId)}`).then(value => {
      const saved = normalizeFilmOrder(value);
      if (!paidOrderMatches(payment, saved, film.id)) throw new Error();
      if (active) setOrder(saved);
    }).catch(() => { if (active) setError("A payment request is saved, but its result could not be confirmed. Do not pay again. Check this order's status or contact the administrator."); });
    return () => { active = false; };
  }, [payment?.orderId, payment?.quoteId, payment?.preparedId, payment?.sandbox, film.id]);
  useEffect(() => {
    if (!paymentReference || order?.status !== "awaiting-payment") return;
    const reference = paymentReference, expectedContext = reviewContext;
    const sync = startPaymentStatusSync({
      check: () => checkFilmPayment(api, reference, order),
      isActive: () => document.visibilityState === "visible" && !lock.current,
      onOrder: result => {
        if (!mounted.current || latestReviewContext.current !== expectedContext) return;
        setOrder(result);
        if (result.status === "captured") setMessage("Payment received. Your film's production status is shown below.");
      },
    });
    const refresh = () => { if (document.visibilityState === "visible") sync.refresh(); };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => { sync.stop(); window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, [reviewContext, order?.status, order?.amountCents]);
  useEffect(() => {
    if (!paymentReference || !order?.receiptAvailable || readyToWatch || retired) return;
    const reference = paymentReference;
    let active = true, reading = false, timer: ReturnType<typeof setTimeout> | undefined;
    let intervalMs = 15_000;
    async function refresh() {
      if (!active || reading) return;
      if (timer) clearTimeout(timer);
      if (document.visibilityState !== "visible") { timer = setTimeout(() => void refresh(), 30_000); return; }
      reading = true;
      try {
        const value = await api<ProductionStatus>(`/api/studio?action=productionStatus&id=${encodeURIComponent(reference.preparedId)}&orderId=${encodeURIComponent(reference.orderId)}`);
        if (!active) return;
        if (value.id !== reference.preparedId || value.manifestHash !== reference.manifestHash
          || !["prepared", "queued", "submitting", "processing", "uncertain", "failed", "completed", "retired"].includes(value.status)) return;
        intervalMs = value.needsAttention || ["uncertain", "failed"].includes(value.status) ? 3_000 : 15_000;
        setProduction(value);
      } catch { /* Preserve the last confirmed status; its estimate will expire. */ }
      finally { reading = false; if (active && !readyToWatch) timer = setTimeout(() => void refresh(), intervalMs); }
    }
    void refresh();
    const returned = () => void refresh();
    window.addEventListener("focus", returned); document.addEventListener("visibilitychange", returned);
    return () => { active = false; if (timer) clearTimeout(timer); window.removeEventListener("focus", returned); document.removeEventListener("visibilitychange", returned); };
  }, [paymentReference?.orderId, paymentReference?.preparedId, paymentReference?.manifestHash, order?.receiptAvailable, readyToWatch, retired]);
  useEffect(() => {
    setDelivery(null);
    if (!paymentReference || order?.status !== "captured" || production?.status !== "completed") return;
    const reference = paymentReference;
    let active = true;
    void api<{ entry: unknown }>(`/api/library?action=detail&kind=plan&id=${encodeURIComponent(reference.preparedId)}`).then(value => {
      const entry = normalizeLibraryEntry(value.entry);
      if (active && filmReadyToWatch(entry, reference, film.id)) setDelivery(entry);
    }).catch(() => { /* The status link offers a fresh authorized delivery check. */ });
    return () => { active = false; };
  }, [reviewContext, order?.status, production]);
  useEffect(() => {
    const destination = readyToWatch ? paidFilmPlaybackLink(order, delivery) : null;
    if (!destination || openedFilm.current === destination) return;
    openedFilm.current = destination;
    window.location.hash = destination;
  }, [readyToWatch, order, delivery]);

  async function work(label: string, operation: () => Promise<void>, expectedContext?: string) {
    if (lock.current) return;
    lock.current = true; setBusy(label); onBusyChange(label); setError(""); setMessage("");
    try { await operation(); } catch (cause) {
      if (expectedContext === undefined || mounted.current && latestReviewContext.current === expectedContext) setError(problem(cause));
    }
    finally { lock.current = false; setBusy(""); onBusyChange(""); }
  }
  async function requestQuote(restartExpired = false) {
    if (restartExpired ? !paymentReference || order?.checkoutBlock !== "production-funding" || order.retryAllowed
      : !prepared || !currentPlan || paymentReference) return;
    if (!restartExpired && !purchaseReady) return;
    await work("Checking your film price…", async () => {
      if (restartExpired && paymentReference && order) {
        const closed = await restartableFilmPayment(api, paymentReference, order);
        clearExpiredPaymentReference(paymentReference, closed);
        attemptedPayment.current = null; quoteRequest.current = null; checkoutKey.current = crypto.randomUUID();
        setOrder(null); setProduction(null); setDelivery(null); setPaidPlan(null); setPrice(null); setRetryProductionConsent(false);
      }
      setQuote(null); setConsent(false); setCheckoutProductionReady(false);
      if (!prepared || !currentPlan || planRefreshRequired) {
        setMessage("The expired unused payment request is closed. Prepare a price for your current saved film before continuing.");
        return;
      }
      let finishedFilm = preRender;
      if (!restartExpired) {
        const fresh = normalizePreRenderStatus(await api(`/api/studio?action=productionStatus&id=${encodeURIComponent(prepared.id)}`), prepared);
        setPreRender(fresh);
        if (!preRenderCanPurchase(fresh, prepared)) throw new Error("Your film must finish its delivery checks before payment is available.");
        finishedFilm = fresh;
      }
      const latestConfiguration = normalizeCheckoutConfiguration(await api("/api/studio", { action: "prepareCheckout" }));
      setConfiguration(latestConfiguration);
      if (!latestConfiguration.available) {
        setQuote(null);
        throw new Error("Payment is not available yet. Your plan and price remain saved. You can check availability again later.");
      }
      if (quote && Date.parse(quote.expiresAt) <= Date.now()) quoteRequest.current = null;
      if (quoteRequest.current?.hash !== prepared.manifestHash) quoteRequest.current = { hash: prepared.manifestHash, key: crypto.randomUUID() };
      let value: unknown;
      try {
        value = await api("/api/studio", { action: "quote", project: JSON.parse(input), preparedId: prepared.id, idempotencyKey: quoteRequest.current.key });
      } catch (cause) {
        // A lost quote response can be retried with its original key, but a
        // definitively expired quote needs a new price-request identity.
        if (cause instanceof ApiError && cause.code === "QUOTE_EXPIRED") quoteRequest.current = null;
        throw cause;
      }
      const result = normalizeFilmQuote(value);
      if (!result || result.preparedId !== prepared.id || result.manifestHash !== prepared.manifestHash || result.filmId !== film.id
        || finishedFilm && latestConfiguration.readyFilmDeliveryTerms !== undefined && result.deliveryFlow !== 'render-before-payment-v1'
        || !restartExpired && (!finishedFilm || !preRenderQuoteMatches(result, { ...prepared, filmId: film.id, price: finishedFilm.price }))
        || !quoteMatchesConfiguration(result, latestConfiguration) || Date.parse(result.expiresAt) <= Date.now()) {
        quoteRequest.current = null;
        throw new Error("Your film price could not be verified against the saved plan. No payment has been requested.");
      }
      setQuote(result); setCheckoutProductionReady(true); setConsent(false); setNow(Date.now()); checkoutKey.current = crypto.randomUUID();
      if(price&&result.amountCents!==price.amountCents)setMessage("The pricing settings changed. Review the updated total below before approving payment.");
    });
  }
  async function requestPrice() {
    if(paymentReference||preRender||((!currentPlan||planRefreshRequired)&&!preparationConsent))return;
    await work("Preparing your pricing…",async()=>{
      setQuote(null);setPrice(null);setConsent(false);
      quoteRequest.current = null;
      if(preparationRequest.current?.input!==input||(planRefreshRequired&&preparationRequest.current?.renewFrom!==prepared?.id))
        preparationRequest.current={input,key:currentPlan&&prepared&&!planRefreshRequired?prepared.requestId:crypto.randomUUID(),
          priceKey:crypto.randomUUID(),...(planRefreshRequired&&prepared?{renewFrom:prepared.id}:{})};
      if(price&&Date.parse(price.expiresAt)<=Date.now())preparationRequest.current.priceKey=crypto.randomUUID();
      let result;
      try {
        result=await prepareFilmPrice({request:api,input,filmId:film.id,existing:prepared,
          preparationKey:preparationRequest.current.key,priceKey:preparationRequest.current.priceKey,
          preparationConsent,persist:onPrepared,renewSavedPlan:planRefreshRequired,paymentReference:paymentReference||undefined});
      } catch(cause) {
        if(cause instanceof ApiError&&cause.code==="PRODUCTION_PLAN_CHANGED"&&!planRefreshRequired&&currentPlan&&prepared?.status==="prepared") {
          setPlanRefreshRequired(true);setPreparationConsent(false);
          setMessage("Production settings have changed since this plan was saved. Confirm below to save a current plan and check its price. The earlier version remains in your library.");
          return;
        }
        throw cause;
      }
      setPlanRefreshRequired(false);
      setPrice(result.price);setNow(Date.now());
      setMessage("Your production plan is saved and your film price is ready.");
    });
  }
  async function startPreRender() {
    if (!prepared || !currentPlan || !renderConsent || paymentReference) return;
    const amountCents = canResumePreRender ? preRender?.price.amountCents : !preRender && priceCurrent ? price?.amountCents : undefined;
    if (!amountCents) return;
    await work("Starting your film before payment…", async () => {
      const value = await api("/api/studio", preRenderRequest(prepared.id, amountCents, renderConsent));
      const status = normalizePreRenderStatus(value, prepared);
      if (!status) throw new Error("The production request could not be verified. Check this saved film’s status before starting another film.");
      setPreRender(status); setMessage("Your film is being prepared. Lineage Theatre funds production; payment is offered after the finished video passes its checks.");
    });
  }
  async function downloadPlan() {
    if(!prepared)return;
    await work("Opening your production plan…",async()=>{
      const value=await api(`/api/studio?action=manifest&id=${encodeURIComponent(prepared.id)}`);
      const url=URL.createObjectURL(new Blob([JSON.stringify(value,null,2)],{type:"application/json"}));
      const link=document.createElement("a");link.href=url;link.download="film-production-plan.json";document.body.append(link);link.click();link.remove();
      setTimeout(()=>URL.revokeObjectURL(url),30_000);
    });
  }
  async function readOrder(reference: FilmPaymentReference) {
    const result = await checkFilmPayment(api, reference, order || undefined);
    setOrder(result);
    return result;
  }
  async function reviewPaidPlan() {
    if (!paymentReference || !order) return;
    const expectedContext = reviewContext;
    await work("Opening your paid version…", async () => {
      setPaidPlan(null);
      const saved = await loadPaidFilmPlan({ request: api, reference: paymentReference, order, filmId: film.id });
      // A late response for another film/order cannot select its content here.
      if (!mounted.current || latestReviewContext.current !== expectedContext) return;
      setPaidPlan(saved);
    }, expectedContext);
  }
  function downloadPaidPlan() {
    if (!paidPlanReviewed || !paidPlan || busy) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(paidPlan.download, null, 2)], { type: "application/json" }));
    const link = document.createElement("a"); link.href = url; link.download = "paid-film-production-plan.json";
    document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
  function presentPaymentPage(result: FilmOrder, paymentWindow: ReturnType<typeof reservePaymentWindow>) {
    setOrder(result);
    if (result.status === "awaiting-payment" && result.invoiceUrl && !result.requiresReview) {
      if (paymentWindow.open(result.invoiceUrl)) rememberPaymentWindow(result.id, paymentWindow);
      window.location.hash = paymentReturnLink(result.id);
    } else if (confirmedFilmPayment(result)) {
      // A recovered checkout may already be paid. Use the same production
      // handoff as the normal QuickBooks return, without another invoice.
      window.location.hash = paymentReturnLink(result.id);
    } else setMessage(paymentStatusMessage(result));
  }
  async function submitPayment() {
    if (!quote || !quoteCurrent || !consent || paymentReference || !configuration?.available) return;
    if (!quote.sandbox && !checkoutProductionReady) {
      setError("Check production availability before continuing. No invoice has been requested."); return;
    }
    await work("Preparing your secure payment page…", async () => {
      // Reserve the tab during the click so browser popup protection does not
      // block navigation after the asynchronous security and invoice requests.
      const paymentWindow = reservePaymentWindow();
      try {
      if (Date.parse(quote.expiresAt) <= Date.now()) throw new Error("Your price expired before payment. Request a new price.");
      const proof = await api<{ checkoutProof: string }>("/api/studio", {
        action: "checkoutCheck", quoteId: quote.id, captchaToken: await captchaToken("checkout"),
      });
      if (!/^[a-f0-9]{64}$/.test(proof.checkoutProof || "")) throw new Error("The security check could not be confirmed. No invoice has been requested.");
      if (!quote.sandbox) {
        try {
          if (!quoteRequest.current || quoteRequest.current.hash !== quote.manifestHash) throw new Error();
          // Reusing the exact quote key checks the current worker and provider
          // budget without creating an invoice or changing the accepted total.
          const fresh = normalizeFilmQuote(await api("/api/studio", { action: "quote", project: JSON.parse(input),
            preparedId: quote.preparedId, idempotencyKey: quoteRequest.current.key }));
          if (!fresh || (["id", "orderId", "preparedId", "manifestHash", "filmId", "amountCents", "currency", "sandbox", "method", "deliveryFlow", "deliveryTerms", "refundTerms", "expiresAt"] as const)
            .some(key => fresh[key] !== quote[key]) || Date.parse(fresh.expiresAt) <= Date.now()) throw new Error();
        } catch {
          setCheckoutProductionReady(false); setConsent(false);
          throw new Error("Production availability or your saved price could not be confirmed. No invoice has been requested. Select Check production availability, review the terms, and try again.");
        }
      }
      const reference = { preparedId: quote.preparedId, manifestHash: quote.manifestHash, quoteId: quote.id, orderId: quote.orderId, checkoutKey: checkoutKey.current, submittedAt: new Date().toISOString(), sandbox: quote.sandbox };
      // Save recovery before requesting one invoice. An uncertain response
      // can only recover this order, never create a replacement invoice.
      const result = await commitFilmPayment({ request: api, quote, reference, checkoutProof: proof.checkoutProof,
        productionConsent: quote.method === "quickbooks-hosted-invoice" && !quote.sandbox, persist: saved => {
        persistPaymentReference(saved);
        attemptedPayment.current = saved;
      } });
      presentPaymentPage(result, paymentWindow);
      } finally { paymentWindow.close(); }
    });
  }
  async function downloadReceipt(format: "html" | "json" = "html") {
    if (!paymentReference || !order?.receiptAvailable) return;
    await work("Opening your receipt…", async () => {
      const value = normalizeFilmReceipt(await api(`/api/studio?action=receipt&id=${encodeURIComponent(paymentReference.orderId)}`));
      if (!value || value.receiptId !== order.id || value.amountCents !== order.amountCents || value.sandbox !== paymentReference.sandbox
        || value.confirmationSource !== order.confirmationSource) throw new Error("The receipt could not be verified. Check the order status and try again.");
      const receipt = createFilmReceiptData(value);
      const blob = new Blob([format === "html" ? createFilmReceiptHtml(value) : JSON.stringify(receipt, null, 2)],
        { type: format === "html" ? "text/html;charset=utf-8" : "application/json" });
      const url = URL.createObjectURL(blob), link = document.createElement("a");
      link.href = url; link.download = `Lineage-Theatre-receipt-${order.id.slice(0, 12)}.${format}`; document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      setMessage(format === "html" ? "Your receipt download has started. Open it in your browser to print or save as PDF." : "Your receipt data download has started.");
    });
  }
  async function retryPaymentPage() {
    if (!paymentReference || !order || order.retryAllowed !== true) return;
    if (!order.sandbox && !retryProductionConsent) {
      setError("Confirm automatic production of this saved film before retrying its payment page."); return;
    }
    const savedReference = paymentReference, savedOrder = order;
    await work("Retrying your saved payment page…", async () => {
      const paymentWindow = reservePaymentWindow();
      try {
      const proof = await api<{ checkoutProof: string }>("/api/studio", {
        action: "checkoutCheck", quoteId: savedReference.quoteId, captchaToken: await captchaToken("checkout"),
      });
      if (!/^[a-f0-9]{64}$/.test(proof.checkoutProof || "")) throw new Error("The security check could not be confirmed. No invoice retry was requested.");
      // Hide the retry immediately. Only the next verified server record may
      // authorize another attempt if this response is lost or unreadable.
      setOrder({ ...savedOrder, retryAllowed: false });
      presentPaymentPage(await retryFilmPayment({ request: api, order: savedOrder, reference: savedReference,
        checkoutProof: proof.checkoutProof, productionConsent: !savedOrder.sandbox && retryProductionConsent }), paymentWindow);
      } finally { paymentWindow.close(); }
    });
  }
  async function productionRequest(start: boolean) {
    if (!paymentReference || retired || (start && !canStartProduction)) return;
    const expectedContext = reviewContext;
    await work(start ? "Starting your film…" : "Checking film production…", async () => {
      const result = await api<ProductionStatus>(start ? "/api/studio" : `/api/studio?action=productionStatus&id=${encodeURIComponent(paymentReference.preparedId)}&orderId=${encodeURIComponent(paymentReference.orderId)}`,
        start ? paidFilmStartRequest({ plan: paidPlan, reference: paymentReference, order, filmId: film.id, productionAvailable }) : undefined);
      if (result.id !== paymentReference.preparedId || result.manifestHash !== paymentReference.manifestHash
        || !["prepared", "queued", "submitting", "processing", "uncertain", "failed", "completed", "retired"].includes(result.status)) {
        throw new Error("Film production status could not be verified. Check status before starting another request.");
      }
      if (mounted.current && latestReviewContext.current === expectedContext) setProduction(result);
    }, expectedContext);
  }

  const quotePanel = quote && !paymentReference && <div className="film-price-review">
      <div className="film-price-summary">
        <p className="film-price-total">{money(quote.amountCents)} <span>USD total</span></p>
        <p>{quote.filmTitle} · {prepared?.durationSeconds} seconds target</p>
        <p>{quote.sandbox ? "Test payment — no real money will be charged." : "This is a real payment to BROCO Technologies LLC."}</p>
      </div>
      <p className="field-note">Price valid until {new Date(quote.expiresAt).toLocaleString()}. The confirmed payment amount stays fixed for this saved film.</p>
      <p className="field-note">{!quote.sandbox
        ? preRender ? "Your finished film has already passed its checks. Once QuickBooks confirms payment, the same film unlocks for watching and downloading. Confirmation may take a moment."
          : "Production starts automatically when QuickBooks confirms payment. Follow its progress here or in your film library. The finished film opens after verification."
        : "A test payment does not start production of this film."}</p>
      {!quote.sandbox && !checkoutProductionReady && <div className="feedback warning" role="status">
        <p>Production availability must be confirmed before a payment page can be created. Your saved film and price remain available.</p>
        <button className="button secondary small" disabled={Boolean(busy)} onClick={() => void requestQuote()}><RefreshCw size={15} />Check production availability</button>
      </div>}
      <div className="film-terms">
        <div><h4>Delivery</h4><p style={{ whiteSpace: "pre-wrap" }}>{quote.deliveryTerms}</p></div>
        <div><h4>Refund policy</h4><p style={{ whiteSpace: "pre-wrap" }}>{quote.refundTerms}</p></div>
      </div>
      {!quoteCurrent && <p className="feedback warning">This price has expired or the plan has changed. Request a new price before paying.</p>}
      <label className="check-label film-consent"><input type="checkbox" checked={consent} disabled={Boolean(busy) || !quoteCurrent || !quote.sandbox && !checkoutProductionReady} onChange={event => setConsent(event.target.checked)} />
        <span>{quote.sandbox ? `I accept the delivery and refund terms and want to create a ${money(quote.amountCents)} test invoice for this saved film. No real money will move.` : preRender ? `I accept the delivery and refund terms and want to pay ${money(quote.amountCents)} on QuickBooks to unlock this finished film.` : `I accept the delivery and refund terms and want to create a ${money(quote.amountCents)} invoice for this saved film. I will complete payment on QuickBooks. Start this saved version automatically when my payment is confirmed.`}</span>
      </label>
      {configuration?.available && quoteCurrent && <>
        <p className="field-note">{preRender && !quote.sandbox
          ? "QuickBooks opens in another tab. Keep this tab open. Your film opens here automatically when QuickBooks confirms payment."
          : "Your secure payment page opens in another tab. Return here to see the status of your payment."}</p>
        <CaptchaNotice />
        <button className="button primary" disabled={Boolean(busy) || !consent || !quote.sandbox && !checkoutProductionReady} onClick={() => void submitPayment()}>
          <CreditCard size={16} />{quote.sandbox ? "Prepare test payment page" : purchaseReady ? `Continue to QuickBooks to pay ${money(quote.amountCents)}` : "Prepare secure payment page"}
        </button>
      </>}
    </div>;
  return <section className="readiness-panel film-checkout" aria-label="Film payment and production">
    <h3>{paymentReference ? order?.status === "captured" ? "Your paid film" : "Your saved payment" : "Create your film, then pay to unlock it"}</h3>
    {!paymentReference && !preRender && <>
      <p>Save your plan and review the price first. Lineage Theatre renders and checks the video before you pay. Payment then unlocks that finished film for watching and downloading.</p>
      {(!currentPlan||planRefreshRequired)&&<label className="check-label film-consent">
        <input type="checkbox" checked={preparationConsent} disabled={Boolean(busy)} onChange={event=>setPreparationConsent(event.target.checked)}/>
        <span>{productionPlanConsent}</span>
      </label>}
      <button className="button primary film-checkout-lead" disabled={Boolean(busy) || !film.scenes.length || ((!currentPlan||planRefreshRequired)&&!preparationConsent)} onClick={() => void requestPrice()}>{busy?<Loader2 className="spin" size={15}/>:<RefreshCw size={15} />}{busy|| (planRefreshRequired ? "Refresh production plan" : price ? "Refresh my pricing" : "Prepare my pricing")}</button>
    </>}
    {prepared&&!paymentReference&&<p className="field-note film-plan-note">{!inputHash?"Checking your draft against its saved plan…":currentPlan?`Plan saved: ${prepared.sceneCount} scenes, ${prepared.durationSeconds} seconds target.`:"Your film has changed since this plan was saved. The download contains the saved version."} <button className="text-button" disabled={Boolean(busy)} onClick={()=>void downloadPlan()}><Download size={15}/>Download prepared plan</button></p>}
    {price&&!paymentReference&&!quote&&!preRender&&<div className="film-price-review" role="status">
      <div className="film-price-summary">
        <p className="eyebrow">Your film price</p>
        <p className="film-price-total">{money(price.amountCents)} <span>USD total</span></p>
        <p>{price.filmTitle} · {prepared?.durationSeconds} seconds target</p>
      </div>
      <p className="field-note">{price.note}</p>
      <FilmProductionProgress filmKey={price.preparedId} paid={false} studioFunded ready={false} status="prepared" available={productionAvailable} />
      {!priceCurrent&&<p className="feedback warning">Refresh your pricing to include the latest plan and rates.</p>}
      {price.kind==="confirmed"&&priceCurrent&&<>
        <label className="check-label film-consent"><input type="checkbox" checked={renderConsent} disabled={Boolean(busy)} onChange={event=>setRenderConsent(event.target.checked)}/><span>Create and check this saved film before checkout. Lineage Theatre covers rendering. If I purchase it, my total is {money(price.amountCents)}. I have not paid and the finished video stays locked until payment is confirmed.</span></label>
        <p>The studio may substitute a shot at no extra charge.</p>
        <button className="button primary" disabled={Boolean(busy)||!renderConsent||!productionAvailable} onClick={()=>void startPreRender()}><Play size={15}/>Render my film before payment</button>
      </>}
    </div>}
    {prepared&&preRender&&!paymentReference&&<div className="film-price-review" aria-label="Film creation before payment">
      <h4>{savedPurchaseReady ? currentPlan && film.title ? `${film.title} is ready to purchase` : "Your saved film is ready to purchase" : "Creating your film before payment"}</h4>
      <p>{money(preRender.price.amountCents)} USD total to unlock this saved version. No payment has been requested.</p>
      <FinishedFilmPaymentAction status={preRender} prepared={prepared} currentPlan={currentPlan} quoteOpen={Boolean(quote)}
        busy={Boolean(busy)} onReview={() => void requestQuote()} />
      {purchaseReady && quotePanel}
      <FilmProductionProgress filmKey={preRender.id} paid={false} studioFunded ready={preRender.purchaseReady} available={productionAvailable}
        status={preRender.status} completedShots={preRender.completedShots} shotCount={preRender.shotCount} progress={preRender.progress}
        needsAttention={preRender.needsAttention} workerReady={preRender.workerReady} message={preRender.message}/>
      {inputHash&&!currentPlan&&<p className="feedback warning">Your draft has changed. This production belongs to its original saved version. Open that film to review and purchase it.</p>}
      {canResumePreRender&&<><p>Production has not entered the queue. You can retry this same saved film when the studio is available.</p>
        <label className="check-label"><input type="checkbox" checked={renderConsent} disabled={Boolean(busy)} onChange={event=>setRenderConsent(event.target.checked)}/><span>Retry creating this saved film before payment. My purchase price remains {money(preRender.price.amountCents)}.</span></label>
        <button className="button primary" disabled={Boolean(busy)||!renderConsent} onClick={()=>void startPreRender()}>Retry this saved film</button></>}
      {(!savedPurchaseReady || currentPlan) && <p><a href={libraryFilmLink(preRender.id)}>Open this saved film</a></p>}
    </div>}
    {!preRender && quotePanel}
    {paymentReference && <div className="film-order-status" role="status">
      {retired ? <p>This test order was retired. Production is closed and your payment history remains available.</p> : <ol className="film-fulfillment-steps" aria-label="Payment and film progress">
        <li data-complete={progress.paid}><span>1. Payment</span><h4>{progress.payment}</h4></li>
        <li data-complete={progress.ready}><span>2. Film creation</span><h4>{progress.production}</h4></li>
        <li data-complete={progress.ready}><span>3. Watch & download</span><h4>{progress.watch}</h4></li>
      </ol>}
      {!retired && <FilmProductionProgress filmKey={paymentReference.preparedId} paid={progress.paid} studioFunded={Boolean(paymentPreRender)}
        ready={progress.ready || paymentPreRender?.purchaseReady === true} available={productionAvailable} status={paymentProduction?.status}
        completedShots={paymentProduction?.completedShots} shotCount={paymentProduction?.shotCount} progress={paymentProduction?.progress}
        needsAttention={paymentProduction?.needsAttention} workerReady={paymentProduction?.workerReady} message={paymentProduction?.message} />}
      {order && <p className="film-order-amount">{money(order.amountCents)} {order.status === "captured" ? `paid · ${order.filmTitle}` : "total"}{order.refundedCents > 0 ? ` · ${money(order.refundedCents)} refunded` : ""}</p>}
      {order?.status !== "captured" && <p>{order ? paymentStatusMessage(order) : "A payment request has been recorded. Check its result before taking any further action."}</p>}
      {order?.status === "awaiting-payment" && <p className="field-note">We check your payment automatically when you return from QuickBooks. You can also check its status below.</p>}
      <div className="action-group">
        <a className={`button ${progress.ready ? "primary" : "secondary"} small`} href={filmStatusLink}>{progress.ready ? <Play size={16} /> : <ExternalLink size={16} />}{progress.ready ? "Watch film" : "View film status"}</a>
        {progress.ready && delivery?.downloadUrl && <a className="button secondary small" href={delivery.downloadUrl} download><Download size={16} />Download film</a>}
      </div>
      {!retired && <p className="field-note">Your film stays in your Film library. When the finished video is ready, you can watch and download it there.</p>}
      {order?.status === "captured" && order.requiresReview && <p className="feedback warning">{paymentStatusMessage(order)}</p>}
      {order?.status === "captured" && order.refundedCents > 0 && <p className="feedback warning">A refund is recorded for this order. Production cannot start; contact the administrator to review this payment.</p>}
      {order?.status === "captured" && !retired && <div className="film-paid-production">
        <h4>Film production</h4>
        <p>{progress.ready ? "Your finished film is ready to watch and download." : "Your paid version is saved. Follow its progress above or open it in your film library."}</p>
        {production?.needsAttention && <p className="feedback warning">Production needs administrator attention. Your order and saved plan remain recorded.</p>}
        {!productionAvailable && !progress.ready && <p className="feedback warning">{production && !production.preparationOnly
          ? "Starting or resuming film creation is currently unavailable. The production status above remains saved. Contact the administrator for help; you do not need to pay again."
          : "Film creation is not available yet. Your payment and paid version are saved. You do not need to pay again. Contact the administrator for help or a refund."}</p>}
        <p className="field-note">This order covers the saved paid version. Later draft edits are not included; your current draft stays unchanged.</p>
        <div className="action-group">
          <button className="button secondary small" disabled={Boolean(busy)} onClick={() => void reviewPaidPlan()}>{paidPlanReviewed ? "Refresh paid version" : "Review paid version"}</button>
          <button className="text-button" disabled={Boolean(busy)} onClick={() => void productionRequest(false)}><RefreshCw size={15} />Check production status</button>
          {!productionAvailable && !progress.ready && <a className="text-button" href={`mailto:admin@brocotech.ai?subject=${encodeURIComponent(`Lineage Theatre payment ${paymentReference.orderId}`)}`}>Get help with this paid film</a>}
        </div>
        {paidPlanReviewed && paidPlan && <div className="film-price-review" aria-label="Saved paid version">
          <h4>{paidPlan.title}</h4>
          <p>{paidPlan.durationSeconds} seconds target · {paidPlan.scenes.length} {paidPlan.scenes.length === 1 ? "scene" : "scenes"}</p>
          {paidPlan.scenes.map((scene, index) => <details className="disclosure" key={index}>
            <summary>Scene {index + 1}: {scene.title}</summary>
            {scene.visual && <p><strong>Visual:</strong> {scene.visual}</p>}
            {scene.narration && <p><strong>Narration:</strong> {scene.narration}</p>}
            {scene.dialogue && <p><strong>Dialogue:</strong> {scene.dialogue}</p>}
          </details>)}
          <div className="action-group">
            <button className="text-button" disabled={Boolean(busy)} onClick={downloadPaidPlan}><Download size={15} />Download paid plan</button>
            {(!production || production.preparationOnly || (production.needsAttention && production.status !== "failed")) && <button className="button primary small" disabled={Boolean(busy) || !canStartProduction} onClick={() => void productionRequest(true)}><ShieldCheck size={15} />{production?.needsAttention ? "Resume paid version" : "Start paid version"}</button>}
          </div>
        </div>}
        {progress.ready && delivery && <div className="finished-production">
          <video controls preload="metadata" aria-label="Your finished film" src={delivery.mediaUrl} />
        </div>}
      </div>}
      <details className="disclosure film-order-details" open={order?.status !== "captured"}>
        <summary>Payment details and receipt</summary>
        {order?.status === "captured" && <p>{paymentStatusMessage(order)}</p>}
        {hostedOrder && order?.invoiceNumber && <p className="field-note">Invoice {order.invoiceNumber}</p>}
        {hostedOrder && order?.status === "captured" && <p className="field-note">This confirms a payment applied to the invoice in QuickBooks. It does not verify bank settlement or later refunds.</p>}
        {order?.retryAllowed === true && <><p className="field-note">Retrying uses this saved price and the terms you accepted. It prepares the payment page; you complete payment separately on QuickBooks.</p>
          {!order.sandbox && <label className="check-label film-consent"><input type="checkbox" checked={retryProductionConsent} disabled={Boolean(busy)} onChange={event => setRetryProductionConsent(event.target.checked)} />
            <span>Prepare this saved film's payment page and start this saved version automatically when QuickBooks confirms my payment.</span>
          </label>}<CaptchaNotice /></>}
        <p className="field-note">Order reference: <span className="film-order-reference">{paymentReference.orderId}</span></p>
        <div className="action-group">
          {order?.checkoutBlock === "production-funding" && !order.retryAllowed && <button className="button secondary small" disabled={Boolean(busy)} onClick={() => void requestQuote(true)}><RefreshCw size={15} />Refresh film price</button>}
          {order?.retryAllowed === true && <button className="button secondary small" disabled={Boolean(busy) || !order.sandbox && !retryProductionConsent} onClick={() => void retryPaymentPage()}><RefreshCw size={15} />Retry preparing this payment page</button>}
          {order?.status === "awaiting-payment" && order.invoiceUrl && !order.requiresReview && <button className="button primary small" onClick={() => { const handle = reservePaymentWindow(); presentPaymentPage(order, handle); handle.close(); }}><ExternalLink size={15} />Open secure payment page</button>}
          <button className="button secondary small" disabled={Boolean(busy)} onClick={() => void work("Checking payment status…", async () => { const latest = await readOrder(paymentReference); setMessage(`Status checked. ${paymentStatusMessage(latest)}`); })}><RefreshCw size={15} />Check payment status</button>
          {order?.receiptAvailable && <button className="text-button" disabled={Boolean(busy)} onClick={() => void downloadReceipt()}><Download size={15} />Download receipt</button>}
          {order?.receiptAvailable && <button className="text-button" disabled={Boolean(busy)} onClick={() => void downloadReceipt("json")}>Receipt data (JSON)</button>}
          <a className="text-button" href={`mailto:admin@brocotech.ai?subject=${encodeURIComponent(`Lineage Theatre payment ${paymentReference.orderId}`)}`}>Contact the administrator</a>
        </div>
      </details>
      {order?.status === "captured" && inputHash && !currentPlan && <details className="disclosure film-price-review" aria-label="Separate film checkout">
        <summary>Buy your edited draft as a separate film</summary>
        <p>This payment covers the saved version of {order.filmTitle}. To buy “{film.title || "your current draft"}” as a separate film, prepare a new price.</p>
        <button className="button secondary small" disabled={Boolean(busy) || !film.scenes.length} onClick={onNewFilmCheckout}>Price this draft as a new film</button>
        <p className="field-note">Your earlier film and payment stay saved. This does not charge you or start production.</p>
      </details>}
    </div>}
    {busy && <p className="film-checkout-busy" role="status"><Loader2 className="spin" size={15} /> {busy}</p>}
    {error && <p className="feedback error" role="alert">{error}</p>}
    {message && <p className="feedback success" role="status">{message}</p>}
  </section>;
}
