export type FilmProductionProgressInput = {
  paid: boolean; ready: boolean; studioFunded?: boolean; paymentPending?: boolean; available?: boolean; status?: string | null; completedShots?: number; shotCount?: number;
  filmKey?: string; reportedPercent?: number | null; progress?: unknown; needsAttention?: boolean; workerReady?: boolean; message?: string | null; now?: number;
};
type Stage = "waiting" | "queued" | "creating" | "reconciling" | "finishing" | "ready" | "attention";
type Timing = "learning" | "available" | "delayed" | "stale" | "checking" | "paused" | "complete";
type CorrectionTiming = { state: "estimated" | "delayed" | "scheduled" | "unknown" | "reviewed"; phase: "editing" | "reviewing" | "studio-review" | "replacement";
  earliestAt?: string; latestAt?: string; nextCheckAt?: string };
export type FilmProgressSnapshot = { version: 1; stage: Stage; percent: number | null;
  basis: "confirmed-work" | "measured-estimate" | "initial-estimate"; timing: Timing; asOf: string; observedAt: string | null;
  completedScenes: number; totalScenes: number; correctionTiming?: CorrectionTiming;
  estimate: { earliestAt: string; latestAt: string; sampleCount: number; source?: "initial" | "measured" } | null };
export type FilmProductionProgressView = { percent: number; label: string; stage: string; stageKey: Stage; correctionTiming?: string;
  explanation: string; timing: Timing; remaining: string; estimate: FilmProgressSnapshot["estimate"]; updatedAt: string | null };
const date = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
function normalizeCorrection(value: unknown): CorrectionTiming | null {
  if (!object(value) || !["estimated", "delayed", "scheduled", "unknown", "reviewed"].includes(String(value.state))
    || !["editing", "reviewing", "studio-review", "replacement"].includes(String(value.phase))
    || value.phase === "replacement" && value.state === "reviewed" || value.nextCheckAt !== undefined && !date(value.nextCheckAt)) return null;
  if (value.state === "estimated") {
    if (!date(value.earliestAt) || !date(value.latestAt) || Date.parse(value.earliestAt) > Date.parse(value.latestAt)) return null;
  } else if (value.earliestAt !== undefined || value.latestAt !== undefined) return null;
  return { state: value.state as CorrectionTiming["state"], phase: value.phase as CorrectionTiming["phase"],
    ...(value.state === "estimated" ? { earliestAt: value.earliestAt as string, latestAt: value.latestAt as string } : {}),
    ...(date(value.nextCheckAt) ? { nextCheckAt: value.nextCheckAt } : {}) };
}
function correctionTimeText(value: CorrectionTiming, now: number) {
  if (value.state === "estimated" && value.earliestAt && value.latestAt && Date.parse(value.latestAt) > now) {
    const upperMs = Date.parse(value.latestAt) - now, unitMs = upperMs <= 60_000 ? 1000 : 60_000;
    const low = Math.max(0, Math.ceil((Date.parse(value.earliestAt) - now) / unitMs)), high = Math.ceil(upperMs / unitMs);
    const unit = unitMs === 1000 ? "second" : "minute";
    const label = value.phase === "replacement" ? "Estimated time to resume production" : "Estimated time to finish the correction review";
    return `${label}: ${low === 0 ? "up to " + high : low === high ? "about " + high : low + "–" + high} ${unit}${high === 1 ? "" : "s"}.`;
  }
  if (value.state === "estimated" || value.state === "delayed") return "The correction is taking longer than estimated. A new completion time is not available yet.";
  if (value.state === "reviewed") return "The correction passed review. The remaining film checks are continuing.";
  if (value.nextCheckAt) {
    const remaining = Date.parse(value.nextCheckAt) - now, unit = remaining <= 60_000 ? "second" : "minute";
    const amount = Math.ceil(remaining / (unit === "second" ? 1000 : 60_000));
    return amount > 0 ? `The next production check can start in about ${amount} ${unit}${amount === 1 ? "" : "s"}. The time to resolve the hold is not yet known.`
      : "Waiting for the next production check. The time to resolve the hold is not yet known.";
  }
  if (value.state === "scheduled") return "Waiting for the next production check. The time to resolve the hold is not yet known.";
  return "The time to resolve the hold is not yet known.";
}

