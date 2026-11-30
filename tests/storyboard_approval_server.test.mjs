// Spec §11 — server wiring for the complete-audio-coverage approval gate.
// Run: node --test tests/storyboard_approval_server.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, describe } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const serverSrc = fs.readFileSync(path.join(ROOT, "frontend/server.mjs"), "utf8");
const masterSrc = fs.readFileSync(path.join(ROOT, "lib/master_timeline.mjs"), "utf8");

const slice = (startMarker, endMarker, label) => {
  const start = serverSrc.indexOf(startMarker);
  assert.ok(start >= 0, `missing ${label}`);
  const end = serverSrc.indexOf(endMarker, start);
  assert.ok(end > start, `missing end of ${label}`);
  return serverSrc.slice(start, end);
};
const helpersSrc = slice(
  "const writeDirectorBoard = (board",
  "const lyricTimelineDuration = (board)",
  "director board write helpers",
);
const readOnlySrc = slice(
  "Storyboard Planner 2.0 — READ-ONLY views",
  "Prompt preview (dry run) — read-only storyboard block ends here.",
  "read-only storyboard block",
);
const repairSrc = slice(
  "p.match(/^\\/api\\/director\\/boards\\/[^/]+\\/storyboard\\/repair$/)",
  "// Canonical asset map used by the Characters & World panel.",
  "storyboard repair route",
);
const approveSrc = slice(
  'approve$/) && req.method === "POST"',
  "// ------------------------------------------------- Sanskriti Kids Studio",
  "approve route",
);

describe("complete audio coverage — server approval gate", () => {
  test("the approve route validates coverage BEFORE building the scenario", () => {
    const gate = serverSrc.indexOf("Complete audio coverage gate (spec §11)");
    assert.ok(gate > 0, "approve route has no coverage gate");
    assert.ok(serverSrc.includes("validateStoryboardForApproval({ board, timeline, audit: coverageAudit })"));
    assert.ok(serverSrc.includes("if (timeline.available && !coverageValidation.canApprove)"));
    const scenario = serverSrc.indexOf("const generationBoard = {", gate);
    assert.ok(scenario > gate, "coverage gate must run before boardToScenario");
    assert.ok(serverSrc.includes("coverage_validated:"));
    assert.ok(serverSrc.includes("coverage_complete:"));
  });

  test("approve refuses an incomplete board unless an explicit autoRepair succeeds", () => {
    assert.ok(serverSrc.includes('body.autoRepair === true || body.auto_repair === true'));
    assert.ok(serverSrc.includes("repairStoryboardCoverage({ board, timeline, audit: coverageAudit })"));
    assert.ok(serverSrc.includes("storyboard does not cover the approved audio timeline — repair coverage before approving"));
    const gate = serverSrc.indexOf("Complete audio coverage gate (spec §11)");
    const refuse = serverSrc.indexOf("return json(res, 409, {", gate);
    assert.ok(refuse > gate && refuse < serverSrc.indexOf("const generationBoard = {", gate));
  });

  test("storyboard repair is a POST write route OUTSIDE the read-only block", () => {
    const end = serverSrc.indexOf("// Prompt preview (dry run) — read-only storyboard block ends here.");
    const repair = serverSrc.indexOf('/storyboard\\/repair$');
    assert.ok(end > 0 && repair > end, "repair must not be inside the read-only routes");
    assert.ok(serverSrc.includes('req.method === "POST"'));
    assert.ok(serverSrc.includes("await writeDirectorBoardAwaited(result.board)"));
    assert.ok(serverSrc.includes("repairStoryboardCoverage({ board, timeline })"));
    assert.ok(/repairStoryboardCoverage,\s*\n\s*buildStoryboardView,/.test(serverSrc), "import missing");
  });

  test("planned scenes persist the structured audio mapping", () => {
    const renumber = serverSrc.indexOf("board.scenes.forEach((s, i) => { s.scene_number = i + 1; });");
    assert.ok(renumber > 0);
    const link = serverSrc.indexOf("linkSceneTimelineRefs(board.scenes", renumber);
    assert.ok(link > renumber, "mapping linker must run after renumbering");
    assert.ok(link < serverSrc.indexOf("Lyric-plan self-check (§21)", renumber));
    assert.ok(serverSrc.includes("fillSceneHandoffs(board.scenes)"));
  });
});

