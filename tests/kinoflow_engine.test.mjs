// Kinoflow dynamic reference image engine tests.
// Ported from kinoflow-studio/tests/workflowCompiler.test.ts.
// Run: node --test tests/kinoflow_engine.test.mjs
// lib/kinoflow_engine.mjs is pure (no fs/network/db) — only the template read
// needs fs, and COMFY_BASE is not required.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  compileSceneWorkflow,
  compileAllScenes,
  inspectWorkflowAnchors,
  verifyCompiledSceneWorkflow,
  deepCloneWorkflow,
} from "../lib/kinoflow_engine.mjs";

const TEMPLATE_PATH = path.resolve(
  process.cwd(),
  "workflows/TextToImage/flux-t2i.json",
);

async function loadFluxTemplate() {
  const raw = await fs.promises.readFile(TEMPLATE_PATH, "utf8");
  return JSON.parse(raw);
}

function makeScene(overrides) {
  return {
    id: `test-scene-${overrides.sceneNumber}`,
    title: `Test Scene ${overrides.sceneNumber}`,
    prompt: `Prompt for scene ${overrides.sceneNumber}`,
    negativePrompt: "",
    assignmentRationale: "Test rationale",
    width: 1024,
    height: 1024,
    steps: 20,
    cfg: 1,
    seed: 123456 + overrides.sceneNumber,
    filenamePrefix: `Flux2-Klein-Test-${overrides.sceneNumber}`,
    referenceAssetIds: overrides.referenceAssetIds,
    ...overrides,
  };
}

const DEFAULT_ASSETS = [
  {
    id: "asset-1",
    name: "Image1 · Elena Vance",
    category: "character",
    filename: "image1_elena.png",
    description: "Lead detective in her 30s, sharp jawline, auburn bob haircut, silver collar pin, weathered leather jacket.",
    tags: ["protagonist", "character", "portrait"],
    accentColor: "#2563EB",
    upscaleMethod: "lanczos",
    megapixels: 1,
  },
  {
    id: "asset-2",
    name: "Image2 · Starlight Retro Diner",
    category: "location",
    filename: "image2_diner.png",
    description: "1980s roadside neon diner at dusk, chrome trim, glowing magenta-amber marquee, wet asphalt reflections.",
    tags: ["location", "diner", "sunset"],
    accentColor: "#D97706",
    upscaleMethod: "lanczos",
    megapixels: 1,
  },
  {
    id: "asset-3",
    name: "Image3 · Vintage Motorcycle",
    category: "prop",
    filename: "image3_motorcycle.png",
    description: "1982 cafe-racer motorcycle, brushed steel tank, round headlamp, worn tan leather saddle.",
    tags: ["vehicle", "prop", "motorcycle"],
    accentColor: "#0D9488",
    upscaleMethod: "lanczos",
    megapixels: 1,
  },
  {
    id: "asset-4",
    name: "Image4 · Detective Cole",
    category: "character",
    filename: "image4_cole.png",
    description: "Veteran partner in charcoal trenchcoat, steel-rimmed glasses, stern expression, rain-damp shoulders.",
    tags: ["partner", "character", "noir"],
    accentColor: "#4F46E5",
    upscaleMethod: "lanczos",
    megapixels: 1,
  },
  {
    id: "asset-5",
    name: "Image5 · Neon Rain Alley",
    category: "location",
    filename: "image5_alley.png",
    description: "Narrow brick alleyway slick with evening rain, steam vents, sodium-vapor streetlamp backlighting.",
    tags: ["location", "alley", "rain"],
    accentColor: "#0284C7",
    upscaleMethod: "lanczos",
    megapixels: 1,
  },
  {
    id: "asset-6",
    name: "Image6 · 80s Anamorphic Film Look",
    category: "style",
    filename: "image6_film_grade.png",
    description: "35mm Kodak Portra film grain, warm amber highlights, subtle halation around neon tubes, soft shadow roll-off.",
    tags: ["style", "film-grain", "color-grade"],
    accentColor: "#DC2626",
    upscaleMethod: "lanczos",
    megapixels: 1,
  },
  {
    id: "asset-7",
    name: "Image7 · Brass Chronometer",
    category: "prop",
    filename: "image7_chronometer.png",
    description: "Engraved antique brass pocket chronometer with cracked sapphire crystal and glowing tritium hands.",
    tags: ["artifact", "prop", "closeup"],
    accentColor: "#B45309",
    upscaleMethod: "lanczos",
    megapixels: 1,
  },
];

