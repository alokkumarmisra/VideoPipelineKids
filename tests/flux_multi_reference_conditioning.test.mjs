// Dynamic multi-reference Flux 2 Klein conditioning (code-level contract).
// Actual image influence must be verified on a running ComfyUI (see note in test).
import { describe, it } from "node:test";
import assert from "node:assert/strict";

process.env.COMFY_BASE ??= "http://localhost:1";
const comfy = await import("../lib/comfy.mjs");
const { buildSceneFluxGraph, buildImageGraph, normalizeFluxReferenceImages, describeSceneReferencePlan } = comfy;

describe("dynamic multi-reference Flux 2 Klein conditioning", () => {
  it("normalizes rich reference objects and preserves category/strength/id", () => {
    const refs = normalizeFluxReferenceImages([
      { image: "a.png", asset_id: "CHAR_001", category: "character_identity", strength: 0.9 },
      { filename: "b.png", reference_id: "LOC_002", type: "location", strength: 1 },
    ], { sceneId: "S1" });
    assert.equal(refs.length, 2);
    assert.equal(refs[0].id, "CHAR_001");
    assert.equal(refs[0].category, "character_identity");
    assert.equal(refs[0].strength, 0.9);
    assert.equal(refs[1].id, "LOC_002");
    assert.equal(refs[1].category, "location");
  });

  it("missing reference image throws (no silent substitution)", () => {
    assert.throws(() => buildSceneFluxGraph({ prompt: "x", referenceImages: [""], sceneId: "S1" }), /missing reference image/);
    assert.throws(() => buildSceneFluxGraph({ prompt: "x", referenceImages: [{ id: "CHAR_001" }], sceneId: "S1" }), /missing reference image/);
  });

  it("negative prompt is applied when provided", () => {
    const g = buildSceneFluxGraph({ prompt: "hero", negativePrompt: "no blur", referenceImages: [] });
    assert.equal(g["75:67"].inputs.text, "no blur");
  });

  it("accepts rich objects (path/category/strength) and connects every reference", () => {
    const refs = [
      { image: "shiva.png", asset_id: "SHIV_02", category: "character_identity", strength: 1 },
      { image: "moon.png", asset_id: "CRES_02", category: "costume_ornament", strength: 0.8 },
      { image: "trishul.png", asset_id: "TRIS_01", category: "weapon_prop", strength: 0.7 },
    ];
    const g = buildSceneFluxGraph({ prompt: "Shiva close-up", referenceImages: refs, sceneId: "S12", width: 1280, height: 720 });
    // all 3 loaded
    assert.equal(g.scene_ref_1_load.inputs.image, "shiva.png");
    assert.equal(g.scene_ref_2_load.inputs.image, "moon.png");
    assert.equal(g.scene_ref_3_load.inputs.image, "trishul.png");
    // chaining preserved
    assert.deepEqual(g.scene_ref_2_anchor.inputs.conditioning, ["scene_ref_1_anchor", 0]);
    // strength < 1 uses core ConditioningAverage blend, not a custom node
    assert.equal(g.scene_ref_2_strength.class_type, "ConditioningAverage");
    assert.equal(g.scene_ref_3_strength.class_type, "ConditioningAverage");
    assert.deepEqual(g["75:63"].inputs.positive, ["scene_ref_3_strength", 0]);
    // size/prompt preserved
    assert.equal(g["75:68"].inputs.value, 1280);
    assert.equal(g["75:69"].inputs.value, 720);
    assert.equal(g["75:74"].inputs.text, "Shiva close-up");
  });

  it("two consecutive scenes get independent conditioning (no leakage)", () => {
    const a = buildSceneFluxGraph({ prompt: "A", sceneId: "S1", prefix: "s1", referenceImages: [{ image: "a.png", id: "A" }] });
    const b = buildSceneFluxGraph({ prompt: "B", sceneId: "S2", prefix: "s2", referenceImages: [{ image: "b.png", id: "B" }] });
    assert.equal(a.scene_ref_1_load.inputs.image, "a.png");
    assert.equal(b.scene_ref_1_load.inputs.image, "b.png");
    assert.equal(a["75:74"].inputs.text, "A");
    assert.equal(b["75:74"].inputs.text, "B");
    assert.notEqual(a["9"].inputs.filename_prefix, b["9"].inputs.filename_prefix);
    // no shared reference node state
    assert.ok(!("scene_ref_2_load" in a));
    assert.ok(!("scene_ref_2_load" in b));
  });

  it("buildImageGraph routes multi-ref objects through Flux 2 Klein conditioning", () => {
    const g = buildImageGraph("flux", {
      prompt: "x", sceneId: "S5",
      image: [
        { image: "one.png", asset_id: "CHAR_001", category: "character_identity", strength: 1 },
        { image: "two.png", asset_id: "OBJ_001", category: "weapon_prop", strength: 1 },
      ],
    });
    // first ref uses the base img2img anchor nodes
    assert.equal(g["75:75"].inputs.image, "one.png");
    // second ref chained
    assert.equal(g.director_ref_2_load.inputs.image, "two.png");
    assert.deepEqual(g["75:63"].inputs.positive, ["director_ref_2_anchor", 0]);
  });

  it("reference plan describes scene/reference metadata for logging", () => {
    const plan = describeSceneReferencePlan({
      sceneId: "S9", prompt: "p", negative: "n", width: 1, height: 2, mode: "flux",
      references: [{ index: 1, id: "R1", asset_id: "A1", category: "location", type: "location", strength: 0.5, image: "l.png" }],
    });
    assert.equal(plan.scene_id, "S9");
    assert.equal(plan.references[0].category, "location");
    assert.equal(plan.references[0].strength, 0.5);
  });
});
