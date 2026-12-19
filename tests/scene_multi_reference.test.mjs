// Scene-based multi-reference image system tests.
// Tests buildSceneFluxGraph with 0, 1, 2, and 5+ references.
// Run: node --test tests/scene_multi_reference.test.mjs
// lib/comfy.mjs exits without COMFY_BASE â€” dummy value is enough; builders
// never touch the network.
import { describe, it } from "node:test";
import assert from "node:assert/strict";

process.env.COMFY_BASE ??= "http://localhost:1";
const comfy = await import("../lib/comfy.mjs");
const { buildSceneFluxGraph } = comfy;

describe("buildSceneFluxGraph â€” dynamic scene-based multi-reference conditioning", () => {
  // ------------------------------------------------------------------
  // Zero references â†’ pure text-to-image
  // ------------------------------------------------------------------
  it("zero references: pure t2i, no ReferenceLatent nodes", () => {
    const g = buildSceneFluxGraph({ prompt: "a forest", referenceImages: [] });
    // Positive conditioning comes straight from the prompt node.
    assert.deepEqual(g["75:63"].inputs.positive, ["75:74", 0]);
    // No per-scene reference nodes.
    const refKeys = Object.keys(g).filter((k) => k.startsWith("scene_ref_"));
    assert.equal(refKeys.length, 0, "no per-scene reference nodes");
    // Base ReferenceLatent branch removed for pure t2i.
    assert.ok(!("75:78" in g), "base ReferenceLatent node removed for pure t2i");
    // Prompt is verbatim.
    assert.equal(g["75:74"].inputs.text, "a forest");
  });

  it("zero references: save=false drops SaveImage node", () => {
    const g = buildSceneFluxGraph({
      prompt: "plain",
      referenceImages: [],
      save: false,
    });
    assert.ok(!("9" in g), "SaveImage node removed when save=false");
    assert.deepEqual(g["75:63"].inputs.positive, ["75:74", 0]);
  });

  // ------------------------------------------------------------------
  // Single reference â†’ one LoadImage + ReferenceLatent chain
  // ------------------------------------------------------------------
  it("single reference: LoadImage + ImageScale + VAEEncode + ReferenceLatent", () => {
    const g = buildSceneFluxGraph({
      prompt: "a knight",
      referenceImages: ["ref_001.png"],
    });

    const load = g["scene_ref_1_load"];
    assert.equal(load.class_type, "LoadImage");
    assert.equal(load.inputs.image, "ref_001.png");

    const scale = g["scene_ref_1_scale"];
    assert.equal(scale.class_type, "ImageScaleToTotalPixels");
    assert.deepEqual(scale.inputs.image, ["scene_ref_1_load", 0]);
    assert.equal(scale.inputs.upscale_method, "lanczos");
    assert.equal(scale.inputs.megapixels, 1);
    assert.equal(scale.inputs.resolution_steps, 1);

    const encode = g["scene_ref_1_encode"];
    assert.equal(encode.class_type, "VAEEncode");
    assert.deepEqual(encode.inputs.pixels, ["scene_ref_1_scale", 0]);
    assert.deepEqual(encode.inputs.vae, ["75:72", 0]);

    const anchor = g["scene_ref_1_anchor"];
    assert.equal(anchor.class_type, "ReferenceLatent");
    assert.deepEqual(anchor.inputs.conditioning, ["75:74", 0]);
    assert.deepEqual(anchor.inputs.latent, ["scene_ref_1_encode", 0]);

    // Positive conditioning comes from the anchor chain.
    assert.deepEqual(g["75:63"].inputs.positive, ["scene_ref_1_anchor", 0]);
  });

  // ------------------------------------------------------------------
  // Two references â†’ chained ReferenceLatent conditioning
  // ------------------------------------------------------------------
  it("two references: chained ReferenceLatent conditioning", () => {
    const g = buildSceneFluxGraph({
      prompt: "two heroes",
      referenceImages: ["ref_a.png", "ref_b.png"],
    });

    assert.equal(g["scene_ref_1_load"].inputs.image, "ref_a.png");
    assert.equal(g["scene_ref_2_load"].inputs.image, "ref_b.png");

    // ref_1 anchors from base 75:78; ref_2 anchors from ref_1's output.
    assert.deepEqual(g["scene_ref_1_anchor"].inputs.conditioning, ["75:74", 0]);
    assert.deepEqual(g["scene_ref_2_anchor"].inputs.conditioning, ["scene_ref_1_anchor", 0]);

    // Positive conditioning comes from the last anchor in the chain.
    assert.deepEqual(g["75:63"].inputs.positive, ["scene_ref_2_anchor", 0]);
  });

  // ------------------------------------------------------------------
  // Five+ references â†’ unlimited independent branches
  // ------------------------------------------------------------------
  it("five references: five independent branches, no leakage", () => {
    const refs = ["r1.png", "r2.png", "r3.png", "r4.png", "r5.png"];
    const g = buildSceneFluxGraph({
      prompt: "cinematic scene",
      referenceImages: refs,
    });

    for (let i = 0; i < 5; i += 1) {
      const idx = i + 1;
      assert.ok(`scene_ref_${idx}_load` in g, `scene_ref_${idx}_load missing`);
      assert.equal(g[`scene_ref_${idx}_load`].inputs.image, refs[i]);
      assert.ok(`scene_ref_${idx}_scale` in g);
      assert.ok(`scene_ref_${idx}_encode` in g);
      assert.ok(`scene_ref_${idx}_anchor` in g);
    }

    // Chain ends at the last anchor.
    assert.deepEqual(g["75:63"].inputs.positive, ["scene_ref_5_anchor", 0]);

    // Each branch uses the shared VAE (75:72) â€” no extra models needed.
    for (let i = 0; i < 5; i += 1) {
      const idx = i + 1;
      assert.deepEqual(g[`scene_ref_${idx}_encode`].inputs.vae, ["75:72", 0]);
    }
  });

  // ------------------------------------------------------------------
  // Verbatim prompt delivery
  // ------------------------------------------------------------------
  it("verbatim prompt: no quality tokens appended", () => {
    const exact = "exact text as written, no extra tokens";
    const g = buildSceneFluxGraph({
      prompt: exact,
      referenceImages: ["r.png"],
    });
    assert.equal(g["75:74"].inputs.text, exact);
    assert.ok(!/8k|uhd|highly clear|no distortion|masterpiece/i.test(g["75:74"].inputs.text));
  });

  // ------------------------------------------------------------------
  // Custom parameters
  // ------------------------------------------------------------------
  it("custom width/height/steps/prefix respected", () => {
    const g = buildSceneFluxGraph({
      prompt: "x",
      referenceImages: ["r.png"],
      width: 960,
      height: 512,
      steps: 8,
      prefix: "scn/seq1",
    });
    assert.equal(g["75:68"].inputs.value, 960);
    assert.equal(g["75:69"].inputs.value, 512);
    assert.equal(g["75:62"].inputs.steps, 8);
    assert.equal(g["9"].inputs.filename_prefix, "scn/seq1");
  });

  it("default width=1280 height=768 steps=4 prefix=out/flux", () => {
    const g = buildSceneFluxGraph({ prompt: "d", referenceImages: ["r.png"] });
    assert.equal(g["75:68"].inputs.value, 1280);
    assert.equal(g["75:69"].inputs.value, 768);
    assert.equal(g["75:62"].inputs.steps, 4);
    assert.equal(g["9"].inputs.filename_prefix, "out/flux");
    assert.ok(Number.isFinite(g["75:73"].inputs.noise_seed));
  });

  // ------------------------------------------------------------------
  // Arbitrary reference counts â€” any number (3, 7, 10, etc.)
  // ------------------------------------------------------------------
  it("three references: any count works", () => {
    const refs = ["char_hero.png", "loc_castle.png", "obj_sword.png"];
    const g = buildSceneFluxGraph({
      prompt: "hero at castle with sword",
      referenceImages: refs,
    });

    for (let i = 0; i < 3; i += 1) {
      const idx = i + 1;
      assert.ok(`scene_ref_${idx}_load` in g, `scene_ref_${idx}_load missing`);
      assert.equal(g[`scene_ref_${idx}_load`].inputs.image, refs[i]);
      assert.ok(`scene_ref_${idx}_scale` in g);
      assert.ok(`scene_ref_${idx}_encode` in g);
      assert.ok(`scene_ref_${idx}_anchor` in g);
    }
    assert.deepEqual(g["75:63"].inputs.positive, ["scene_ref_3_anchor", 0]);
  });

  it("seven references: mixed character/location/object/creature types", () => {
    const refs = [
      "CHAR_001_v1.png",   // character
      "LOC_002_v3.png",    // location
      "OBJ_003_v1.png",    // object
      "CRT_004_v2.png",    // creature
      "CHAR_005_v1.png",   // character (reused in another scene)
      "LOC_006_v1.png",    // location
      "OBJ_007_v9.png",    // object
    ];
    const g = buildSceneFluxGraph({
      prompt: "complex scene with many references",
      referenceImages: refs,
    });

    // Every reference gets its own independent branch.
    for (let i = 0; i < 7; i += 1) {
      const idx = i + 1;
      assert.ok(`scene_ref_${idx}_load` in g, `scene_ref_${idx}_load missing for ${refs[i]}`);
      assert.equal(g[`scene_ref_${idx}_load`].inputs.image, refs[i]);
      assert.deepEqual(g[`scene_ref_${idx}_encode`].inputs.vae, ["75:72", 0]);
    }

    // Chain ends at the last anchor.
    assert.deepEqual(g["75:63"].inputs.positive, ["scene_ref_7_anchor", 0]);
  });

  it("ten references: no hardcoded count limit", () => {
    const refs = Array.from({ length: 10 }, (_, i) => `ref_${i + 1}.png`);
    const g = buildSceneFluxGraph({
      prompt: "many references",
      referenceImages: refs,
    });

    const refKeys = Object.keys(g).filter((k) => k.startsWith("scene_ref_"));
    assert.equal(refKeys.length, 40, "10 refs Ã— 4 nodes each (load/scale/encode/anchor)");
    assert.deepEqual(g["75:63"].inputs.positive, ["scene_ref_10_anchor", 0]);
  });

  it("one reference alone: anchor connects from base 75:78", () => {
    const g = buildSceneFluxGraph({ prompt: "single", referenceImages: ["only.png"] });
    assert.deepEqual(g["scene_ref_1_anchor"].inputs.conditioning, ["75:74", 0]);
    assert.deepEqual(g["75:63"].inputs.positive, ["scene_ref_1_anchor", 0]);
  });

  it("two references alone: second anchors from first anchor output", () => {
    const g = buildSceneFluxGraph({
      prompt: "pair",
      referenceImages: ["a.png", "b.png"],
    });
    assert.deepEqual(g["scene_ref_1_anchor"].inputs.conditioning, ["75:74", 0]);
    assert.deepEqual(g["scene_ref_2_anchor"].inputs.conditioning, ["scene_ref_1_anchor", 0]);
    assert.deepEqual(g["75:63"].inputs.positive, ["scene_ref_2_anchor", 0]);
  });

  // ------------------------------------------------------------------
  // Backward compatibility / independent per-scene conditioning
  // ------------------------------------------------------------------
  it("per-scene keys prevent cross-scene leakage", () => {
    const g1 = buildSceneFluxGraph({
      prompt: "scene 1",
      referenceImages: ["a.png"],
      prefix: "scn1",
    });
    const g2 = buildSceneFluxGraph({
      prompt: "scene 2",
      referenceImages: ["b.png"],
      prefix: "scn2",
    });

    // Each graph is self-contained: same internal node keys, different images.
    assert.deepEqual(g1["75:63"].inputs.positive, ["scene_ref_1_anchor", 0]);
    assert.deepEqual(g2["75:63"].inputs.positive, ["scene_ref_1_anchor", 0]);
    assert.equal(g1["scene_ref_1_load"].inputs.image, "a.png");
    assert.equal(g2["scene_ref_1_load"].inputs.image, "b.png");

    // Different prefixes â€” no filename collision.
    assert.equal(g1["9"].inputs.filename_prefix, "scn1");
    assert.equal(g2["9"].inputs.filename_prefix, "scn2");
  });

  it("empty referenceImages array treated same as zero references", () => {
    const g1 = buildSceneFluxGraph({ prompt: "p", referenceImages: [] });
    const g2 = buildSceneFluxGraph({ prompt: "p" }); // undefined â†’ []
    assert.deepEqual(g1["75:63"].inputs.positive, ["75:74", 0]);
    assert.deepEqual(g2["75:63"].inputs.positive, ["75:74", 0]);
  });
});
