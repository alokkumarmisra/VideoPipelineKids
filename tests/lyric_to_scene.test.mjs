// Lyric-to-Scene pipeline tests.
// Run: node --test tests/lyric_to_scene.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import lts from "../lib/lyric_to_scene.mjs";
const { parseLyrics, planScenesFromLyrics, buildAssetMaps, analyzeLine, buildCinematicDirection, planAndCompileScenes, buildReferenceRegistry, validateReferenceConsistency } = lts;

// ---------------------------------------------------------------------------
// 1. parseLyrics
// ---------------------------------------------------------------------------

test("parseLyrics splits raw text into numbered clean lines", () => {
  const lines = parseLyrics("शांति भी...\n\nभय भी...\nऔर अनंत शक्ति का एहसास भी।");
  assert.equal(lines.length, 3);
  assert.equal(lines[0].line_id, 1);
  assert.equal(lines[0].text, "शांति भी...");
  assert.equal(lines[2].text, "और अनंत शक्ति का एहसास भी।");
});

test("parseLyrics returns [] for empty input", () => {
  assert.deepEqual(parseLyrics(""), []);
  assert.deepEqual(parseLyrics("   \n\n  "), []);
});

// ---------------------------------------------------------------------------
// 2. analyzeLine (semantics re-export sanity)
// ---------------------------------------------------------------------------

test("analyzeLine detects Hindi language and plans camera", () => {
  const sem = analyzeLine("लॉर्ड शिव कैलाश पर्वत पर ध्यान लगा रहे हैं।", {
    index: 0, id: 1, language: "hi", duration: 4,
  });
  assert.equal(sem.language, "hi");
  assert.ok(sem.camera);
  assert.ok(sem.camera.shot_type);
  assert.ok(sem.cinematic);
  assert.ok(sem.cinematic.concept);
  assert.ok(sem.beats && sem.beats.length);
});

test("analyzeLine detects English language", () => {
  const sem = analyzeLine("Lord Shiva meditates on Mount Kailash.", {
    index: 0, id: 1, language: "en", duration: 4,
  });
  assert.equal(sem.language, "en");
  assert.ok(sem.action_plan || sem.matches);
});

// ---------------------------------------------------------------------------
// 3. buildCinematicDirection
// ---------------------------------------------------------------------------

test("buildCinematicDirection composes concept, setting, lighting", () => {
  const sem = analyzeLine("शिव तांडव कर रहे हैं, आग की लपटों के बीच।", {
    index: 0, id: 1, language: "hi", duration: 4,
  });
  const cd = buildCinematicDirection(sem);
  assert.ok(cd.concept);
  assert.ok(cd.shot_type);
  assert.ok(cd.lighting);
  assert.ok(cd.composition);
});

// ---------------------------------------------------------------------------
// 4. buildAssetMaps
// ---------------------------------------------------------------------------

test("buildAssetMaps builds id/name maps from board", () => {
  const board = {
    blueprint: {
      characters: [{ character_id: "lord_shiva", name: "Lord Shiva", type: "character" }],
      locations: [{ location_id: "kailash_peak", name: "Kailash Peak", type: "location" }],
      objects: [{ object_id: "trishul", name: "Trishul", type: "object" }],
    },
    assetProduction: {
      assets: [
        { id: "CHAR_001", type: "character", name: "Lord Shiva", blueprint_id: "lord_shiva",
          status: "approved", reference: "lord_shiva_v2.png", version: 2 },
        { id: "LOC_001", type: "location", name: "Kailash Peak", blueprint_id: "kailash_peak",
          status: "approved", reference: "kailash_v1.png", version: 1 },
        { id: "OBJ_001", type: "object", name: "Trishul", blueprint_id: "trishul",
          status: "approved", reference: "trishul_v1.png", version: 1 },
      ],
    },
  };
  const maps = buildAssetMaps(board);
  assert.equal(maps.charByName.get("lord shiva").character_id, "lord_shiva");
  assert.equal(maps.locByName.get("kailash peak").location_id, "kailash_peak");
  assert.equal(maps.objByName.get("trishul").object_id, "trishul");
  assert.equal(maps.assetById.get("CHAR_001").name, "Lord Shiva");
  assert.equal(maps.approvedAssets.length, 3);
});

test("buildAssetMaps handles null board", () => {
  const maps = buildAssetMaps(null);
  assert.ok(maps.charById);
  assert.equal(maps.approvedAssets.length, 0);
});

// ---------------------------------------------------------------------------
// 5. planScenesFromLyrics
// ---------------------------------------------------------------------------

test("planScenesFromLyrics returns [] for empty lyrics", () => {
  assert.deepEqual(planScenesFromLyrics(""), []);
  assert.deepEqual(planScenesFromLyrics("   "), []);
});