const DEFAULT_SCENES = [
  {
    id: "scene-1",
    sceneNumber: 1,
    title: "Arrival at the Starlight Diner",
    prompt: "Elena Vance steps onto the wet asphalt outside the retro Starlight Diner at sunset, neon marquee reflecting on her leather jacket, 80s cinematic 35mm medium shot.",
    negativePrompt: "blurry, low contrast, modern smartphone, distorted hands",
    referenceAssetIds: ["asset-1", "asset-2"],
    assignmentRationale: "Pairs Image1 (Elena Vance) with Image2 (Starlight Retro Diner) to lock both protagonist identity and exterior setting.",
    width: 1024,
    height: 1024,
    steps: 20,
    cfg: 1,
    seed: 145965955694731,
    filenamePrefix: "Flux2-Klein-Scene-01",
  },
  {
    id: "scene-2",
    sceneNumber: 2,
    title: "Parked Cafe Racer Under Neon",
    prompt: "The vintage cafe-racer motorcycle parked in front of the glowing retro diner at twilight, warm orange and pink sky, wet pavement reflections, 80s vintage photo style.",
    negativePrompt: "people, riders, modern sports bike, CGI look",
    referenceAssetIds: ["asset-2", "asset-3"],
    assignmentRationale: "Assigns Image2 (Starlight Retro Diner) and Image3 (Vintage Motorcycle) with zero character references so Elena does not leak into the vehicle establishing shot.",
    width: 1024,
    height: 1024,
    steps: 20,
    cfg: 1,
    seed: 289401234561190,
    filenamePrefix: "Flux2-Klein-Scene-02",
  },
  {
    id: "scene-3",
    sceneNumber: 3,
    title: "Pure Atmospheric Horizon Cutaway",
    prompt: "Wide aerial silhouette of coastal highway cliffs at dusk under sweeping amber and violet storm clouds, distant lighthouse beam, pure 35mm film grain, no characters.",
    negativePrompt: "diner, motorcycle, people, portraits, text",
    referenceAssetIds: [],
    assignmentRationale: "Zero-reference scene: bypasses ReferenceLatent completely and routes positive CLIPTextEncode directly to CFGGuider so no asset traits bleed into the cutaway.",
    width: 1280,
    height: 768,
    steps: 20,
    cfg: 1,
    seed: 391847561209834,
    filenamePrefix: "Flux2-Klein-Scene-03",
  },
  {
    id: "scene-4",
    sceneNumber: 4,
    title: "Ensemble Confrontation in the Alley",
    prompt: "Elena Vance and Detective Cole confer beside the Starlight Diner back alley in warm evening rain, dramatic sodium-vapor rim light, 80s anamorphic 35mm film look.",
    negativePrompt: "cartoon, oversaturated, daylight, harsh flash",
    referenceAssetIds: ["asset-1", "asset-2", "asset-4", "asset-5", "asset-6"],
    assignmentRationale: "Multi-reference climax (5 refs): chains Image1, Image2, Image4, Image5, and Image6 sequentially through 5 ReferenceLatent nodes for full ensemble, set, and film-grade consistency.",
    width: 1024,
    height: 1024,
    steps: 20,
    cfg: 1,
    seed: 447120983451029,
    filenamePrefix: "Flux2-Klein-Scene-04",
  },
];

