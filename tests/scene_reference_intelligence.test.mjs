// Scene-level Reference Intelligence (pure) + its two seams in the existing
// pipeline (approvedReferencePlan fallback, boardToScenario override pass-through).
import test from "node:test";
import assert from "node:assert/strict";

import {
  selectSceneReferences, approvedReferencesForGeneration, auditSequenceReferences,
  classifyAsset, hasWord, analyzeSceneContent, normalizeReferenceOverrides,
  REFERENCE_STATUS, RELEVANCE,
} from "../lib/scene_reference_intelligence.mjs";
import { approvedReferencePlan } from "../lib/asset_endpoints.mjs";
import { boardToScenario } from "../lib/director.mjs";
import { readFileSync } from "node:fs";
const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

// The user's real board: approved masters for the Mahadev narration.
const asset = (id, type, name, extra = {}) => ({
  id, type, name, status: "approved", version: 1, reference: `${id}/reference.png`,
  prompt: `${name} master reference`, blueprint_id: id.toLowerCase(), ...extra,
});
const LIBRARY = [
  asset("CHAR_001", "character", "Lord Shiva", { reference_id: "SHIV_02", version: 2 }),
  asset("LOC_001", "location", "Mount Kailash", { reference_id: "KAIL_01" }),
  asset("OBJ_001", "object", "Trishul", { reference_id: "TRIS_01" }),
  asset("OBJ_002", "object", "Crescent Moon", { reference_id: "CRES_02", version: 2 }),
  asset("CRT_001", "creature", "Vasuki", { reference_id: "VASU_04", version: 4 }),
  asset("CRT_002", "creature", "Nandi Vahana", { reference_id: "NAND_01" }),
  asset("OBJ_003", "object", "Damru", { reference_id: "DAMR_01" }),
  asset("CHAR_002", "character", "Maa Parvati", { reference_id: "PARV_01" }),
  // Rendered but NOT approved: must never be selected.
  asset("OBJ_009", "object", "Golden Crown", { reference_id: "CROW_01", status: "review" }),
];

const ids = (rows) => rows.map((r) => r.reference_id);
const byId = (sel, refId) => sel.references.find((r) => r.reference_id === refId);

// The exact frame the user reported (Beat 26 / scene 12).
const THIRD_EYE_CLOSEUP = {
  scene_number: 12,
  title: "The Third Eye",
  image_prompt: "Action: Lord Shiva's eyes are shown, focusing specifically on the third eye.; Emotion: Reverent; Expression: Serene, Wise; Body language: Stillness, Meditative Pose; Setting: High peaks of Mount Kailash with cosmic background.; Lighting: Soft, diffuse light deepening slowly.; Close-Up, Eye Level, Static",
  characters: ["CHAR_001"],
  location: "LOC_001",
  objects: ["OBJ_001", "OBJ_002"],
  asset_refs: { characters: ["SHIV_02", "VASU_04"], locations: ["KAIL_01"], objects: ["TRIS_01", "CRES_02"] },
};

test("asset categories follow what the asset IS, not the scene", () => {
  assert.equal(classifyAsset(LIBRARY[0]), "character_identity");
  assert.equal(classifyAsset(LIBRARY[1]), "locations_environments");
  assert.equal(classifyAsset(LIBRARY[2]), "weapons_props");
  assert.equal(classifyAsset(LIBRARY[4]), "animals_creatures");
  assert.equal(classifyAsset(LIBRARY[5]), "animals_creatures");
  assert.equal(classifyAsset({ type: "character", name: "Shiva Third Eye", prompt: "eye close-up" }), "facial_features");
  assert.equal(classifyAsset({ type: "object", name: "Tiger Skin", prompt: "vyaghracharm" }), "costume_ornaments");
});