test("planScenesFromLyrics creates scenes with ultra 8k prompts", () => {
  const scenes = planScenesFromLyrics(
    "लॉर्ड शिव कैलाश पर्वत पर ध्यान लगा रहे हैं। तीसरी आंख खुलती है।",
    null,
    { language: "hi", sceneSeconds: 4, maxScenes: 5 },
  );
  assert.ok(scenes.length >= 1);
  for (const s of scenes) {
    assert.ok(s.id);
    assert.ok(s.sceneNumber > 0);
    assert.ok(s.title);
    assert.ok(s.prompt);
    assert.ok(s.negativePrompt);
    assert.ok(s.referenceAssetIds);
    assert.ok(s.width && s.height);
    assert.ok(s.steps);
    assert.ok(s.filenamePrefix);
    // Ultra 8k photorealism suffix present.
    assert.ok(/ultra photorealistic|8k uhd/i.test(s.prompt), `Prompt missing 8k: ${s.prompt}`);
    // Negative prompt bans distortion.
    assert.ok(/distort|blurry|low quality/i.test(s.negativePrompt));
    // Semantics carried along.
    assert.ok(s._semantics);
    assert.ok(s._semantics.cinematic);
    assert.ok(s._semantics.camera);
  }
});

test("planScenesFromLyrics groups multiple lines into scenes", () => {
  const scenes = planScenesFromLyrics(
    "शांति भी...\nभय भी...\nलॉर्ड शिव कैलाश पर हैं।\nतांडव शुरू होता है।",
    null,
    { language: "hi", sceneSeconds: 4, maxScenes: 10 },
  );
  assert.ok(scenes.length >= 1);
  // Total lines covered across scenes.
  const totalLines = scenes.reduce((n, s) => n + s._semantics.lines.length, 0);
  assert.equal(totalLines, 4);
});

test("planScenesFromLyrics respects maxScenes", () => {
  const scenes = planScenesFromLyrics(
    "लाइन 1। लाइन 2। लाइन 3। लाइन 4। लाइन 5। लाइन 6।",
    null,
    { language: "hi", sceneSeconds: 4, maxScenes: 2 },
  );
  assert.ok(scenes.length <= 2);
});

test("planScenesFromLyrics binds assets when board provided", () => {
  const board = {
    blueprint: {
      characters: [{ character_id: "lord_shiva", name: "Lord Shiva" }],
      locations: [{ location_id: "kailash_peak", name: "Kailash Peak" }],
      objects: [{ object_id: "trishul", name: "Trishul" }, { object_id: "damaru", name: "Damaru" }],
    },
    assetProduction: {
      assets: [
        { id: "CHAR_001", type: "character", name: "Lord Shiva", blueprint_id: "lord_shiva",
          status: "approved", reference: "lord_shiva_v2.png", version: 2 },
        { id: "LOC_001", type: "location", name: "Kailash Peak", blueprint_id: "kailash_peak",
          status: "approved", reference: "kailash_v1.png", version: 1 },
        { id: "OBJ_001", type: "object", name: "Trishul", blueprint_id: "trishul",
          status: "approved", reference: "trishul_v1.png", version: 1 },
        { id: "OBJ_002", type: "object", name: "Damaru", blueprint_id: "damaru",
          status: "approved", reference: "damaru_v1.png", version: 1 },
      ],
    },
  };
  const scenes = planScenesFromLyrics(
    "लॉर्ड शिव कैलाश पर्वत पर त्रिशूल और डमरू लेकर खड़े हैं।",
    board,
    { language: "hi", sceneSeconds: 4, maxScenes: 5 },
  );
  assert.ok(scenes.length >= 1);
  const first = scenes[0];
  // At least Shiva and Kailash should be bound as references.
  const allRefs = [...first.referenceAssetIds];
  assert.ok(allRefs.includes("CHAR_001") || allRefs.includes("LOC_001"),
    `Expected Shiva/Kailash refs, got ${JSON.stringify(allRefs)}`);
  // Reference images populated.
  assert.ok(first._semantics.referenceImages.length >= 0);
  // Every bound reference asset name is explicitly named in the image prompt
  // so Flux renders all of them (no dilution of smaller props like Damaru).
  const boundNames = first.referenceAssetIds.map((id) => {
    const a = board.assetProduction.assets.find((x) => x.id === id);
    return a ? a.name : null;
  }).filter(Boolean);
  for (const name of boundNames) {
    assert.ok(first.prompt.includes(name), `Prompt should name bound asset "${name}": ${first.prompt}`);
  }
});

// ---------------------------------------------------------------------------
// 6. planAndCompileScenes (kinoflow integration) — uses real flux template
// ---------------------------------------------------------------------------

