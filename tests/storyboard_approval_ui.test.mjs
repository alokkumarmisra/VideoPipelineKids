// Pre-approval coverage/validation panel — frontend wiring tests.
// Run: node --test tests/storyboard_approval_ui.test.mjs
//
// The server implements the three routes in parallel; these tests pin the
// CLIENT CONTRACT only (typed helpers, an honest pre-approval panel, a real
// approve gate and an explicit repair flow). They read source text — no
// network, no browser, no backend test duplication.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const src = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const apiSrc = src("frontend/src/api.ts");
const pageSrc = src("frontend/src/components/DirectorPage.tsx");

const block = (source, startMarker, endMarker) => {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `marker not found: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `end marker not found: ${endMarker}`);
  return source.slice(start, end);
};
const between = (source, startMarker, endMarker) => {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `marker not found: ${startMarker}`);
  const tail = source.slice(start);
  const relEnd = tail.indexOf(endMarker, startMarker.length);
  assert.ok(relEnd > 0, `end marker not found: ${endMarker}`);
  return tail.slice(0, relEnd);
};
const buttonContaining = (source, text) => {
  const at = source.indexOf(text);
  assert.ok(at > 0, `button text not found: ${text}`);
  const start = source.lastIndexOf("<button", at);
  const end = source.indexOf("</button>", at);
  assert.ok(start > 0 && end > start, `button boundaries not found for ${text}`);
  return source.slice(start, end);
};

describe("typed client helpers for the storyboard approval API", () => {
  it("exports coverage / validate GET helpers and a repair POST helper", () => {
    assert.match(apiSrc, /export const directorStoryboardCoverage = \(id: string\) =>/);
    assert.match(apiSrc, /export const directorStoryboardValidate = \(id: string\) =>/);
    assert.match(apiSrc, /export const directorStoryboardRepair = \(id: string\) =>/);

    const coverage = between(apiSrc, "export const directorStoryboardCoverage =", "export const directorStoryboardValidate =");
    const validation = between(apiSrc, "export const directorStoryboardValidate =", "export const directorStoryboardRepair =");
    const repair = between(apiSrc, "export const directorStoryboardRepair =", "export const directorAudioTimeline =");

    assert.ok(coverage.includes("get<DirectorStoryboardCoverageResponse>"), "coverage must use the shared GET helper");
    assert.ok(coverage.includes("/storyboard/coverage"), "coverage must call the coverage route");
    assert.ok(validation.includes("get<DirectorStoryboardValidationResponse>"), "validate must use the shared GET helper");
    assert.ok(validation.includes("/storyboard/validate"), "validate must call the validate route");
    assert.ok(repair.includes("post<DirectorStoryboardRepairResponse>"), "repair must use the shared POST helper");
    assert.ok(repair.includes("/storyboard/repair"), "repair must call the repair route");
    for (const helper of [coverage, validation, repair]) {
      assert.ok(helper.includes("encodeURIComponent(id)"), "board id must be URL-encoded");
    }
  });

  it("declares minimal pragmatic response types (no `any` escape hatch)", () => {
    const types = block(apiSrc, "// Pre-approval storyboard coverage / validation", "export const directorStoryboardCoverage =");
    for (const name of [
      "DirectorStoryboardCoverage", "DirectorApprovalIssue", "DirectorStoryboardValidation",
      "DirectorStoryboardCoverageResponse", "DirectorStoryboardValidationResponse", "DirectorStoryboardRepairResponse",
    ]) {
      assert.match(types, new RegExp(`export interface ${name}\\b`), `missing type ${name}`);
    }
    assert.ok(types.includes("readOnly: true"), "GET responses must be typed read-only");
    assert.ok(types.includes("canApprove: boolean"), "validation must expose the approve gate");
    assert.ok(types.includes("errors: DirectorApprovalIssue[]"), "validation errors must be typed code/message rows");
    assert.ok(types.includes("board: DirectorBoard"), "repair must return the persisted board");
    assert.ok(!/\bany\b/.test(types), "the new types must not use `any`");
  });
});

describe("audio coverage / approval check panel", () => {
  const panel = block(pageSrc, '<section className="beat-meta-box dir-approval-check"', "</section>");

  it("renders every requested metric from the real server audit", () => {
    for (const label of ["Duration", "Planned seconds", "Coverage", "First / last scene", "Gaps", "Overlaps"]) {
      assert.ok(panel.includes(`<span>${label}</span>`), `panel is missing ${label}`);
    }
    assert.ok(panel.includes("coveragePercent"), "source coverage % must come from the server report");
    assert.ok(panel.includes("durationCoveragePercent"), "duration coverage % must come from the server report");
    assert.ok(panel.includes("totalAudioDuration") && panel.includes("plannedDuration"));
    assert.ok(panel.includes("approvalBounds.first") && panel.includes("approvalBounds.last"),
      "first/last scene times must be rendered from real scene windows");
    assert.ok(pageSrc.includes("const coverageBounds ="), "the bounds helper must read scene windows honestly");
    assert.ok(panel.includes("approvalGapSeconds") && panel.includes("approvalOverlaps.length"));
    assert.ok(panel.includes("pre-approval · read-only checks"));
  });

  it("shows each validation error with its code and message, and makes no safety claim", () => {
    assert.ok(panel.includes("{issue.code}"), "error code must be rendered");
    assert.ok(panel.includes("{issue.message}"), "error message must be rendered");
    assert.ok(panel.includes("approvalErrors.map("));
    assert.ok(panel.includes("do not certify safety or educational accuracy"), "panel must not claim safety/accuracy");
  });

  it("is mounted in the Plan/scenes controls BEFORE the Approve button", () => {
    const scenesControls = pageSrc.indexOf('id="director-panel-scenes-controls"');
    const panelAt = pageSrc.indexOf('<section className="beat-meta-box dir-approval-check"');
    const approveAt = pageSrc.indexOf('"Approve Storyboard"');
    assert.ok(scenesControls > 0 && panelAt > scenesControls && approveAt > panelAt,
      "panel must be mounted in the scenes controls ahead of Approve");
    const controls = between(pageSrc, 'id="director-panel-scenes-controls"', '"Approve Storyboard"');
    assert.ok(controls.includes("Audio coverage / approval check"));
    assert.ok(controls.includes("Auto-fix coverage"));
  });

  it("uses existing compact/reduced-motion-safe UI language (no new animation)", () => {
    assert.ok(panel.includes('className="beat-meta-box dir-approval-check"'));
    assert.ok(panel.includes('className="dir-saved-brief-grid"'));
    assert.ok(!/animation|@keyframes|typing-caret/.test(panel), "panel must stay static (reduced motion)");
  });
});

describe("approve gate and explicit repair flow", () => {
  it("derives the gate from canApprove === false OR any error", () => {
    assert.ok(pageSrc.includes("canApprove === false"), "canApprove=false must block approval");
    assert.ok(pageSrc.includes("approvalErrors.length > 0"), "any validation error must block approval");
    assert.match(pageSrc, /const approveBlocked = Boolean\(checkForBoard\?\.validation &&[\s\S]*?canApprove === false \|\| approvalErrors\.length > 0\)/);
  });

  it("disables both Approve buttons and guards doApprove itself", () => {
    const approveButton = block(pageSrc, '<button className="btn-green" onClick={() => void doApprove()}', "</button>");
    assert.ok(approveButton.includes("disabled={busy != null || approveBlocked}"));
    const shortButton = buttonContaining(pageSrc, "Approve short plan");
    assert.ok(shortButton.includes("disabled={approveBlocked}"));
    const doApprove = between(pageSrc, "const doApprove = async () => {", "const doMigratePartial = async () => {");
    const guardAt = doApprove.indexOf("if (approveBlocked)");
    const callAt = doApprove.indexOf("directorApprove(board.id)");
    assert.ok(guardAt > 0 && callAt > guardAt, "doApprove must re-check the gate before the server approve call");
    // Migration also approves a board into a project — it may not bypass the gate.
    const migration = between(pageSrc, "const doMigratePartial = async () => {", "const doDeleteBoard = async () => {");
    assert.ok(migration.includes("if (approveBlocked)"));
  });

  it("refreshes coverage + validate on board load and after scene generation", () => {
    const refresh = between(pageSrc, "const refreshApprovalCheck = useCallback", "const openBoard = async");
    assert.ok(refresh.includes("directorStoryboardCoverage(id)") && refresh.includes("directorStoryboardValidate(id)"),
      "the refresh helper must re-run both read-only audits");
    assert.ok(refresh.includes("Promise.allSettled"), "one unavailable audit must not hide the other");
    const open = between(pageSrc, "const openBoard = async", "const refreshTimelineFromServer = useCallback");
    assert.ok(open.includes("void refreshApprovalCheck(id)"), "board load must run the checks");
    const scenes = between(pageSrc, "const doScenes = async () => {", "const doRegenScene = async");
    assert.ok(scenes.includes("void refreshApprovalCheck(board.id)"), "scene generation must re-audit the new board");
  });

  it("Auto-fix coverage repairs, reloads the board, re-audits and reports remaining errors", () => {
    const repairFn = between(pageSrc, "const doStoryboardRepair = async () => {", "const doApprove = async () => {");
    assert.ok(repairFn.includes("directorStoryboardRepair(id)"));
    assert.ok(repairFn.includes("setBoard(result.board)"), "the persisted repaired board must be reloaded");
    assert.ok(repairFn.includes("await refreshApprovalCheck(id, true)"), "coverage + validate must re-run after repair");
    assert.ok(repairFn.includes("approvalRepairReport(result)"), "repair count + remaining count must be reported inline");

    const report = between(pageSrc, "const approvalRepairReport =", "// --- Line-by-line live typing");
    assert.ok(/repair\$\{word\(entries\)\}/.test(report), "report must state repairs applied");
    assert.ok(report.includes("remaining"), "report must state what still blocks approval");
    assert.ok(pageSrc.includes("approve stays blocked until the errors are resolved"), "a failed repair must never auto-approve");
    assert.ok(pageSrc.includes("repairFailed: true") && pageSrc.includes("checkForBoard?.repairFailed === true"),
      "a failed repair must lock Approve until a fresh audit succeeds");

    const panel = block(pageSrc, '<section className="beat-meta-box dir-approval-check"', "</section>");
    assert.ok(panel.includes("onClick={() => void doStoryboardRepair()}"));
    assert.ok(panel.includes("Auto-fix coverage"));
    assert.ok(panel.includes("disabled={busy != null || checkForBoard?.repairing === true || checkForBoard?.checking === true || !approvalValidation}"),
      "repair must not run while checks are pending or when validation is unavailable");
  });
});
