import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  blueprintAssetSignature,
  buildAssetReferenceMap,
  buildBoardAssetState,
  buildVisualStyleGuide,
  assetVersionId,
  extractAssetsFromBlueprint,
  findDuplicateAssets,
  validateAssetContinuity,
} from "../lib/asset_service.mjs";
import {
  approveAssets,
  approvedReferencePlan,
  assetStateForBoard,
  getBoardAssetState,
  isValidAssetId,
  resolveSceneAssetRefs,
  skipAssets,
} from "../lib/asset_endpoints.mjs";
import { buildScenesPrompt } from "../lib/director.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const blueprint = () => ({
  characters: [{
    character_id: "minku", name: "Minku", description: "a small rabbit",
    visual_identity_prompt: "small brown rabbit, grey ears, green scarf",
  }],
  locations: [{
    location_id: "forest", name: "Forest", description: "a green forest",
    visual_identity_prompt: "sunlit green forest, tall trees",
  }],
  objects: [{
    object_id: "basket", name: "Basket", description: "a wicker basket",
    visual_identity_prompt: "small round wicker basket",
  }],
});

test("blueprint assets get stable ids and the saved identity prompt", () => {
  const assets = extractAssetsFromBlueprint(blueprint());
  assert.deepEqual(assets.map((a) => a.id), ["CHAR_001", "LOC_001", "OBJ_001"]);
  assert.equal(assets[0].prompt, "small brown rabbit, grey ears, green scarf");
  assert.equal(assets[0].status, "pending");
  assert.ok(assets.every((a) => a.reference === null && a.version === 0));
});

test("asset reference IDs use the name stem and image version", () => {
  assert.equal(assetVersionId({ name: "Lord Shiva", blueprint_id: "shiv", version: 1 }), "SHIV_01");
  assert.equal(assetVersionId({ name: "मां पार्वती", blueprint_id: "parvati", version: 2 }), "PARV_02");
  assert.equal(assetVersionId({ name: "Trishul", blueprint_id: "trishul", version: 3 }), "TRIS_03");
});

test("a blueprint with no identity text is flagged, never auto-filled", () => {
  const bp = blueprint();
  bp.characters[0].visual_identity_prompt = "";
  bp.characters[0].description = "";
  const assets = extractAssetsFromBlueprint(bp);
  assert.equal(assets[0].status, "no-prompt");
  assert.equal(assets[0].prompt, "");
});

test("rebuilding the same bible keeps a rendered-but-unapproved still", () => {
  const first = buildBoardAssetState(blueprint());
  first.assets[0] = { ...first.assets[0], status: "review", reference: "b/characters/CHAR_001/reference.png", version: 1 };
  const again = buildBoardAssetState(blueprint(), first);
  assert.equal(again.sourceSignature, first.sourceSignature);
  assert.equal(again.assets[0].status, "review");
  assert.equal(again.assets[0].reference, "b/characters/CHAR_001/reference.png");
  assert.equal(again.assets[0].version, 1);
});

test("a changed blueprint can be rebuilt without losing approved masters", () => {
  const state = buildBoardAssetState(blueprint());
  state.assets[0] = { ...state.assets[0], status: "approved", reference: "x.png", approvedAt: "now" };
  const bp = blueprint();
  bp.locations[0].name = "Dark Forest";
  const rebuilt = buildBoardAssetState(bp, state);
  assert.notEqual(rebuilt.sourceSignature, state.sourceSignature);
  assert.equal(rebuilt.assets[0].status, "approved");
  assert.equal(rebuilt.assets[1].status, "pending");
  assert.equal(rebuilt.status, "idle"); // the changed bible needs a fresh approval pass
});

test("approve only locks rendered stills; skip is an honest explicit bypass", () => {
  const state = buildBoardAssetState(blueprint());
  state.assets.forEach((a, i) => {
    state.assets[i] = { ...a, status: "review", reference: `${a.id}.png` };
  });
  const partial = approveAssets(state, ["CHAR_001"]);
  assert.equal(partial.changed, 1);
  assert.equal(partial.state.assets[0].status, "approved");
  assert.equal(partial.state.status, "idle");
  const all = approveAssets(state);
  assert.equal(all.state.status, "approved");
  const skipped = skipAssets(state);
  assert.equal(skipped.status, "approved");
  assert.equal(skipped.skipped, true);
  assert.ok(skipped.assets.every((a) => a.status === "skipped"));
});