test("inspectWorkflowAnchors locates CFGGuider, CLIPTextEncode, VAELoader dynamically", async () => {
  const template = await loadFluxTemplate();
  const anchors = inspectWorkflowAnchors(template);

  assert.equal(anchors.cfgGuiderId, "75:63");
  assert.equal(anchors.positivePromptId, "75:74");
  assert.equal(anchors.negativePromptId, "75:67");
  assert.equal(anchors.vaeLoaderId, "75:72");
  assert.equal(anchors.widthNodeId, "75:68");
  assert.equal(anchors.heightNodeId, "75:69");
  assert.equal(anchors.schedulerId, "75:62");
  assert.equal(anchors.noiseNodeId, "75:73");
  assert.equal(anchors.saveImageId, "9");
  assert.equal(anchors.defaultUpscaleMethod, "lanczos");
  assert.equal(anchors.defaultMegapixels, 1);
  assert.equal(anchors.defaultResolutionSteps, 1);
  // Base template ships one template reference chain (75:75-78).
  assert.deepEqual(anchors.templateReferenceNodeIds.sort(), ["75:75", "75:76", "75:77", "75:78"].sort());
});

test("deepCloneWorkflow does not mutate the source template", async () => {
  const template = await loadFluxTemplate();
  const snapshot = JSON.stringify(template);
  const clone = deepCloneWorkflow(template);
  clone["75:74"].inputs.text = "mutated";
  assert.equal(JSON.stringify(template), snapshot);
  assert.notEqual(JSON.stringify(clone), snapshot);
});

test("0-reference scene strips all LoadImage/ReferenceLatent nodes and wires 75:74 directly to 75:63", async () => {
  const template = await loadFluxTemplate();
  const scene = makeScene({ sceneNumber: 3, referenceAssetIds: [] });

  const compiled = compileSceneWorkflow(template, scene, DEFAULT_ASSETS);

  assert.equal(compiled.verification.valid, true);
  assert.equal(compiled.verification.loadImageCount, 0);
  assert.equal(compiled.verification.scaleNodeCount, 0);
  assert.equal(compiled.verification.vaeEncodeCount, 0);
  assert.equal(compiled.verification.referenceLatentCount, 0);
  assert.deepEqual(compiled.workflow["75:63"].inputs.positive, ["75:74", 0]);
  assert.equal("75:75" in compiled.workflow, false);
  assert.equal("75:78" in compiled.workflow, false);
});

test("1-reference scene preserves backward-compatible 75:75..75:78 node IDs", async () => {
  const template = await loadFluxTemplate();
  const scene = makeScene({ sceneNumber: 1, referenceAssetIds: ["asset-1"] });

  const compiled = compileSceneWorkflow(template, scene, DEFAULT_ASSETS);

  assert.equal(compiled.verification.valid, true);
  assert.equal(compiled.verification.loadImageCount, 1);
  assert.equal(compiled.verification.referenceLatentCount, 1);
  assert.equal(compiled.workflow["75:75"].class_type, "LoadImage");
  assert.equal(compiled.workflow["75:75"].inputs.image, "image1_elena.png");
  assert.deepEqual(compiled.workflow["75:76"].inputs.image, ["75:75", 0]);
  assert.equal(compiled.workflow["75:76"].inputs.resolution_steps, 1);
  assert.deepEqual(compiled.workflow["75:77"].inputs.pixels, ["75:76", 0]);
  assert.deepEqual(compiled.workflow["75:77"].inputs.vae, ["75:72", 0]);
  assert.deepEqual(compiled.workflow["75:78"].inputs.conditioning, ["75:74", 0]);
  assert.deepEqual(compiled.workflow["75:78"].inputs.latent, ["75:77", 0]);
  assert.deepEqual(compiled.workflow["75:63"].inputs.positive, ["75:78", 0]);
});