// Invalid telemetry never invents a percentage, deadline or completion.
// Watch and download remain independently verified by the caller.
export function normalizeFilmProgress(value: unknown): FilmProgressSnapshot | null {
  if (!object(value) || value.version !== 1 || !["waiting", "queued", "creating", "reconciling", "finishing", "ready", "attention"].includes(String(value.stage))
    || !["learning", "available", "delayed", "stale", "checking", "paused", "complete"].includes(String(value.timing))
    || !["confirmed-work", "measured-estimate", "initial-estimate"].includes(String(value.basis)) || !date(value.asOf)
    || value.observedAt !== null && !date(value.observedAt)
    || value.percent !== null && (!count(value.percent) || value.percent > 100)
    || !count(value.completedScenes) || !count(value.totalScenes) || value.completedScenes > value.totalScenes) return null;
  if ((value.stage === "reconciling" || value.timing === "checking") && (value.stage !== "reconciling" || value.timing !== "checking"
    || value.percent === 100 || value.estimate !== null || value.basis !== "confirmed-work")) return null;
  let estimate: FilmProgressSnapshot["estimate"] = null;
  if (value.estimate !== null) {
    if (!object(value.estimate) || value.timing !== "available" || !["creating", "finishing"].includes(String(value.stage))
      || !date(value.estimate.earliestAt) || !date(value.estimate.latestAt)
      || Date.parse(value.estimate.latestAt) < Date.parse(value.estimate.earliestAt)
      || !count(value.estimate.sampleCount) || (value.estimate.source === "initial" ? value.estimate.sampleCount !== 0 : value.estimate.sampleCount < 5 || value.estimate.sampleCount > 30)) return null;
    estimate = { earliestAt: value.estimate.earliestAt, latestAt: value.estimate.latestAt, sampleCount: value.estimate.sampleCount,
      ...(value.estimate.source === "initial" ? {source:"initial" as const} : {}) };
  } else if (value.timing === "available") return null;
  const correctionTiming = normalizeCorrection(value.correctionTiming);
  return { version: 1, stage: value.stage as Stage, percent: value.percent as number | null, basis: value.basis as FilmProgressSnapshot["basis"], ...(correctionTiming ? { correctionTiming } : {}),
    timing: value.timing as Timing, asOf: value.asOf, observedAt: value.observedAt as string | null,
    completedScenes: value.completedScenes, totalScenes: value.totalScenes, estimate };
}
const titles: Record<Stage, string> = { waiting: "Preparing production", queued: "Your film is queued", creating: "Creating your film",
  reconciling: "Checking your film's status", finishing: "Finishing and checking your video", ready: "Ready to watch", attention: "Your film needs attention" };
const remainingText: Record<Timing, string> = { learning: "Calculating your delivery estimate", available: "", delayed: "Taking longer than expected",
  stale: "Waiting for a fresh update", checking: "Waiting for confirmed production status", paused: "Delivery estimate paused", complete: "Ready now" };