test("approval pins the version the user approved — never a newer regeneration", () => {
  const state = buildBoardAssetState(blueprint());
  state.assets[0] = {
    ...state.assets[0],
    status: "review",
    reference: "b/characters/CHAR_001/reference_v3.png",
    version: 3,
  };
  // A pin re-points the asset to the EXACT approved render before locking.
  const pinned = approveAssets(state, ["CHAR_001"], {
    CHAR_001: { reference: "b/characters/CHAR_001/reference_v1.png", version: 1 },
  });
  assert.equal(pinned.state.assets[0].status, "approved");
  assert.equal(pinned.state.assets[0].reference, "b/characters/CHAR_001/reference_v1.png");
  assert.equal(pinned.state.assets[0].version, 1);
  // Without a pin the asset's current render is approved (unchanged default).
  const unpinned = approveAssets(state, ["CHAR_001"]);
  assert.equal(unpinned.state.assets[0].reference, "b/characters/CHAR_001/reference_v3.png");
  assert.equal(unpinned.state.assets[0].version, 3);
  // A pin for an unknown id is ignored, never invented.
  const ignored = approveAssets(state, ["CHAR_001"], { CHAR_999: { reference: "x.png", version: 2 } });
  assert.equal(ignored.state.assets[0].version, 3);
});

test("an approved asset can be re-pointed to another render at any time", () => {
  const state = buildBoardAssetState(blueprint());
  state.assets[0] = {
    ...state.assets[0],
    status: "approved",
    reference: "b/characters/CHAR_001/reference_v1.png",
    version: 1,
    approvedAt: "t0",
  };
  const repointed = approveAssets(state, ["CHAR_001"], {
    CHAR_001: { reference: "b/characters/CHAR_001/reference_v3.png", version: 3 },
  });
  assert.equal(repointed.state.assets[0].status, "approved");
  assert.equal(repointed.state.assets[0].reference, "b/characters/CHAR_001/reference_v3.png");
  assert.equal(repointed.state.assets[0].version, 3);
  assert.notEqual(repointed.state.assets[0].approvedAt, "t0");
  assert.equal(repointed.changed, 1);
  // A pin on a pending (never rendered) asset is refused — nothing invented.
  const refused = approveAssets(state, ["LOC_001"], {
    LOC_001: { reference: "b/locations/LOC_001/reference_v1.png", version: 1 },
  });
  assert.equal(refused.state.assets[1].status, "pending");
  assert.equal(refused.state.assets[1].reference, null);
  assert.equal(refused.changed, 0);
});

test("generation runs re-resolve per-beat references from the CURRENT approved masters", () => {
  const versioned = [{
    id: "CHAR_001", type: "character", blueprint_id: "shiv", name: "Lord Shiva",
    status: "approved", reference: "b1/characters/CHAR_001/shiva_v2.png",
    version: 2, reference_id: "SHIV_02",
    image_versions: [
      { version: 1, reference_id: "SHIV_01", reference: "b1/characters/CHAR_001/shiva_v1.png" },
      { version: 2, reference_id: "SHIV_02", reference: "b1/characters/CHAR_001/shiva_v2.png" },
    ],
  }];
  const beats = [
    // Bound to the OLD versioned id before the master was re-approved.
    { scene_number: 1, asset_refs: { characters: ["SHIV_01"], locations: [], objects: [] }, characters: ["shiv"] },
    // Planned before the asset was approved at all — bible-id fallback.
    { scene_number: 2, characters: ["shiv"], location: "" },
    // Identity-free beats never gain references.
    { scene_number: 3, identity_free: true, characters: [] },
    // No approved asset matches — the beat keeps its frozen data.
    { scene_number: 4, characters: ["unknown"] },
  ];
  const plan = approvedReferencePlan(beats, versioned);
  assert.deepEqual(plan[0], [{
    asset_id: "CHAR_001", reference_id: "SHIV_02", version: 2, type: "character",
    reference: "b1/characters/CHAR_001/shiva_v2.png",
  }]);
  assert.deepEqual(plan[1], plan[0]);
  assert.equal(plan[2], null);
  assert.equal(plan[3], null);
});