test("2-reference scene dynamically creates 2 LoadImage and chained ReferenceLatent nodes", async () => {
  const template = await loadFluxTemplate();
  const scene = makeScene({ sceneNumber: 1, referenceAssetIds: ["asset-1", "asset-2"] });

  const compiled = compileSceneWorkflow(template, scene, DEFAULT_ASSETS);

  assert.equal(compiled.verification.valid, true);
  assert.equal(compiled.verification.loadImageCount, 2);
  assert.equal(compiled.verification.scaleNodeCount, 2);
  assert.equal(compiled.verification.vaeEncodeCount, 2);
  assert.equal(compiled.verification.referenceLatentCount, 2);

  const [ref0, ref1] = compiled.referenceChain;
  assert.equal(ref0.filename, "image1_elena.png");
  assert.equal(ref1.filename, "image2_diner.png");
  assert.deepEqual(compiled.workflow[ref0.referenceLatentId].inputs.conditioning, ["75:74", 0]);
  assert.deepEqual(compiled.workflow[ref1.referenceLatentId].inputs.conditioning, [ref0.referenceLatentId, 0]);
  assert.deepEqual(compiled.workflow["75:63"].inputs.positive, [ref1.referenceLatentId, 0]);
});

test("5+ reference scene (5 and 8 references) builds collision-free sequential conditioning chain", async () => {
  const template = await loadFluxTemplate();

  // Test 5 references
  const scene5 = makeScene({
    sceneNumber: 4,
    referenceAssetIds: ["asset-1", "asset-2", "asset-4", "asset-5", "asset-6"],
  });
  const compiled5 = compileSceneWorkflow(template, scene5, DEFAULT_ASSETS);
  assert.equal(compiled5.verification.valid, true);
  assert.equal(compiled5.verification.loadImageCount, 5);
  assert.equal(compiled5.verification.referenceLatentCount, 5);

  // Test 8 references (including dynamically added custom asset)
  const extraAsset = {
    id: "asset-custom-8",
    name: "Image8 · Custom Fog",
    category: "style",
    filename: "custom_coastal_fog_v2.webp",
    description: "Dense coastal fog style",
    tags: ["fog"],
    accentColor: "#0F172A",
  };
  const extendedCatalog = [...DEFAULT_ASSETS, extraAsset];
  const scene8 = makeScene({
    sceneNumber: 5,
    referenceAssetIds: extendedCatalog.map((a) => a.id),
  });
  const compiled8 = compileSceneWorkflow(template, scene8, extendedCatalog);

  assert.equal(compiled8.verification.valid, true);
  assert.equal(compiled8.verification.loadImageCount, 8);
  assert.equal(compiled8.verification.referenceLatentCount, 8);
  assert.equal(compiled8.verification.brokenLinks.length, 0);

  const loadedImages = Object.values(compiled8.workflow)
    .filter((n) => n.class_type === "LoadImage")
    .map((n) => n.inputs.image);
  assert.ok(loadedImages.includes("custom_coastal_fog_v2.webp"));
});

test("Cross-scene isolation guarantees zero reference leakage across [2, 2, 0, 5] scenes and preserves template immutability", async () => {
  const template = await loadFluxTemplate();
  const originalSnapshot = JSON.stringify(template);

  const { compiledScenes, isolationReport } = compileAllScenes(
    template,
    DEFAULT_SCENES,
    DEFAULT_ASSETS,
  );

  // Base template remains completely untouched
  assert.equal(JSON.stringify(template), originalSnapshot);
  assert.equal(isolationReport.isolated, true);
  assert.equal(isolationReport.sceneCount, 4);
  assert.equal(isolationReport.zeroRefScenes, 1);
  assert.equal(isolationReport.multiRefScenes, 3);
  assert.equal(isolationReport.fivePlusRefScenes, 1);
  assert.equal(isolationReport.leaksDetected.length, 0);

  // Verify exact filename isolation per scene
  const filenamesOf = (idx) =>
    Object.values(compiledScenes[idx].workflow)
      .filter((n) => n.class_type === "LoadImage")
      .map((n) => n.inputs.image);

  assert.deepEqual(filenamesOf(0), ["image1_elena.png", "image2_diner.png"]);
  assert.deepEqual(filenamesOf(1), ["image2_diner.png", "image3_motorcycle.png"]);
  assert.deepEqual(filenamesOf(2), []);
  assert.deepEqual(filenamesOf(3), [
    "image1_elena.png",
    "image2_diner.png",
    "image4_cole.png",
    "image5_alley.png",
    "image6_film_grade.png",
  ]);
});