test("keyword matching respects word boundaries", () => {
  assert.ok(hasWord("sacred ash on his body", "ash"));
  assert.ok(!hasWord("a flash of light", "ash"));
  assert.ok(!hasWord("the kingdom of Anga", "nag"));
  assert.ok(hasWord("Nagarjuna", "nagarjuna"));
  assert.ok(hasWord("his eyes", "eye"), "singular keyword matches the plural");
  assert.ok(hasWord("snowy peaks", "peak"));
  assert.ok(hasWord("Close-Up shot", "close-up"));
  assert.ok(hasWord("the damru sounds", "Damru"), "matching is case-insensitive");
  assert.ok(!hasWord("stillness", "still"), "no partial match inside a longer word");
});

test("a close-up of the third eye gets Shiva only — never Trishul, Vasuki or Crescent Moon", () => {
  const sel = selectSceneReferences(THIRD_EYE_CLOSEUP, LIBRARY);
  assert.deepEqual(ids(sel.required), ["SHIV_02"]);
  assert.equal(byId(sel, "VASU_04").status, REFERENCE_STATUS.REJECTED);
  assert.equal(byId(sel, "TRIS_01").status, REFERENCE_STATUS.REJECTED);
  assert.equal(byId(sel, "CRES_02").status, REFERENCE_STATUS.REJECTED);
  // The setting is a named backdrop: available, but not forced into a face shot.
  assert.equal(byId(sel, "KAIL_01").status, REFERENCE_STATUS.OPTIONAL);
  assert.deepEqual(ids(approvedReferencesForGeneration(sel)), ["SHIV_02"]);
  assert.equal(sel.validation.valid, true);
});

test("every audit row records the required relevance fields", () => {
  const sel = selectSceneReferences(THIRD_EYE_CLOSEUP, LIBRARY);
  for (const row of sel.references) {
    for (const key of ["asset_id", "asset_name", "category", "category_label", "scene_id", "expected_contribution", "reason", "relevance_score", "status"]) {
      assert.ok(row[key] !== undefined && row[key] !== "", `${row.reference_id} is missing ${key}`);
    }
    assert.ok(Object.values(REFERENCE_STATUS).includes(row.status));
    assert.ok(row.relevance_score >= 0 && row.relevance_score <= 100);
  }
  assert.equal(sel.scene_id, "scene_12");
  assert.equal(sel.image_prompt, THIRD_EYE_CLOSEUP.image_prompt);
  assert.match(byId(sel, "TRIS_01").reason, /Nothing in this frame shows Trishul/);
});

test("ZERO references: an abstract, identity-free frame binds nothing", () => {
  const abstract = {
    scene_number: 1, title: "Before creation",
    image_prompt: "Swirling galaxies and cosmic darkness before time began. Wide Shot.",
    asset_refs: { characters: [], locations: [], objects: [] },
  };
  const sel = selectSceneReferences(abstract, LIBRARY);
  assert.equal(sel.references.length, 0);
  assert.deepEqual(approvedReferencesForGeneration(sel), []);
  const free = selectSceneReferences({ ...abstract, identity_free: true, characters: ["CHAR_001"] }, LIBRARY);
  assert.deepEqual(free.references, []);
});

test("ONE reference: Nandi alone does not drag in his master's props", () => {
  const sel = selectSceneReferences({
    scene_number: 20, title: "The devoted vahana",
    image_prompt: "Nandi sits calmly, gazing toward his master. Medium Shot.",
    characters: ["CHAR_001", "CRT_002"], location: "LOC_001", objects: ["OBJ_001"],
    asset_refs: { characters: ["SHIV_02", "NAND_01"], locations: ["KAIL_01"], objects: ["TRIS_01"] },
  }, LIBRARY);
  assert.deepEqual(ids(sel.required), ["NAND_01"]);
  assert.deepEqual(approvedReferencesForGeneration(sel).map((r) => r.reference_id), ["NAND_01"]);
  // "his master" implies Shiva is nearby but the frame shows only the bull:
  // related to the scene's world (OPTIONAL) yet NOT sent to image generation.
  assert.equal(byId(sel, "SHIV_02").status, "OPTIONAL");
  assert.equal(byId(sel, "TRIS_01").status, "REJECTED");
  assert.equal(byId(sel, "KAIL_01").status, "REJECTED");
});