test("the server re-resolves reference paths before every generate run", () => {
  const srv = read("frontend/server.mjs");
  const runs = srv.slice(srv.indexOf('if (p === "/api/runs" && req.method === "POST")'), srv.indexOf('if (p === "/api/runs" && req.method === "GET")'));
  assert.ok(runs.includes("refreshDirectorRunReferences(parsed)"), "POST /api/runs refreshes the frozen reference paths");
  assert.ok(runs.indexOf("refreshDirectorRunReferences(parsed)") < runs.indexOf("startRun(body.scenario"), "the refresh happens BEFORE the run spawns");
  assert.ok(runs.includes("promptsSlugFile(body.scenario)"), "the refreshed config is written to the prompts file the runner reads");
  assert.ok(runs.includes("dbSaveScenario(body.scenario, cfg)"), "the catalog row is refreshed too");
  assert.ok(runs.includes("references_refreshed"), "the response reports the refresh");
  const helper = srv.slice(srv.indexOf("function refreshDirectorRunReferences"), srv.indexOf("async function directorAssetPumpJobs"));
  assert.ok(helper.includes("approvedReferencePlan(next.sequence, versioned.assets)"), "the pure plan drives the binding");
  assert.ok(helper.includes("fs.existsSync(absolute)"), "a reference is only used when its file exists");
  assert.ok(helper.includes('absolute.startsWith(`${root}${path.sep}`)'), "paths stay inside the board storage root");
  assert.ok(!helper.includes("image_prompt"), "prompts are never touched by the refresh");
});

test("the versioned view marks the approved render and the UI can change it", () => {
  const srv = read("frontend/server.mjs");
  assert.match(srv, /const approved_version = String\(asset\.status\) === "approved" \? currentVersion : null;/);
  const page = read("frontend/src/components/DirectorPage.tsx");
  assert.ok(page.includes("asset.approved_version"), "the picker marks the approved chip");
  assert.ok(page.includes("Set as approved"), "the user can change the approved image anytime");
  assert.ok(page.includes("is the APPROVED image"), "the approved chip is labelled");
  const api = read("frontend/src/api.ts");
  assert.match(api, /approved_version\?: number \| null;/);
  assert.match(api, /pinned\?: string\[\];/);
});

