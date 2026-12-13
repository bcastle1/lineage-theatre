import { useRef, useState, type ReactNode } from "react";
import { Aperture, ArrowRight, ArrowUpRight, Film, Loader2, Play } from "lucide-react";
import "./landing.css";

const chapters = [
  { still: "heirloom", title: "Gather the memories", text: "Start with family photographs, letters, records, or a story you remember." },
  { still: "roots", title: "Find your story", text: "Explore story ideas with AI and choose the moments that shape your cinematic family film." },
  { still: "homecoming", title: "Direct the scenes", text: "Refine the script, review the cast, and decide how the story unfolds." },
  { still: "gathering", title: "Keep the film", text: "Download your finished film to watch together, share with family, and pass on." },
];

export default function Landing({ children }: { children: ReactNode }) {
  const video = useRef<HTMLVideoElement>(null);
  const [videoError, setVideoError] = useState("");
  const [buffering, setBuffering] = useState(false);
  const [playing, setPlaying] = useState(false);

  async function playSample() {
    const player = video.current;
    if (!player) return;
    document.getElementById("sample-film")?.scrollIntoView({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      block: "center",
    });
    player.focus({ preventScroll: true });
    setVideoError("");
    setBuffering(true);
    try {
      await player.play();
    } catch {
      setBuffering(false);
      setVideoError("Playback could not start. Use the video controls to try again, or open the sample below.");
    }
  }

  return (
    <div className="landing">
      <a className="landing-skip" href="#studio">Skip to sign in</a>
      <header className="landing-header">
        <a className="landing-brand" href="#home" aria-label="Lineage Theatre home">
          <Aperture size={30} aria-hidden="true" />
          <span>Lineage Theatre</span>
        </a>
        <nav aria-label="Main navigation">
          <a className="landing-nav-link" href="#how-it-works">How it works</a>
          <a className="landing-nav-link" href="#sample-film">Sample film</a>
          <a className="landing-button header-signin" href="#studio">Sign in <ArrowUpRight size={16} aria-hidden="true" /></a>
        </nav>
      </header>

      <main id="home">
        <section className="cinema-hero" aria-labelledby="hero-title">
          <div className="hero-copy">
            <p className="landing-eyebrow">Family history film studio</p>
            <h1 id="hero-title">Your family’s story,<br /><em>brought to life.</em></h1>
            <p className="hero-description">Turn photographs, letters, and memories into a cinematic film your family can share for generations.</p>
            <div className="hero-actions">
              <a className="landing-button gold" href="#studio">Enter your studio <ArrowRight size={18} aria-hidden="true" /></a>
              <button className="landing-button landing-play-link" type="button" onClick={() => void playSample()}>
                <Play size={15} fill="currentColor" aria-hidden="true" /> Watch sample <span>1:18</span>
              </button>
            </div>
          </div>
          <figure className="hero-still">
            <img src="/assets/station.webp" width="1921" height="819" alt="A mother and daughter waiting for a steam train in the evening sun" />
            <figcaption><Film size={15} aria-hidden="true" /> Illustrative scene</figcaption>
          </figure>
        </section>

        <section id="how-it-works" className="story-section landing-section" aria-labelledby="story-title">
          <div className="story-heading"><h2 id="story-title">How it works</h2></div>
          <ol className="story-chapters">
            {chapters.map(({ still, title, text }, i) => (
              <li key={still}>
                <img src={`/assets/library-${still}.webp`}
                  srcSet={`/assets/library-${still}-small.webp 360w, /assets/library-${still}.webp 840w`}
                  sizes="(max-width: 600px) 92vw, (max-width: 960px) 44vw, (max-width: 1500px) 22vw, 320px"
                  alt="" width="840" height="1120" decoding="async" />
                <h3><span aria-hidden="true">0{i + 1}</span>{title}</h3>
                <p>{text}</p>
              </li>
            ))}
          </ol>
        </section>

        <section id="sample-film" className="sample-section landing-section" aria-labelledby="sample-title">
          <div className="sample-copy">
            <p className="landing-eyebrow">Sample film</p>
            <h2 id="sample-title">The Journey of <em>Thomas Wilson</em></h2>
            <p>Watch how a departure and a new beginning become part of one family’s history in this sample trailer.</p>
            <button className="landing-button gold" type="button" onClick={() => void playSample()} disabled={buffering || playing}>
              {buffering ? <Loader2 size={17} className="spin" aria-hidden="true" /> : <Play size={17} aria-hidden="true" />}
              {buffering ? "Loading the film…" : playing ? "Trailer playing" : "Play sample trailer"}
            </button>
            <span className="sample-runtime">1 min 18 sec · Full HD · Sound on</span>
          </div>
          <figure className="sample-player">
            <div className="sample-screen">
              <video
                ref={video}
                controls
                playsInline
                preload="none"
                tabIndex={0}
                width="1920"
                height="1080"
                poster="/assets/the-journey-of-thomas-wilson-poster.jpg"
                src="/assets/the-journey-of-thomas-wilson.mp4"
                aria-label="The Journey of Thomas Wilson — sample trailer"
                aria-describedby="sample-caption"
                onWaiting={() => setBuffering(true)}
                onPlaying={() => { setBuffering(false); setPlaying(true); setVideoError(""); }}
                onPause={() => { setPlaying(false); setBuffering(false); }}
                onEnded={() => { setPlaying(false); setBuffering(false); }}
                onError={() => { setPlaying(false); setBuffering(false); setVideoError("The sample could not load. Please try opening the film directly below."); }}
              >
                Your browser does not support this video. <a href="/assets/the-journey-of-thomas-wilson.mp4">Open the sample film</a>.
              </video>
            </div>
            <figcaption id="sample-caption">
              <div><span>The Journey of Thomas Wilson</span><small>Illustrative sample · Dramatized scenes</small></div>
              <a href="/assets/the-journey-of-thomas-wilson.mp4" target="_blank" rel="noreferrer">Open film <ArrowRight size={15} aria-hidden="true" /></a>
            </figcaption>
            {videoError && <p className="sample-error" role="alert">{videoError}</p>}
          </figure>
        </section>

        <div className="studio-access">
          {children}
          <p className="studio-footnote">Organize your materials, develop your story and prepare a film price in the studio. Payment and production availability are shown before checkout.</p>
        </div>
      </main>
      <footer className="landing-footer">
        <a className="landing-brand" href="#home"><Aperture size={24} aria-hidden="true" /><span>Lineage Theatre</span></a>
        <p>Stories across generations.</p>
        <nav aria-label="Legal"><a href="/privacy.html">Privacy</a><a href="/terms.html">Terms</a><a href="/source-agreement.html">Source agreement</a><a href="/security.html">Security</a></nav>
        <p className="payment-disclosure">When checkout becomes available, payment processing will be provided by Intuit Payments Inc.</p>
      </footer>
    </div>
  );
}