test("compileSceneWorkflow throws on unknown asset ID", async () => {
  const template = await loadFluxTemplate();
  const scene = makeScene({ sceneNumber: 1, referenceAssetIds: ["NOPE_99"] });

  assert.throws(() => compileSceneWorkflow(template, scene, DEFAULT_ASSETS), /unknown asset ID/);
});

test("verifyCompiledSceneWorkflow catches broken links", async () => {
  const template = await loadFluxTemplate();
  const scene = makeScene({ sceneNumber: 1, referenceAssetIds: ["asset-1"] });
  const compiled = compileSceneWorkflow(template, scene, DEFAULT_ASSETS);

  // Break a link: point the scale node's image at a missing node.
  const scaleId = compiled.referenceChain[0].scaleId;
  compiled.workflow[scaleId].inputs.image = ["__MISSING__", 0];

  const report = verifyCompiledSceneWorkflow(
    compiled.workflow,
    scene,
    compiled.referenceChain.map((_, i) => DEFAULT_ASSETS[i]),
    DEFAULT_ASSETS,
    inspectWorkflowAnchors(compiled.workflow),
  );
  assert.equal(report.valid, false);
  assert.ok(report.brokenLinks.length > 0);
});

test("verifyCompiledSceneWorkflow catches reference leakage", async () => {
  const template = await loadFluxTemplate();
  // Scene 1 only assigns asset-1, but we inject asset-2's filename as a LoadImage.
  const scene = makeScene({ sceneNumber: 1, referenceAssetIds: ["asset-1"] });
  const compiled = compileSceneWorkflow(template, scene, DEFAULT_ASSETS);

  // Add a rogue LoadImage with asset-2's filename.
  compiled.workflow["rogue_leak_load"] = {
    class_type: "LoadImage",
    inputs: { image: "image2_diner.png" },
  };

  const report = verifyCompiledSceneWorkflow(
    compiled.workflow,
    scene,
    [DEFAULT_ASSETS[0]],
    DEFAULT_ASSETS,
    inspectWorkflowAnchors(compiled.workflow),
  );
  assert.equal(report.valid, false);
  assert.ok(report.leakedFilenames.includes("image2_diner.png"));
});

test("ten references: no hardcoded count limit", async () => {
  const template = await loadFluxTemplate();
  const refs = Array.from({ length: 10 }, (_, i) => `ref_${i + 1}.png`);
  const catalog = refs.map((filename, i) => ({
    id: `ref-asset-${i + 1}`,
    name: `Ref ${i + 1}`,
    category: "prop",
    filename,
    description: `Reference ${i + 1}`,
    tags: [],
    accentColor: "#000000",
  }));
  const scene = makeScene({
    sceneNumber: 1,
    referenceAssetIds: catalog.map((a) => a.id),
  });
  const compiled = compileSceneWorkflow(template, scene, catalog);

  assert.equal(compiled.verification.valid, true);
  assert.equal(compiled.verification.loadImageCount, 10);
  assert.equal(compiled.verification.referenceLatentCount, 10);
  // Prefix is derived from the positive prompt node id ("75:74" -> "75:"),
  // so the tail anchor for ref #10 is "75:193" (75:78 + 9×10 offsets).
  assert.deepEqual(compiled.workflow["75:63"].inputs.positive, ["75:193", 0]);
});
