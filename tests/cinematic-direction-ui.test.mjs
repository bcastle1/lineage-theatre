import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("new film development offers running time and explains dramatization without a format selector", async () => {
  const vite = await createServer({ configFile: false, logLevel: "silent", esbuild: { jsx: "automatic" },
    server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const { DirectionStep } = await vite.ssrLoadModule("/src/studio/steps.tsx");
    const { newFilm } = await vite.ssrLoadModule("/src/studio/model.ts");
    const { default: Landing } = await vite.ssrLoadModule("/src/Landing.tsx");
    const film = newFilm();
    const develop = project => renderToStaticMarkup(React.createElement(DirectionStep, { film: project, caps: { story: true } }));

    const fresh = develop(film);
    assert.match(fresh, /cinematic film based on a true story/i);
    assert.match(fresh, /dramatized scenes, dialogue, or supporting characters/i);
    assert.match(fresh, /name="film-duration"/);
    assert.doesNotMatch(fresh, /documentary|aria-label="Story treatment"/i);
    const legacy = develop({ ...film, style: "Documentary", factuality: "documentary" });
    assert.match(legacy, /saved documentary/i);
    assert.doesNotMatch(legacy, /aria-label="Story treatment"|cinematic film based on a true story/i);

    const landing = renderToStaticMarkup(React.createElement(Landing));
    assert.match(landing, /your cinematic family film/i);
    assert.doesNotMatch(landing, /documentary/i);
  } finally {
    await vite.close();
  }
});