test("TWO references: Shiva seated on Kailash", () => {
  const sel = selectSceneReferences({
    scene_number: 3, title: "Kailash",
    image_prompt: "Lord Shiva sits in meditation on the snowy summit of Mount Kailash. Wide Shot.",
    asset_refs: { characters: ["SHIV_02"], locations: ["KAIL_01"] },
  }, LIBRARY);
  assert.deepEqual(ids(sel.required), ["SHIV_02", "KAIL_01"]);
  assert.equal(sel.validation.valid, true);
});

test("FIVE OR MORE references: a wide reveal shows every named element", () => {
  const sel = selectSceneReferences({
    scene_number: 14, title: "Mahadev in full form",
    image_prompt: "Lord Shiva stands on the summit of Mount Kailash holding the Trishul and the Damru, Vasuki coiled around his neck, the Crescent Moon in his jata, Nandi seated beside him, Maa Parvati at his side. Wide Shot.",
    asset_refs: {
      characters: ["SHIV_02", "PARV_01", "VASU_04", "NAND_01"], locations: ["KAIL_01"],
      objects: ["TRIS_01", "DAMR_01", "CRES_02", "CROW_01"], // CROW_01 is only "review"
    },
  }, LIBRARY);
  assert.deepEqual(ids(sel.required), ["SHIV_02", "PARV_01", "VASU_04", "NAND_01", "KAIL_01", "TRIS_01", "DAMR_01", "CRES_02"]);
  assert.ok(!ids(sel.references).includes("CROW_01"), "an unapproved asset is never a candidate");
  assert.deepEqual(approvedReferencesForGeneration(sel).map((r) => r.reference_id), ids(sel.required));
  // Many anchors in one frame is a real dilution risk — reported, never hidden.
  assert.ok(sel.validation.issues.some((i) => i.code === "TOO_MANY_REQUIRED_REFERENCES"));
});

test("an object is included only when it is actually visible", () => {
  const hidden = selectSceneReferences({
    scene_number: 5, title: "Silent peak",
    image_prompt: "Lord Shiva meditates in stillness. Medium Shot.",
    asset_refs: { characters: ["SHIV_02"], objects: ["TRIS_01", "DAMR_01"] },
  }, LIBRARY);
  assert.deepEqual(ids(hidden.required), ["SHIV_02"]);
  assert.equal(byId(hidden, "TRIS_01").status, "REJECTED");
  const shown = selectSceneReferences({
    scene_number: 6, title: "The damru",
    image_prompt: "Lord Shiva raises the Damru and strikes the rhythm of creation. Medium Shot.",
    asset_refs: { characters: ["SHIV_02"], objects: ["TRIS_01", "DAMR_01"] },
  }, LIBRARY);
  assert.deepEqual(ids(shown.required), ["SHIV_02", "DAMR_01"]);
  assert.equal(byId(shown, "TRIS_01").status, "REJECTED");
});

test("the video prompt never introduces a reference on its own", () => {
  const sel = selectSceneReferences({
    scene_number: 7, title: "Stillness",
    image_prompt: "Lord Shiva sits in silence. Medium Shot.",
    video_prompt: "Animate: The Trishul gleams as Vasuki stirs and the Crescent Moon rises.",
    motion: "The Trishul gleams as Vasuki stirs",
    asset_refs: { characters: ["SHIV_02"], objects: ["TRIS_01", "CRES_02"] },
  }, LIBRARY);
  assert.deepEqual(ids(approvedReferencesForGeneration(sel)), ["SHIV_02"]);
  assert.equal(analyzeSceneContent({ image_prompt: "a peak", motion: "vasuki" }).depictsAnimal, false);
});

test("reference selection never edits the scene's action, camera or prompt", () => {
  const scene = structuredClone(THIRD_EYE_CLOSEUP);
  const before = JSON.stringify(scene);
  selectSceneReferences(scene, LIBRARY);
  assert.equal(JSON.stringify(scene), before);
});

