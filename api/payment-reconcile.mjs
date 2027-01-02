import { createHash, timingSafeEqual } from "node:crypto";
import { json } from "./_lib/auth.mjs";
import { paymentReconciliation } from "./_lib/payment-reconciliation.mjs";
import { releaseCompletedFilm } from "./_lib/fal-funding.mjs";

const digest = value => createHash("sha256").update(value).digest();
export function createPaymentReconcileHandler({ service = paymentReconciliation, env = process.env,
  reconcileFilms = () => releaseCompletedFilm(null, { env }) } = {}) {
  return async function handler(req, res) {
    if (req.method !== "GET") { res.setHeader("Allow", "GET"); return json(res, 405, { message: "Method not allowed." }); }
    const secret = env.CRON_SECRET;
    if (typeof secret !== "string" || secret.length < 32 || secret.length > 512 || /\s/.test(secret))
      return json(res, 503, { message: "Payment reconciliation is not configured." });
    const authorization = req.headers?.authorization;
    if (typeof authorization !== "string" || authorization.length > 1024
      || !timingSafeEqual(digest(authorization), digest(`Bearer ${secret}`)))
      return json(res, 401, { message: "Authorization required." });
    // The same authenticated minute tick retries missed completion writes.
    // A failure in either task must not cancel the other or expose ledger data.
    const [payments, films] = await Promise.allSettled([
      Promise.resolve().then(() => service.run()), Promise.resolve().then(reconcileFilms),
    ]);
    if (films.status === "rejected") console.warn("Film funding reconciliation will retry.");
    if (payments.status === "fulfilled") return json(res, 200, payments.value);
    return json(res, 503, { message: "Payment reconciliation is temporarily unavailable." });
  };
}

export default createPaymentReconcileHandler();