export function filmProductionProgress(input: FilmProductionProgressInput, lastObserved?: {filmKey: string; percent: number} | null): FilmProductionProgressView {
  const snapshot = normalizeFilmProgress(input.progress), now = input.now ?? Date.now();
  const authorized = input.paid || input.studioFunded === true, locked = input.studioFunded === true && !input.paid;
  if (locked && input.ready && input.paymentPending) return {
    percent: 100, label: "Production complete", stageKey: "ready", stage: "Film finished",
    explanation: "Watching and downloading unlock automatically when QuickBooks confirms your payment.",
    timing: "complete", remaining: "As soon as payment is confirmed", estimate: null, updatedAt: snapshot?.observedAt ?? null,
  };
  let stageKey: Stage = snapshot?.stage ?? (["failed", "uncertain"].includes(input.status || "") ? "attention"
    : ["completed", "uploaded", "verifying", "awaiting-assembly"].includes(input.status || "") ? "finishing"
      : ["processing", "submitting", "submitted"].includes(input.status || "") ? "creating" : input.status === "queued" ? "queued" : "waiting");
  if (input.needsAttention || input.status === "failed") stageKey = "attention";
  if (stageKey === "ready" && !input.ready) stageKey = "finishing";
  if (authorized && input.ready) stageKey = "ready";
  const completed = snapshot?.completedScenes ?? input.completedShots, total = snapshot?.totalScenes ?? input.shotCount;
  const fromShots = count(completed) && count(total) && total > 0 && completed > 0 && completed <= total ? 10 + Math.floor(completed / total * 75) : 0;
  const previous = input.filmKey && lastObserved?.filmKey === input.filmKey && count(lastObserved.percent)
    ? lastObserved.percent === 100 ? 90 : Math.min(99, lastObserved.percent) : 0;
  const fallback = Math.max(previous, fromShots, stageKey === "finishing" ? 90 : stageKey === "creating" ? 10 : stageKey === "queued" ? 5 : 0);
  const reported = snapshot?.percent ?? input.reportedPercent;
  let percent = count(reported) && reported < 100 ? Math.max(previous, reported) : fallback;
  if (authorized && stageKey === "waiting" && input.available === false) return {
    percent, label: "Production progress", stageKey, stage: percent > 0 ? "Waiting for production status" : "Production has not started",
    explanation: locked ? "Film production is currently unavailable. Your saved film remains in your account. No payment has been requested." : "Film production is currently unavailable. Your payment and saved film are safe; you do not need to pay again.",
    timing: "paused", remaining: "Delivery estimate unavailable", estimate: null, updatedAt: snapshot?.observedAt ?? null,
  };
  let timing: Timing = snapshot?.timing ?? "learning", estimate = snapshot?.estimate ?? null;
  if (snapshot && now - Date.parse(snapshot.asOf) > 600_000 && ["creating", "finishing"].includes(stageKey)) timing = "stale";
  if (estimate && Date.parse(estimate.latestAt) <= now) timing = "delayed";
  if (!authorized) { percent = previous; timing = "learning"; stageKey = "waiting"; }
  else if (stageKey === "ready") { percent = 100; timing = "complete"; }
  else if (stageKey === "attention") {
    timing = "paused";
  }
  else if (stageKey === "reconciling") { timing = "checking"; }
  else { percent = Math.min(99, percent); if (timing === "complete") timing = "learning"; }
  if (timing !== "available") estimate = null;
  let remaining = remainingText[timing];
  if (estimate) {
    const low = Math.max(0, Math.ceil((Date.parse(estimate.earliestAt) - now) / 60_000));
    const high = Math.max(1, Math.ceil((Date.parse(estimate.latestAt) - now) / 60_000));
    remaining = low === 0 ? `Up to ${high} ${high === 1 ? "minute" : "minutes"} remaining`
      : low === high ? `About ${high} ${high === 1 ? "minute" : "minutes"} remaining` : `About ${low}–${high} minutes remaining`;
  }
  const statusMessage = ["waiting", "queued", "attention"].includes(stageKey) ? input.message : null;
  const explanation = locked && ["ready", "attention", "queued", "reconciling"].includes(stageKey)
    ? stageKey === "ready" ? "Your finished film has passed its delivery checks. Payment unlocks watching and downloading this saved film."
      : stageKey === "attention" ? "The studio needs to check this film. Your saved version is safe and no payment is required."
        : stageKey === "queued" ? "Lineage Theatre is preparing your film before checkout. No payment has been requested."
          : "We are checking the existing production request. No payment has been requested."
    : statusMessage || (stageKey === "reconciling"
    ? "We are checking your existing production request automatically. Your payment and saved progress are safe; you do not need to pay again."
    : stageKey === "queued" && input.workerReady === false
    ? "Your film is queued. We are waiting for the production service to confirm it is available before rendering starts. Your payment is saved; you do not need to pay again."
    : timing === "available" ? estimate?.source === "initial"
    ? "Initial estimate based on your film's scenes and finishing work. Rendering times vary; progress updates automatically as work completes."
    : "Estimated from recent films with the same production settings. The window updates as your film progresses."
    : timing === "delayed" ? "Your film is taking longer than the measured delivery window. Your progress is saved; we will update the estimate when it can be confirmed."
      : timing === "stale" ? "The last confirmed progress is shown. We are waiting for an update before adjusting the estimate."
        : timing === "paused" ? "The Lineage Theatre team needs to check this film. Your payment and saved version are safe; you do not need to pay again."
          : timing === "complete" ? "Your finished film is available to watch and download in your library."
          : "Progress follows confirmed production stages. A delivery window appears when enough measured timing is available.");
  const correctionTiming = authorized && stageKey !== "ready" && snapshot?.correctionTiming ? correctionTimeText(snapshot.correctionTiming, now)
    : ["attention", "reconciling"].includes(stageKey) ? "The time to resolve the hold is not yet known." : undefined;
  if (locked && stageKey === "attention" && percent > 0) return { percent, stageKey, label: "Confirmed progress", correctionTiming,
    stage: "Awaiting studio review", explanation: "Your completed work is saved. No action or payment is needed.", timing,
    remaining: "Available after studio review", estimate: null, updatedAt: snapshot?.observedAt ?? null };
  return { percent, correctionTiming, label: stageKey === "ready" ? "Production complete" : stageKey === "queued" ? "Production queue" : snapshot?.basis === "measured-estimate" || snapshot?.basis === "initial-estimate" ? "Estimated progress" : "Production progress", stageKey, stage: authorized ? locked && stageKey === "ready" ? "Ready to purchase" : titles[stageKey] : "Waiting for payment confirmation",
    explanation, timing, remaining, estimate, updatedAt: snapshot?.observedAt ?? null };
}