test("character identity survives when every optional reference is excluded", () => {
  // No name, no face word — just a staged person. The planner bound the cast.
  const sel = selectSceneReferences({
    scene_number: 9, title: "In meditation",
    image_prompt: "He sits in meditation as the light deepens. Medium Shot.",
    asset_refs: { characters: ["SHIV_02"], objects: ["TRIS_01"] },
  }, LIBRARY);
  assert.deepEqual(ids(approvedReferencesForGeneration(sel)), ["SHIV_02"]);
  assert.equal(byId(sel, "TRIS_01").status, "REJECTED");
});

test("a character frame with no character reference is reported", () => {
  const sel = selectSceneReferences({
    scene_number: 10, title: "Face in the dark",
    image_prompt: "Lord Shiva's face emerges from darkness. Close-Up.",
    asset_refs: { objects: ["TRIS_01"] },
  }, LIBRARY);
  assert.equal(sel.validation.valid, false);
  assert.ok(sel.validation.issues.some((i) => i.code === "NO_CHARACTER_REFERENCE_FOR_CHARACTER_SCENE"));
});

test("manual override: approve an optional reference, remove a required one", () => {
  const base = selectSceneReferences(THIRD_EYE_CLOSEUP, LIBRARY);
  assert.equal(byId(base, "KAIL_01").status, "OPTIONAL");

  const approved = selectSceneReferences(THIRD_EYE_CLOSEUP, LIBRARY, { approved: ["LOC_001"] });
  assert.equal(byId(approved, "KAIL_01").status, "REQUIRED");
  assert.equal(byId(approved, "KAIL_01").user_decision, "approved");
  assert.deepEqual(ids(approvedReferencesForGeneration(approved)), ["SHIV_02", "KAIL_01"]);

  const removed = selectSceneReferences(THIRD_EYE_CLOSEUP, LIBRARY, { removed: ["CHAR_001"] });
  assert.equal(byId(removed, "SHIV_02").status, "REJECTED");
  assert.deepEqual(approvedReferencesForGeneration(removed), []);
  // Honest report: the user chose to drop the only identity anchor.
  assert.ok(removed.validation.issues.some((i) => i.code === "NO_CHARACTER_REFERENCE_FOR_CHARACTER_SCENE"));
});

test("the user may force a prop into a close-up and the audit says so", () => {
  const forced = selectSceneReferences(THIRD_EYE_CLOSEUP, LIBRARY, { approved: ["OBJ_001"] });
  assert.equal(byId(forced, "TRIS_01").status, "REQUIRED");
  assert.equal(forced.validation.valid, false);
  assert.ok(forced.validation.issues.some((i) => i.code === "CLOSEUP_IRRELEVANT_REFERENCE" && i.asset_id === "OBJ_001"));
});

test("overrides stored on the scene are honoured and 'removed' wins over 'approved'", () => {
  const scene = { ...THIRD_EYE_CLOSEUP, reference_overrides: { approved: ["OBJ_002", "LOC_001"], removed: ["OBJ_002"] } };
  const sel = selectSceneReferences(scene, LIBRARY);
  assert.equal(byId(sel, "CRES_02").status, "REJECTED");
  assert.equal(byId(sel, "CRES_02").user_decision, "removed");
  assert.equal(byId(sel, "KAIL_01").status, "REQUIRED");
  const n = normalizeReferenceOverrides({ approved: ["a", "b"], removed: ["b"], extra: 1 });
  assert.deepEqual([...n.approved], ["a"]);
  assert.deepEqual([...n.removed], ["b"]);
});