describe("storyboard repair — audited server fixes", () => {
  test("repair and approve autoRepair await the PG mirror before answering", () => {
    assert.ok(helpersSrc.includes("const writeDirectorBoardAwaited = async (board)"));
    assert.ok(helpersSrc.includes("writeDirectorBoard(board, { skipMirror: true })"));
    assert.ok(helpersSrc.includes("await pgUpsertDirectorBoard(saved)"));
    assert.ok(helpersSrc.includes("throw new Error(`director board mirror failed"));
    assert.ok(helpersSrc.includes("pgUpsertDirectorBoard(board).catch"), "unrelated writes stay fire-and-forget");
    assert.ok(repairSrc.includes("await writeDirectorBoardAwaited(result.board)"));
    assert.ok(approveSrc.includes("await writeDirectorBoardAwaited(board)"));
  });

  test("neither repair nor autoRepair races an in-flight scene-planning batch", () => {
    assert.ok(repairSrc.includes("if (directorPlanning.has(id))"));
    assert.match(repairSrc, /return json\(res, 409, \{ error: "scene planning is still running[^\n]*retry the coverage repair"/);
    const auto = approveSrc.slice(
      approveSrc.indexOf("body.autoRepair === true"),
      approveSrc.indexOf("const repairedTimeline = normalizeStoryboardTimeline({ board });"),
    );
    assert.ok(auto.includes("directorPlanning.has(id)"));
    assert.match(auto, /retry approval with autoRepair/);
    assert.ok(auto.indexOf("directorPlanning.has(id)") < auto.indexOf("repairStoryboardCoverage({"));
  });

  test("409 names non-coverage validation errors instead of blaming audio coverage", () => {
    assert.ok(helpersSrc.includes("const storyboardCoverageRepairCodes = new Set(["));
    for (const code of [
      "FIRST_SCENE_NOT_AT_ZERO", "LAST_SCENE_NOT_AT_DURATION", "UNPLANNED_GAP",
      "SCENE_OVERLAP", "INCOMPLETE_AUDIO_COVERAGE", "ENDING_UNCOVERED",
      "OUTSIDE_AUDIO_CLOCK", "LYRIC_UNCOVERED", "NARRATIVE_UNCOVERED",
      "INSTRUMENTAL_UNPLANNED", "APPROVED_TIMING_CHANGED", "MISSING_SCENE_PROMPT",
    ]) assert.ok(helpersSrc.includes(`"${code}"`), `${code} must classify as coverage`);
    assert.ok(approveSrc.includes("const coverageErrors = errors.filter((e) => storyboardCoverageRepairCodes.has(e && e.code));"));
    assert.ok(approveSrc.includes("const otherErrors = errors.filter((e) => !storyboardCoverageRepairCodes.has(e && e.code));"));
    assert.ok(approveSrc.includes("coverageFailure: coverageErrors.length > 0"));
    const gate = approveSrc.slice(
      approveSrc.indexOf("if (!coverageValidation.canApprove) {"),
      approveSrc.indexOf("const generationBoard = {"),
    );
    assert.ok(gate.includes("storyboard does not cover the approved audio timeline — repair coverage before approving"));
    assert.ok(gate.includes("approval validation failed"));
    assert.ok(gate.includes("autoRepair will not help"));
    for (const shape of [
      "errors: errors.slice(0, 20)", "validation: coverageValidation",
      "coverage: coverageAudit", "repairs: coverageRepairs",
    ]) assert.ok(gate.includes(shape), `409 payload lost ${shape}`);
    assert.ok(gate.includes("warnings: Array.isArray(coverageValidation.warnings) ? coverageValidation.warnings.slice(0, 20) : []"));
  });

  test("connected-board handoffs are filled after repair, before persistence", () => {
    assert.ok(helpersSrc.includes("const restoreBoardHandoffs = (board)"));
    assert.ok(helpersSrc.includes("board.input.chainContinuity === true"));
    assert.ok(helpersSrc.includes("board.scenes = fillSceneHandoffs(board.scenes)"));
    assert.ok(repairSrc.indexOf("restoreBoardHandoffs(result.board);")
      < repairSrc.indexOf("await writeDirectorBoardAwaited(result.board)"));
    assert.ok(approveSrc.indexOf("restoreBoardHandoffs(board);")
      < approveSrc.indexOf("await writeDirectorBoardAwaited(board)"));
  });

  test("new read routes and repair return 404/400 for a missing board", () => {
    assert.ok(helpersSrc.includes("const storyboardRouteBoard = async (res, id, load = () => storyboardBoard(id))"));
    assert.ok(helpersSrc.includes('json(res, 400, { error: "invalid storyboard board id" })'));
    assert.ok(helpersSrc.includes("json(res, 404, { error: `storyboard board not found: ${id}` })"));
    assert.equal((readOnlySrc.match(/await storyboardRouteBoard\(res, id, \(\) => storyboardBoard\(id\)\)/g) || []).length, 6);
    assert.ok(!readOnlySrc.includes("writeDirectorBoard"), "read-only block must stay read-only");
    assert.ok(helpersSrc.includes("const writableStoryboardBoard = async (id)"));
    assert.ok(helpersSrc.indexOf("return readDirectorBoard(id)") < helpersSrc.indexOf("return loadDirectorBoard(id)"));
    assert.ok(repairSrc.includes("await storyboardRouteBoard(res, id, () => writableStoryboardBoard(id))"));
  });
});

describe("complete audio coverage — master timeline gate", () => {
  test("gaps, overlaps, short tails and late starts are hard validation errors", () => {
    assert.ok(masterSrc.includes("MASTER_GAP_EPSILON = 0.001"));
    assert.ok(masterSrc.includes("if (a < cursor - 0.05) errors.push(`${tag}: overlaps the previous segment`)"));
    assert.ok(masterSrc.includes("else if (a > cursor + 0.05) errors.push(`${tag}: leaves a gap"));
    assert.ok(masterSrc.includes("the tail is uncovered"));
    assert.ok(masterSrc.includes("not 0.000s — the beginning is uncovered"));
  });

  test("building a master timeline fills even sub-quarter-second gaps", () => {
    assert.ok(masterSrc.includes("if (a - cursor > MASTER_GAP_EPSILON) fills.push(...fillGap"));
    assert.ok(masterSrc.includes("if (rb - ra <= MASTER_GAP_EPSILON) continue;"));
  });
});