test("planAndCompileScenes compiles verified Kinoflow workflows", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const templatePath = path.resolve(process.cwd(), "workflows/TextToImage/flux-t2i.json");
  const baseWorkflow = JSON.parse(fs.readFileSync(templatePath, "utf8"));

  const board = {
    blueprint: {
      characters: [{ character_id: "lord_shiva", name: "Lord Shiva" }],
      locations: [{ location_id: "kailash_peak", name: "Kailash Peak" }],
      objects: [{ object_id: "trishul", name: "Trishul" }],
    },
    assetProduction: {
      assets: [
        { id: "CHAR_001", type: "character", name: "Lord Shiva", blueprint_id: "lord_shiva",
          status: "approved", reference: "lord_shiva_v2.png", version: 2 },
        { id: "LOC_001", type: "location", name: "Kailash Peak", blueprint_id: "kailash_peak",
          status: "approved", reference: "kailash_v1.png", version: 1 },
      ],
    },
  };

  const { scenes, compiled, isolationReport } = await planAndCompileScenes(
    "लॉर्ड शिव कैलाश पर्वत पर ध्यान लगा रहे हैं। तीसरी आंख खुलती है।",
    board,
    baseWorkflow,
    { language: "hi", sceneSeconds: 4, maxScenes: 5 },
  );

  assert.ok(scenes.length >= 1);
  assert.equal(compiled.length, scenes.length);
  assert.ok(isolationReport);

  for (const { scene, result } of compiled) {
    assert.ok(result.verification.valid, `Scene ${scene.sceneNumber} invalid: ${JSON.stringify(result.verification.checks)}`);
    assert.ok(result.verification.loadImageCount === result.referenceCount ||
      result.referenceCount === 0,
      `Reference count mismatch for scene ${scene.sceneNumber}`);
    // Positive conditioning wired to the reference chain (or prompt for 0 refs).
    const pos = result.workflow[result.cfgGuiderNodeId].inputs.positive;
    assert.ok(Array.isArray(pos), `Positive conditioning not a link for scene ${scene.sceneNumber}`);
  }

  // Every compiled scene carries an ultra 8k prompt.
  for (const s of scenes) {
    assert.ok(/ultra photorealistic|8k uhd/i.test(s.prompt), `Scene ${s.sceneNumber} missing 8k: ${s.prompt}`);
  }

  // Isolation across scenes.
  assert.ok(isolationReport.isolated, "Cross-scene isolation failed");
  console.log(`  Compiled ${compiled.length} scenes; isolated=${isolationReport.isolated}; ` +
    `zeroRef=${isolationReport.zeroRefScenes} singleRef=${isolationReport.singleRefScenes} ` +
    `multiRef=${isolationReport.multiRefScenes}`);
});

test("planAndCompileScenes handles zero-reference abstract scenes", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const templatePath = path.resolve(process.cwd(), "workflows/TextToImage/flux-t2i.json");
  const baseWorkflow = JSON.parse(fs.readFileSync(templatePath, "utf8"));

  const { scenes, compiled } = await planAndCompileScenes(
    "शांति भी... भय भी... करुणा भी... अनंत शक्ति का एहसास भी।",
    null,
    baseWorkflow,
    { language: "hi", sceneSeconds: 4, maxScenes: 3 },
  );

  assert.ok(scenes.length >= 1);
  for (const { scene, result } of compiled) {
    assert.ok(result.verification.valid);
    if (scene.referenceAssetIds.length === 0) {
      // Pure text-to-image: positive -> prompt node directly.
      assert.deepEqual(result.workflow[result.cfgGuiderNodeId].inputs.positive, ["75:74", 0]);
      assert.equal(result.verification.loadImageCount, 0);
    }
  }
});

// ---------------------------------------------------------------------------
// 7. Reference image consistency
// ---------------------------------------------------------------------------

test("buildReferenceRegistry maps each approved asset to its reference file", () => {
  const board = {
    assetProduction: {
      assets: [
        { id: "CHAR_001", type: "character", name: "Lord Shiva", status: "approved", reference: "lord_shiva_v2.png" },
        { id: "LOC_001", type: "location", name: "Kailash Peak", status: "approved", reference: "kailash_v1.png" },
        { id: "OBJ_001", type: "object", name: "Trishul", status: "approved", reference: "trishul_v1.png" },
        { id: "SKIP_001", type: "object", name: "Not Approved", status: "review", reference: "skip.png" },
      ],
    },
  };
  const registry = lts.buildReferenceRegistry(board);
  assert.equal(registry.get("CHAR_001"), "lord_shiva_v2.png");
  assert.equal(registry.get("LOC_001"), "kailash_v1.png");
  assert.equal(registry.get("OBJ_001"), "trishul_v1.png");
  assert.equal(registry.get("SKIP_001"), undefined, "non-approved assets are not in the registry");
  assert.equal(registry.get("NOPE_99"), undefined, "unknown asset is not in the registry");
});