test("an empty asset_refs category falls back to its bible slot, then relevance decides", () => {
  // The planner listed the trident explicitly and left the other slots empty.
  // The board's own binding rule (resolvedRefs) fills an empty category from
  // the bible slot — so Shiva and Kailash become CANDIDATES, and the frame
  // text (a trident against a storm, no person) rejects both.
  const sel = selectSceneReferences({
    scene_number: 15, title: "Only the trident",
    image_prompt: "The Trishul stands upright against the storm. Wide Shot.",
    characters: ["CHAR_001"], location: "LOC_001", objects: ["OBJ_001"],
    asset_refs: { characters: [], locations: [], objects: ["TRIS_01"] },
  }, LIBRARY);
  assert.deepEqual(ids(sel.references), ["TRIS_01", "SHIV_02", "KAIL_01"]);
  assert.deepEqual(ids(approvedReferencesForGeneration(sel)), ["TRIS_01"]);
  assert.equal(byId(sel, "SHIV_02").status, "REJECTED");
  assert.equal(byId(sel, "KAIL_01").status, "REJECTED");
});

test("scenes are audited independently — no leakage between scenes", () => {
  const board = auditSequenceReferences([
    { ...THIRD_EYE_CLOSEUP, reference_overrides: { approved: ["OBJ_001"] } },
    { scene_number: 13, title: "The vahana", image_prompt: "Nandi gazes at his master. Medium Shot.", asset_refs: { characters: ["NAND_01"] } },
    { scene_number: 16, title: "Cosmos", image_prompt: "Swirling galaxies. Wide Shot.", asset_refs: {} },
  ], LIBRARY);
  assert.equal(board.total_scenes, 3);
  assert.deepEqual(ids(board.scenes[0].required), ["SHIV_02", "TRIS_01"]);
  assert.deepEqual(ids(board.scenes[1].required), ["NAND_01"]);
  assert.deepEqual(board.scenes[2].references, []);
  assert.equal(board.scenes[0].overrides.approved.length, 1);
  assert.equal(board.scenes[1].overrides.approved.length, 0);
  assert.deepEqual(board.reference_counts, { 2: 1, 1: 1, 0: 1 });
});

// ---------------------------------------------------------------------------
// Seam 1 — approvedReferencePlan (run-time re-resolution) must not UNION the
// bible slots with an explicit asset_refs list (the original over-attachment).
// ---------------------------------------------------------------------------

test("approvedReferencePlan uses bible ids only as a fallback per category", () => {
  const beats = [
    // Explicit characters win: the second bible character (PARV_01) must NOT
    // be unioned in. Empty location/object slots fall back to the bible slots,
    // exactly like resolvedRefs() does at approve time.
    { asset_refs: { characters: ["SHIV_02"], locations: [], objects: [] }, characters: ["CHAR_001", "CHAR_002"], location: "LOC_001", objects: ["OBJ_001"] },
    { asset_refs: { characters: ["SHIV_02"], locations: ["KAIL_01"], objects: [] }, characters: ["CHAR_002"], location: "LOC_001", objects: [] },
    { identity_free: true, characters: ["CHAR_001"] },
  ];
  const plan = approvedReferencePlan(beats, LIBRARY);
  assert.deepEqual(plan[0].map((r) => r.reference_id), ["SHIV_02", "KAIL_01", "TRIS_01"]);
  assert.deepEqual(plan[1].map((r) => r.reference_id), ["SHIV_02", "KAIL_01"]);
  assert.equal(plan[2], null);
});

// ---------------------------------------------------------------------------
// Seam 2 — boardToScenario carries the user's reference decisions to the beat.
// ---------------------------------------------------------------------------

