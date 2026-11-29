// Scene-generation speed guards.
//
// These pin the two zero-output-cost graph prunes (the discarded LTX prompt
// enhancer and the stale Flux reference latent), the opt-in LTX fast pass,
// and the lean Director batch prompt. No ComfyUI connection is needed.
import { describe, it } from "node:test";
import assert from "node:assert/strict";

process.env.COMFY_BASE ??= "http://localhost:1";
const {
  buildLtxGraph,
  buildMergedGraph,
  pruneLtxPromptEnhance,
  pruneLtxRefinePass,
  LTX_BASE_SIGMAS,
  LTX_REFINE_SIGMAS,
} = await import("../lib/comfy.mjs");
const { buildScenesPrompt } = await import("../lib/director.mjs");
const { musicBedEnabled } = await import("../lib/sequence.mjs");

const LTX_ENHANCE_NODES = ["398:380", "398:381", "398:382", "398:383", "398:393"];
const LTX_REFINE_NODES = ["398:338", "398:340", "398:341", "398:348", "398:349",
  "398:368", "398:369", "398:371", "398:391", "398:396"];

function nodeRefs(value, out = []) {
  if (!Array.isArray(value)) return out;
  if (typeof value[0] === "string" && value.length === 2 && Number.isInteger(value[1])) out.push(value[0]);
  else for (const item of value) nodeRefs(item, out);
  return out;
}

function danglingRefs(graph) {
  const ids = new Set(Object.keys(graph));
  const bad = [];
  for (const [id, node] of Object.entries(graph)) {
    for (const [key, value] of Object.entries(node.inputs || {})) {
      for (const ref of nodeRefs(value)) if (!ids.has(ref)) bad.push(`${id}.${key} -> ${ref}`);
    }
  }
  return bad;
}

describe("LTX prompt-enhance prune", () => {
  it("removes the executed-then-discarded gemma branch from every clip", () => {
    const graph = buildLtxGraph({ prompt: "a puppy runs", image: "key.png" });
    assert.equal(graph["398:364"].inputs.text[0], "398:376");
    for (const id of LTX_ENHANCE_NODES) assert.ok(!(id in graph), `${id} survived`);
    assert.deepEqual(danglingRefs(graph), []);
  });

  it("is applied to the merged Flux->LTX graph too", () => {
    const graph = buildMergedGraph({ fluxPrompt: "a puppy", ltxPrompt: "it runs" });
    assert.equal(graph["398:364"].inputs.text[0], "398:376");
    for (const id of LTX_ENHANCE_NODES) assert.ok(!(id in graph), `${id} survived`);
  });

  it("removes the stale reference.png latent branch in the merged graph", () => {
    const graph = buildMergedGraph({ fluxPrompt: "a puppy", ltxPrompt: "it runs" });
    assert.equal(graph["75:63"].inputs.positive[0], "75:74");
    for (const id of ["75:75", "75:76", "75:77", "75:78"]) assert.ok(!(id in graph), `${id} survived`);
    assert.deepEqual(danglingRefs(graph), []);
  });
});

describe("LTX sampling speed knobs", () => {
  it("uses the shorter distilled sigma lists by default", () => {
    const graph = buildLtxGraph({ prompt: "x", image: "key.png" });
    assert.equal(graph["398:397"].inputs.sigmas, LTX_BASE_SIGMAS);
    assert.equal(graph["398:396"].inputs.sigmas, LTX_REFINE_SIGMAS);
  });

  it("drops the second sampler + upsampler only when fast is requested", () => {
    const normal = buildLtxGraph({ prompt: "x", image: "key.png" });
    const fast = buildLtxGraph({ prompt: "x", image: "key.png", fast: true });
    assert.ok("398:368" in normal);
    for (const id of LTX_REFINE_NODES) assert.ok(!(id in fast), `${id} survived fast pass`);
    assert.deepEqual(fast["398:374"].inputs.samples, ["398:367", 0]);
    assert.deepEqual(fast["398:358"].inputs.samples, ["398:367", 1]);
    assert.deepEqual(danglingRefs(fast), []);
  });

  it("honors explicit sigma overrides", () => {
    const graph = buildLtxGraph({ prompt: "x", image: "key.png", sigmas: { base: "1,0", refine: "0.5,0" } });
    assert.equal(graph["398:397"].inputs.sigmas, "1,0");
    assert.equal(graph["398:396"].inputs.sigmas, "0.5,0");
  });
});

describe("Director batch prompt stays lean", () => {
  const prompt = (extra = {}) => buildScenesPrompt({
    input: { title: "Test", sceneSeconds: 3, ...extra },
    blueprint: { characters: [], locations: [], objects: [] },
    startNumber: 1,
    count: 1,
    lineRange: [{ line_id: 1, text: "A puppy runs." }],
  });

  it("does not repeat the long production-breakdown essay", () => {
    assert.doesNotMatch(prompt(), /PRODUCTION BREAKDOWN/);
  });

  it("keeps the short connected/independent instructions the tests pin", () => {
    assert.match(prompt({ chainContinuity: true }), /CONNECTED SCENES/);
    assert.match(prompt({ chainContinuity: false }), /INDEPENDENT SCENES/);
  });
});

describe("music beds are opt-in", () => {
  it("skips a style with no explicit musicBed request", () => {
    assert.equal(musicBedEnabled({ musicStyle: "soft flute" }), false);
  });

  it("runs only with musicBed=true and no master audio", () => {
    assert.equal(musicBedEnabled({ musicStyle: "soft flute", musicBed: true }), true);
    assert.equal(musicBedEnabled({ musicStyle: "soft flute", musicBed: true, song: { file: "song.mp3" } }), false);
  });
});