test("the approve route accepts version pins and validates them against the board folder", () => {
  const srv = read("frontend/server.mjs");
  const approve = srv.slice(srv.indexOf('if (action === "approve")'), srv.indexOf('if (action === "skip")'));
  assert.ok(approve.includes("body.versions"), "approve must read the version map");
  assert.ok(approve.includes("directorAssetFileVersion(reference)"), "pin version falls back to the file name");
  assert.ok(approve.includes("fs.existsSync(absolute)"), "a pin is only kept for a file that exists on disk");
  assert.ok(approve.includes("parts[1] !== kind || parts[2] !== safeId"), "pins are bound to this board's asset folder");
  assert.ok(approve.includes("directorAssetVersionsCache.delete(id)"), "the cached versioned view is refreshed after a pin");
  assert.ok(approve.includes("resolveSceneAssetRefs(scene, versionedState)"), "approval re-binds planned scenes to the newly approved references");
  assert.ok(approve.includes("scenes_rebound: rebound"), "the response reports how many scenes were re-bound");
  assert.ok(approve.includes("asset.prompt = String(entry.prompt)"), "a pin adopts the approved version's recorded prompt");
  assert.ok(/scene\.identity_free === true/.test(approve), "identity-free scenes never gain references");
  assert.ok(approve.includes('["review", "approved"].includes(asset.status)'), "prompt adoption only touches rendered assets");
  const api = read("frontend/src/api.ts");
  assert.match(api, /directorApproveAssets = \(\s*id: string,\s*ids\?: string\[\],\s*versions\?: Record<string, \{ version: number; reference: string \}>/);
  const page = read("frontend/src/components/DirectorPage.tsx");
  assert.ok(page.includes("selectedAssetVersionPins()"), "bulk approve sends the shown versions");
  assert.ok(page.includes("selectedImage?.reference"), "per-asset approve pins the shown version");
});

test("the read-only reference map reports real scene usage and honest issues", () => {
  const board = {
    input: { aspect: "16:9" },
    blueprint: blueprint(),
    scenes: [{
      scene_number: 1, characters: ["minku"], location: "forest",
      objects: [], lighting: "golden hour",
      shots: [{ shot_id: "A", characters: ["minku"], location: "forest" }],
    }],
  };
  const map = buildAssetReferenceMap(board);
  assert.deepEqual(map.characters[0].scenes, [1]);
  assert.deepEqual(map.characters[0].shots, ["1-A"]);
  assert.deepEqual(map.locations[0].scenes, [1]);
  assert.equal(buildVisualStyleGuide(board).style, "Custom");
  assert.deepEqual(validateAssetContinuity(board), []);

  const broken = { ...board, scenes: [{ ...board.scenes[0], characters: ["ghost"] }] };
  assert.ok(validateAssetContinuity(broken).some((x) => x.includes("unknown character")));
  const dupes = findDuplicateAssets([
    { character_id: "a", name: "Minku" }, { character_id: "b", name: "minku" },
  ]);
  assert.equal(dupes.length, 1);
  assert.deepEqual(dupes[0].ids, ["a", "b"]);
});

test("asset ids are validated", () => {
  assert.ok(isValidAssetId("CHAR_001"));
  assert.ok(isValidAssetId("LOC_009"));
  assert.ok(!isValidAssetId("../etc/passwd"));
  assert.ok(!isValidAssetId("rabbit"));
});

test("a legacy board has empty asset state", () => {
  const s = getBoardAssetState({ id: "legacy", blueprint: blueprint() });
  assert.equal(s.status, "idle");
  assert.deepEqual(s.assets, []);
  assert.deepEqual(s.jobs, []);
});

test("blueprint rows are visible before Generate assets is ever clicked", () => {
  const board = { id: "fresh", blueprint: blueprint() };
  assert.equal(board.assetProduction, undefined);
  const s = assetStateForBoard(board);
  assert.deepEqual(s.assets.map((a) => a.id), ["CHAR_001", "LOC_001", "OBJ_001"]);
  assert.deepEqual(s.assets.map((a) => a.type), ["character", "location", "object"]);
  assert.ok(s.assets.every((a) => a.reference === null && ["pending", "no-prompt"].includes(a.status)));
  assert.equal(s.updatedAt, null);
  // The derived view is read-only: merely opening the panel must not persist it.
  assert.equal(board.assetProduction, undefined);
  assert.equal(assetStateForBoard(board).updatedAt, s.updatedAt);
});

test("a derived state keeps uploaded references and picks up newly analysed rows", () => {
  const saved = buildBoardAssetState(blueprint());
  saved.assets[0] = { ...saved.assets[0], reference: "b/characters/CHAR_001/reference.png", status: "review", version: 1 };
  const board = { id: "b", blueprint: blueprint(), assetProduction: saved };
  const same = assetStateForBoard(board);
  assert.equal(same.assets[0].reference, saved.assets[0].reference);
  assert.equal(same.assets[0].status, "review");
  assert.equal(same.sourceSignature, saved.sourceSignature);

  const bp = blueprint();
  bp.objects.push({ object_id: "lantern", name: "Lantern", visual_identity_prompt: "a brass lantern" });
  const changed = assetStateForBoard({ ...board, blueprint: bp });
  assert.equal(changed.assets.length, 4);
  assert.equal(changed.assets[3].id, "OBJ_002");
  assert.equal(changed.assets[0].reference, saved.assets[0].reference);
});

const sceneArgs = {
  input: { title: "Minku", language: "English", sceneSeconds: 3 },
  blueprint: blueprint(), beats: [], prevScene: null, startNumber: 1, count: 1,
};

test("approved assets change the scene prompt only when supplied", () => {
  const before = buildScenesPrompt(sceneArgs);
  assert.equal(before, buildScenesPrompt({ ...sceneArgs, approvedAssets: null }));
  const after = buildScenesPrompt({
    ...sceneArgs,
    approvedAssets: [{
      id: "CHAR_001", blueprint_id: "minku", name: "Minku", type: "character", status: "approved",
      visualBrief: "small brown rabbit, green scarf", reference: "x.png",
    }],
  });
  assert.ok(after.includes("ASSET IDS (approved library"));
  assert.ok(after.includes("MINK_01=Minku (v1)"));
  assert.ok(after.includes("resolves the approved IDs to their prompts and reference images after planning"));
  assert.ok(!after.includes("small brown rabbit, green scarf"));
});

test("compact mode keeps its short prompt even with approved assets", () => {
  const compactArgs = {
    ...sceneArgs, compact: true,
    approvedAssets: [{ id: "CHAR_001", name: "Minku", visualBrief: "rabbit" }],
  };
  assert.ok(!buildScenesPrompt(compactArgs).includes("APPROVED MASTER ASSETS"));
});

test("the server exposes real asset routes, a serial pump and gated file serving", () => {
  const srv = read("frontend/server.mjs");
  assert.ok(srv.includes("assets\\/(generate|approve|skip|regenerate)$"));
  assert.ok(srv.includes("directorAssetPumpJobs()"));
  assert.ok(srv.includes("scripts/kids_reference.mjs"));
  assert.ok(srv.includes("serveDirectorAssets(res, rel)"));
  assert.match(srv, /p\.startsWith\("\/director-assets\/"\)[\s\S]{0,120}!authedUser\(req\)/);
  // The old fabricated stubs (inert, inside a catch block) are gone.
  assert.ok(!srv.includes("assetGenerationState"));
  assert.ok(!srv.includes('status: "started", message: "Asset generation started'));
  assert.ok(srv.includes("getBoardAssetState(board)"));
});

test("asset GET and upload accept blueprint-derived rows before generation", () => {
  const srv = read("frontend/server.mjs");
  const upload = srv.slice(
    srv.indexOf("POST /api/director/boards/:id/assets/:assetId/upload"),
    srv.indexOf("assets\\/(generate|approve|skip|regenerate)$"),
  );
  assert.ok(upload.includes("const state = assetStateForBoard(board)"));
  assert.ok(upload.includes("findAsset(state, upAssetId)"));
  const list = srv.slice(
    srv.indexOf("// Canonical asset map used by the Characters & World panel."),
    srv.indexOf("// ---- WhisperX lyric timeline"),
  );
  assert.ok(list.includes("production: directorAssetWithVersions(id, assetStateForBoard(board))"));
  assert.ok(srv.includes("getBoardAssetState, assetStateForBoard, findAsset"));
});

test("the Director plan shows the whole pipeline and a real asset stage", () => {
  const page = read("frontend/src/components/DirectorPage.tsx");
  for (const label of [
    "Generate assets",
    "Generate scenes", "Visual references",
  ]) assert.ok(page.includes(label), `missing UI label: ${label}`);
  assert.match(page, /disabled=\{busy != null \|\| \(assetProduction != null && assetProduction\.status !== "approved"\)\}/);
  const details = page.slice(page.indexOf("const renderMasterAssetDetails"), page.indexOf("// ---- Planning Time Remaining"));
  assert.match(details, /<IconUpload size=\{13\} \/> Upload image/);
  assert.ok(!details.includes("asset.reference && <button"), "upload must not be gated on a generated image");
  assert.ok(page.includes("Upload a reference image on any card at any time"));
  // All three bible cards render the same asset details (hence the same upload control).
  for (const kind of ["character", "location", "object"]) {
    assert.ok(page.includes(`renderMasterAssetDetails(masterAssetFor("${kind}",`), `missing ${kind} upload host`);
  }
});

test("the client can drive every stage action", () => {
  const api = read("frontend/src/api.ts");
  for (const fn of [
    "directorGenerateAssets", "directorRegenerateAsset", "directorApproveAssets",
    "directorSkipAssets", "directorAssetFileUrl",
  ]) assert.ok(api.includes(`export const ${fn}`), `missing client function: ${fn}`);
});