test("boardToScenario passes scene reference overrides through to the beat", () => {
  const board = {
    id: "DIRECTOR_003",
    input: { title: "Mahadev", sceneSeconds: 3 },
    blueprint: {
      characters: [{ character_id: "CHAR_001", name: "Lord Shiva", role: "main", visual_identity_prompt: "ash-covered ascetic" }],
      locations: [{ location_id: "LOC_001", name: "Mount Kailash", visual_identity_prompt: "snowy sacred peak" }],
      objects: [{ object_id: "OBJ_001", name: "Trishul", visual_identity_prompt: "three-pronged trident" }],
      creatures: [{ creature_id: "CRT_001", name: "Vasuki", visual_identity_prompt: "vast serpent" }],
    },
    assetProduction: { status: "approved", assets: LIBRARY, jobs: [] },
    scenes: [{ scene_number: 1, title: "The eye", image_prompt: "Lord Shiva's third eye. Close-Up.", duration_seconds: 3,
      characters: ["CHAR_001"], location: "LOC_001", objects: ["OBJ_001"],
      asset_refs: { characters: ["SHIV_02"], locations: ["KAIL_01"], objects: ["TRIS_01"] },
      reference_overrides: { approved: ["LOC_001"], removed: ["OBJ_001"] } }],
  };
  const cfg = boardToScenario(board, { preservePrompts: true });
  const beat = cfg.sequence[0];
  assert.deepEqual(beat.reference_overrides, { approved: ["LOC_001"], removed: ["OBJ_001"] });
  assert.deepEqual(beat.asset_refs.characters, ["SHIV_02"]);
  // A board without overrides keeps the legacy beat shape (no empty field).
  const legacy = boardToScenario({ ...board, scenes: [{ ...board.scenes[0], reference_overrides: undefined }] }, { preservePrompts: true });
  assert.equal("reference_overrides" in legacy.sequence[0], false);
});

// ---------------------------------------------------------------------------
// Seam 3 — the server wires the audit into approve AND every generate run,
// and exposes the audit + manual decision routes (source-pinned, the way this
// repo pins its other server-local wiring).
// ---------------------------------------------------------------------------

test("the server audits references at approve time and before every generate run", () => {
  const srv = read("frontend/server.mjs");
  const start = srv.indexOf("function applySceneReferenceIntelligence");
  const end = srv.indexOf("function refreshDirectorRunReferences");
  const helper = srv.slice(start, end);
  assert.ok(start >= 0 && end > start, "the shared per-beat audit helper exists");
  assert.ok(helper.includes('row.status === "REQUIRED"'), "only REQUIRED references are kept");
  assert.ok(helper.includes("beat.reference_audit ="), "the audit is stored on the beat for reproducibility");
  assert.ok(helper.includes("beat.reference_overrides"), "the user's stored decision is honoured");
  assert.ok(!helper.includes("files[0]"), "a rejected reference is never re-added as a fallback anchor");
  // Approve: the approved masters are handed to the audit.
  assert.ok(srv.includes("}), generationBoard.assetProduction?.assets || null);"), "approve passes the approved masters");
  // Run time: binding first (pure plan), then the relevance audit.
  const refresh = srv.slice(srv.indexOf("function refreshDirectorRunReferences"), srv.indexOf("async function directorAssetPumpJobs"));
  const bind = refresh.indexOf("approvedReferencePlan(next.sequence, versioned.assets)");
  const audit = refresh.indexOf("applySceneReferenceIntelligence(beat, i, versioned.assets)");
  assert.ok(bind >= 0 && audit > bind, "the audit runs AFTER the binding plan");
  assert.ok(!refresh.includes("image_prompt"), "prompts are never touched by the refresh");
});

test("the server exposes the reference audit and the manual decision routes", () => {
  const srv = read("frontend/server.mjs");
  assert.ok(srv.includes('reference-audit$/) && req.method === "GET"'), "board audit route");
  assert.ok(srv.includes('scenes\\/\\d+\\/references$/) && req.method === "PUT"'), "board scene decision route");
  assert.ok(srv.includes('p.endsWith("/references") && req.method === "PUT"'), "migrated project beat decision route");
  // Every decision is validated against the board's approved masters.
  assert.equal((srv.match(/not an approved master/g) || []).length >= 2, true);
  // The runner anchors a keyframe ONLY on the filtered list.
  const seq = read("lib/sequence.mjs");
  assert.ok(seq.includes("seq[i].reference_images"), "the sequence runner reads the per-beat reference list");
  assert.ok(seq.includes("seq[i].reference_image_path"), "and the single preferred anchor path");
});

test("relevance thresholds are stable", () => {
  assert.equal(RELEVANCE.REQUIRED, 40);
  assert.equal(RELEVANCE.OPTIONAL, 15);
});

