import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

function checkDisclosure(text) {
  assert.match(text, /Seedance 2\.6 for speech/);
  assert.match(text, /Kling 4\.5 Preview for action through fal/);
  assert.match(text, /selected .*photos.*processed outside the US/);
  assert.match(text, /frames from earlier shots/);
  assert.match(text, /preceding shot/);
  assert.match(text, /visible facial features, clothing and settings/);
  assert.match(text, /OpenAI (can|may) describe/);
}

test("both customer preparation forms ask for consent before saving a new plan", async () => {
  const vite = await createServer({ configFile: false, logLevel: "silent", esbuild: { jsx: "automatic" },
    server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const { newFilm } = await vite.ssrLoadModule("/src/studio/model.ts");
    const { default: FilmCheckout } = await vite.ssrLoadModule("/src/studio/FilmCheckout.tsx");
    const { default: ProductionPreparation } = await vite.ssrLoadModule("/src/studio/ProductionPreparation.tsx");
    const film = { ...newFilm(), scenes: [{ title: "First scene", visual: "A garden" }] };
    for (const component of [FilmCheckout, ProductionPreparation]) {
      const html = renderToStaticMarkup(React.createElement(component, { film, productionAvailable: true }));
      const [label] = html.match(/<label[^>]*>.*?<\/label>/gs) ?? [];
      assert.ok(label);
      assert.equal(html.match(/type="checkbox"/g)?.length, 1);
      assert.doesNotMatch(label, /checked=/);
      assert.match(label, /privately in Lineage Theatre with administrator access/);
      checkDisclosure(label);
      assert.match(html, /<button[^>]*disabled=""/);
    }
    const operator = renderToStaticMarkup(React.createElement(ProductionPreparation, { operator: true }));
    assert.doesNotMatch(operator, /type="checkbox"|outside the US/);
  } finally { await vite.close(); }
});

test("the privacy notice distinguishes new production from existing plans", async () => {
  const html = await readFile(new URL("../public/privacy.html", import.meta.url), "utf8");
  checkDisclosure(html.replace(/\s+/g, " "));
  assert.match(html, /Existing plans keep their original production settings/);
});
