import { useEffect, useRef, useState } from "react";
import { filmProductionProgress, type FilmProductionProgressInput } from "./film-production-progress";
import "./film-production-progress.css";

const stages = [["queued", "Queued"], ["creating", "Creating your film"], ["finishing", "Finishing checks"], ["ready", "Ready to watch"]] as const;
const windowTime = (value: string) => new Date(value).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
export default function FilmProductionProgress(props: FilmProductionProgressInput) {
  const [now, setNow] = useState(Date.now);
  const lastObserved = useRef<{ filmKey: string; percent: number } | null>(null);
  const progress = filmProductionProgress({ ...props, now: props.now ?? now }, lastObserved.current);
  useEffect(() => {
    lastObserved.current = props.filmKey ? { filmKey: props.filmKey, percent: progress.percent } : null;
  }, [props.filmKey, progress.percent]);
  useEffect(() => {
    if ((!props.paid && !props.studioFunded) || props.ready) return;
    const tick = () => { if (document.visibilityState === "visible") setNow(Date.now()); };
    const timer = setInterval(tick, 15_000);
    document.addEventListener("visibilitychange", tick);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", tick); };
  }, [props.paid, props.ready, props.studioFunded]);
  const current = stages.findIndex(([stage]) => stage === progress.stageKey);
  return <section className="film-production-progress" aria-label="Film production progress" data-timing={progress.timing}>
    <div className="film-production-progress-heading"><span>{progress.label}</span><span>{progress.percent}%</span></div>
    <progress max={100} value={progress.percent} aria-label={progress.label} aria-valuetext={`${progress.percent}% · ${progress.stage}`} />
    <p className="film-progress-stage" role="status">{progress.stage}</p>
    {progress.correctionTiming && <p className="film-progress-correction" role="status">{progress.correctionTiming}</p>}
    <ol className="film-progress-stages" aria-label="Film production stages">{stages.map(([key, label], index) =>
      <li key={key} data-complete={current > index || progress.stageKey === "ready"} aria-current={current === index ? "step" : undefined}><span aria-hidden="true">{index + 1}</span>{key === "ready" && props.studioFunded && !props.paid ? (props.paymentPending ? "Film finished" : "Ready to purchase") : label}</li>)}</ol>
    <div className="film-progress-estimate"><span>Estimated delivery</span><p>{progress.remaining}</p>
      {progress.estimate && <p className="field-note">Delivery window: <time dateTime={progress.estimate.earliestAt}>{windowTime(progress.estimate.earliestAt)}</time> – <time dateTime={progress.estimate.latestAt}>{windowTime(progress.estimate.latestAt)}</time></p>}
    </div>
    <p className="field-note">{progress.explanation}</p>
    {progress.updatedAt && <p className="field-note">Last production update <time dateTime={progress.updatedAt}>{windowTime(progress.updatedAt)}</time>. This page updates automatically.</p>}
  </section>;
}