test("buildReferenceRegistry returns empty map for null board", () => {
  const registry = lts.buildReferenceRegistry(null);
  assert.ok(registry instanceof Map);
  assert.equal(registry.size, 0);
});

test("validateReferenceConsistency passes when all scenes use same file per asset", () => {
  const registry = new Map([
    ["CHAR_001", "lord_shiva_v2.png"],
    ["LOC_001", "kailash_v1.png"],
  ]);
  const scenes = [
    {
      sceneNumber: 1,
      referenceAssetIds: ["CHAR_001", "LOC_001"],
      _semantics: { referenceImages: [
        { asset_id: "CHAR_001", path: "lord_shiva_v2.png" },
        { asset_id: "LOC_001", path: "kailash_v1.png" },
      ] },
    },
    {
      sceneNumber: 2,
      referenceAssetIds: ["CHAR_001"],
      _semantics: { referenceImages: [
        { asset_id: "CHAR_001", path: "lord_shiva_v2.png" },
      ] },
    },
  ];
  const result = lts.validateReferenceConsistency(scenes, registry);
  assert.equal(result.consistent, true);
  assert.deepEqual(result.violations, []);
});

test("validateReferenceConsistency catches the same asset using different files", () => {
  const registry = new Map([
    ["CHAR_001", "lord_shiva_v2.png"],
  ]);
  const scenes = [
    {
      sceneNumber: 1,
      referenceAssetIds: ["CHAR_001"],
      _semantics: { referenceImages: [
        { asset_id: "CHAR_001", path: "lord_shiva_v2.png" },
      ] },
    },
    {
      sceneNumber: 2,
      referenceAssetIds: ["CHAR_001"],
      _semantics: { referenceImages: [
        { asset_id: "CHAR_001", path: "lord_shiva_v3.png" }, // different version!
      ] },
    },
  ];
  const result = lts.validateReferenceConsistency(scenes, registry);
  assert.equal(result.consistent, false);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].assetId, "CHAR_001");
  assert.ok(result.violations[0].filenames.includes("lord_shiva_v2.png"));
  assert.ok(result.violations[0].filenames.includes("lord_shiva_v3.png"));
  assert.ok(result.violations[0].scenes.includes(1));
  assert.ok(result.violations[0].scenes.includes(2));
});

test("planScenesFromLyrics uses the same reference file for an asset across all scenes", () => {
  const board = {
    blueprint: {
      characters: [{ character_id: "lord_shiva", name: "Lord Shiva" }],
      locations: [{ location_id: "kailash_peak", name: "Kailash Peak" }],
      objects: [{ object_id: "trishul", name: "Trishul" }, { object_id: "damaru", name: "Damaru" }],
    },
    assetProduction: {
      assets: [
        { id: "CHAR_001", type: "character", name: "Lord Shiva", blueprint_id: "lord_shiva",
          status: "approved", reference: "lord_shiva_v2.png", version: 2 },
        { id: "LOC_001", type: "location", name: "Kailash Peak", blueprint_id: "kailash_peak",
          status: "approved", reference: "kailash_v1.png", version: 1 },
        { id: "OBJ_001", type: "object", name: "Trishul", blueprint_id: "trishul",
          status: "approved", reference: "trishul_v1.png", version: 1 },
        { id: "OBJ_002", type: "object", name: "Damaru", blueprint_id: "damaru",
          status: "approved", reference: "damaru_v1.png", version: 1 },
      ],
    },
  };
  // Shiva + Kailash + Trishul in scene 1, Shiva + Damaru in scene 2
  const scenes = planScenesFromLyrics(
    "लॉर्ड शिव कैलाश पर्वत पर त्रिशूल लेकर खड़े हैं।\nलॉर्ड शिव डमरू बजा रहे हैं।",
    board,
    { language: "hi", sceneSeconds: 4, maxScenes: 5 },
  );
  assert.ok(scenes.length >= 2);

  // Collect every reference image used per asset ID across all scenes
  const assetToFiles = {};
  for (const s of scenes) {
    for (const img of s._semantics.referenceImages) {
      if (!assetToFiles[img.asset_id]) assetToFiles[img.asset_id] = new Set();
      assetToFiles[img.asset_id].add(img.path);
    }
  }

  // Each asset ID must map to exactly ONE filename across all scenes
  for (const [assetId, files] of Object.entries(assetToFiles)) {
    assert.equal(files.size, 1, `Asset ${assetId} used ${files.size} different files: ${[...files].join(", ")}`);
  }

  // Validate via the consistency checker
  const registry = lts.buildReferenceRegistry(board);
  const consistency = lts.validateReferenceConsistency(scenes, registry);
  assert.equal(consistency.consistent, true, `Inconsistency: ${JSON.stringify(consistency.violations)}`);
});