test("manual selection: approve an approved master the planner never bound to the scene", () => {
  // Scene 3 binds only Shiva + Kailash; the user adds the Damru by hand.
  const scene = {
    scene_number: 3, title: "Kailash",
    image_prompt: "Lord Shiva sits in meditation on the snowy summit of Mount Kailash. Wide Shot.",
    asset_refs: { characters: ["SHIV_02"], locations: ["KAIL_01"] },
  };
  const sel = selectSceneReferences(scene, LIBRARY, { approved: ["OBJ_003"] });
  assert.deepEqual(ids(approvedReferencesForGeneration(sel)), ["SHIV_02", "KAIL_01", "DAMR_01"]);
  assert.equal(byId(sel, "DAMR_01").user_decision, "approved");
  // "Replace": approve the new master and remove the old one in one decision.
  const swapped = selectSceneReferences(scene, LIBRARY, { approved: ["CRT_002"], removed: ["CHAR_001"] });
  assert.deepEqual(ids(approvedReferencesForGeneration(swapped)), ["KAIL_01", "NAND_01"]);
  // An id that is not an approved master on this board is simply ignored.
  const ghost = selectSceneReferences(scene, LIBRARY, { approved: ["OBJ_009", "NOPE_01"] });
  assert.ok(!ids(ghost.references).includes("CROW_01"));
  assert.equal(ghost.references.length, 2);
});

test("a Hindi image prompt is analysed too (Devanagari lexicon)", () => {
  const sel = selectSceneReferences({
    scene_number: 12, title: "तीसरा नेत्र",
    image_prompt: "क्रिया: भगवान शिव की आंखें दिखाई जाती हैं, विशेष रूप से तीसरी आंख।; भाव: शांत; परिवेश: कैलाश पर्वत की बर्फीली चोटियाँ।; Close-Up",
    asset_refs: { characters: ["SHIV_02", "VASU_04"], locations: ["KAIL_01"], objects: ["TRIS_01", "CRES_02"] },
  }, LIBRARY);
  assert.equal(sel.analysis_confidence, "high");
  assert.deepEqual(ids(sel.required), ["SHIV_02"]);
  assert.equal(byId(sel, "TRIS_01").status, "REJECTED");
  assert.equal(byId(sel, "VASU_04").status, "REJECTED");
  const wide = selectSceneReferences({
    scene_number: 13, title: "पूर्ण रूप",
    image_prompt: "भगवान शिव कैलाश पर्वत पर त्रिशूल और डमरू लेकर खड़े हैं, नंदी उनके पास बैठे हैं। Wide Shot",
    asset_refs: { characters: ["SHIV_02", "NAND_01"], locations: ["KAIL_01"], objects: ["TRIS_01", "DAMR_01"] },
  }, LIBRARY);
  assert.deepEqual(ids(wide.required), ["SHIV_02", "NAND_01", "KAIL_01", "TRIS_01", "DAMR_01"]);
});

test("reject only on evidence: text the analyzer cannot read keeps the planned references", () => {
  // A language outside the lexicon: there is no proof any binding is wrong.
  const sel = selectSceneReferences({
    scene_number: 18, title: "மூன்றாம் கண்",
    image_prompt: "சிவனின் மூன்றாவது கண் நெருக்கமான காட்சி. மலை மீது அமைதி.",
    asset_refs: { characters: ["SHIV_02"], objects: ["TRIS_01"] },
  }, LIBRARY);
  assert.equal(sel.analysis_confidence, "none");
  assert.deepEqual(ids(sel.required), ["SHIV_02", "TRIS_01"]);
  assert.match(byId(sel, "TRIS_01").reason, /could not be analysed/);
  // A frame description too sparse to judge is treated the same way.
  const sparse = selectSceneReferences({ scene_number: 19, image_prompt: "Sky.", asset_refs: { characters: ["SHIV_02"] } }, LIBRARY);
  assert.equal(sparse.analysis_confidence, "none");
  assert.deepEqual(ids(sparse.required), ["SHIV_02"]);
});
