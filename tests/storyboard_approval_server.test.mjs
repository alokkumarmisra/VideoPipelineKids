// Spec §11 — server wiring for the complete-audio-coverage approval gate.
// Run: node --test tests/storyboard_approval_server.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, describe } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const serverSrc = fs.readFileSync(path.join(ROOT, "frontend/server.mjs"), "utf8");
const masterSrc = fs.readFileSync(path.join(ROOT, "lib/master_timeline.mjs"), "utf8");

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
    assert.ok(serverSrc.includes("writeDirectorBoard(result.board)"));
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
