// Pre-approval coverage/validation panel — frontend wiring tests.
// Run: node --test tests/storyboard_approval_ui.test.mjs
//
// The server implements the three routes in parallel; these tests pin the
// CLIENT CONTRACT only (typed helpers, an honest pre-approval panel, a real
// fail-closed approve gate, board-race guards and an explicit repair flow).
// They read source text — no network, no browser, no backend duplication.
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

  it("declares response types that match the real server payload (no `any`)", () => {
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
    // The planner reports exact clock bounds — NOT per-scene window arrays.
    assert.ok(types.includes("firstStart?: number | null"), "coverage must type the server's firstStart");
    assert.ok(types.includes("lastEnd?: number | null"), "coverage must type the server's lastEnd");
    assert.ok(types.includes("exactCoverage?: boolean"), "coverage must type exactCoverage");
    assert.ok(!/firstScene|lastScene|sceneWindows/.test(types),
      "the removed firstScene/lastScene/sceneWindows fields must not be declared");
    // The repair route returns board_id + string repairs + the fresh audit.
    assert.ok(types.includes("board_id: string"), "repair must type the board id it echoes");
    assert.ok(types.includes("repairs: string[]"), "repairs are human-readable strings from the planner");
    assert.ok(types.includes("coverage?: DirectorStoryboardCoverage"), "repair may return a fresh audit");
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
      "first/last scene times must be rendered from real coverage bounds");
    assert.ok(panel.includes("Checking coverage and validation…"), "pending checks must be visible");
    assert.ok(panel.includes("Validation not available — nothing is approved automatically."),
      "an absent validation must never look green");
    assert.ok(panel.includes("approvalGapSeconds") && panel.includes("approvalOverlaps.length"));
    assert.ok(panel.includes("pre-approval · read-only checks"));
  });

  it("reads firstStart/lastEnd and falls back only to real board scene windows", () => {
    const bounds = between(pageSrc, "const coverageBounds =", "const coverageGapSeconds =");
    assert.ok(bounds.includes("coverage?.firstStart"), "bounds must use the server's firstStart");
    assert.ok(bounds.includes("coverage?.lastEnd"), "bounds must use the server's lastEnd");
    assert.ok(bounds.includes("scenes.map(sceneWindowOf)"), "missing bounds fall back to board scenes");
    assert.ok(!/firstScene|lastScene|sceneWindows/.test(bounds), "removed fields must not be read");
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

describe("fail-closed approve gate and explicit repair flow", () => {
  it("blocks approval unless a fresh successful validation permits it", () => {
    const gate = between(pageSrc, "const checkForBoard =", "// Explicit coverage repair");
    assert.ok(gate.includes("canApprove !== true"), "canApprove=false (or any non-true value) must block approval");
    assert.ok(pageSrc.includes("approvalErrors.length > 0"), "any validation error must block approval");
    assert.match(gate, /const approveBlocked = !board \|\| !checkForBoard \|\| checkForBoard\.checking \|\|[\s\S]*?checkForBoard\.validation == null \|\| checkForBoard\.repairing \|\| checkForBoard\.repairFailed === true \|\|[\s\S]*?canApprove !== true \|\| approvalErrors\.length > 0;/);
  });

  it("disables both Approve buttons, both migration buttons, and guards doApprove itself", () => {
    const approveButton = block(pageSrc, '<button className="btn-green" onClick={() => void doApprove()}', "</button>");
    assert.ok(approveButton.includes("disabled={busy != null || approveBlocked}"));
    const shortButton = buttonContaining(pageSrc, "Approve short plan");
    assert.ok(shortButton.includes("disabled={approveBlocked}"));
    for (const text of ["Migrate partial (", "Migrate remaining ("]) {
      const migrate = buttonContaining(pageSrc, text);
      assert.ok(migrate.includes("disabled={busy != null || approveBlocked}"),
        `${text} must use the same approve gate`);
    }
    const doApprove = between(pageSrc, "const doApprove = async () => {", "const doMigratePartial = async () => {");
    const guardAt = doApprove.indexOf("if (approveBlocked)");
    const callAt = doApprove.indexOf("directorApprove(board.id)");
    assert.ok(guardAt > 0 && callAt > guardAt, "doApprove must re-check the gate before the server approve call");
    // Migration also approves a board into a project — it may not bypass the gate.
    const migration = between(pageSrc, "const doMigratePartial = async () => {", "const doDeleteBoard = async () => {");
    assert.ok(migration.includes("if (approveBlocked)"));
  });

  it("re-audits on a compact timing signature, not on every unrelated keystroke", () => {
    const signature = between(pageSrc, "const boardAuditSignature =", "// --- Line-by-line live typing");
    for (const field of [
      "song_start_time", "song_end_time", "duration_seconds", "line_from", "line_to",
      "lyric_line_id", "segment_id", "timing_source", "scenes.length", "b.id",
    ]) {
      assert.ok(signature.includes(field), `audit signature must include ${field}`);
    }
    assert.ok(!signature.includes("image_prompt") && !signature.includes("video_prompt") && !signature.includes("title"),
      "unrelated prompt/title keystrokes must not trigger a re-audit");
    const effect = between(pageSrc, "const auditSignature = boardAuditSignature(board);", "const openBoard = async");
    assert.ok(effect.includes("useEffect(() => {"), "a single effect must own re-audits");
    assert.ok(effect.includes("void refreshApprovalCheck(board.id)"), "the effect must re-run both audits");
    assert.ok(effect.includes("[auditSignature, refreshApprovalCheck]"), "the effect must be keyed on the signature");

    const refresh = between(pageSrc, "const refreshApprovalCheck = useCallback", "const openBoard = async");
    assert.ok(refresh.includes("directorStoryboardCoverage(id)") && refresh.includes("directorStoryboardValidate(id)"),
      "the refresh helper must re-run both read-only audits");
    assert.ok(refresh.includes("Promise.allSettled"), "one unavailable audit must not hide the other");
    const open = between(pageSrc, "const openBoard = async", "const refreshTimelineFromServer = useCallback");
    assert.ok(open.includes("void refreshApprovalCheck(id)"), "board load must run the checks");
    const scenes = between(pageSrc, "const doScenes = async () => {", "const doRegenScene = async");
    assert.ok(scenes.includes("void refreshApprovalCheck(id)"), "scene generation must re-audit the new board");
  });

  it("guards async board writes against a cross-board switch", () => {
    assert.ok(pageSrc.includes("const currentBoardIdRef = useRef<string | null>(null)"),
      "the open board id must be tracked in a ref");
    const setter = between(pageSrc, "const setCurrentBoard = useCallback", "const [addNewOpen");
    assert.ok(setter.includes("currentBoardIdRef.current !== expectedId"), "stale writes must be dropped by id");
    assert.ok(setter.includes("currentBoardIdRef.current = next?.id ?? null"));
    assert.ok(setter.includes("setBoard(next)"), "all board writes must go through the guarded setter");
    assert.equal((pageSrc.match(/\bsetBoard\(/g) || []).length, 1,
      "no async path may call setBoard directly");

    const refresh = between(pageSrc, "const refreshApprovalCheck = useCallback", "const openBoard = async");
    assert.ok(refresh.includes("if (currentBoardIdRef.current !== id) return;"),
      "a stale check must not overwrite the newly opened board");
    assert.ok(refresh.includes("if (seq !== approvalSeqRef.current) return;"),
      "the existing in-flight sequence guard must stay");

    const open = between(pageSrc, "const openBoard = async", "const refreshTimelineFromServer = useCallback");
    assert.ok(open.includes("if (busy) return;"), "board cards must not switch boards mid-run");
    assert.ok(open.includes("currentBoardIdRef.current = id;"), "opening a board claims it synchronously");
    assert.ok(open.includes("setCurrentBoard(b, id)"), "the loaded board must be applied only if still current");
    const card = between(pageSrc, "key={b.id}", "onClick={() => void openBoard(b.id)}");
    assert.ok(card.includes("aria-disabled={busy != null}"), "board cards must reflect the busy state");

    const scenes = between(pageSrc, "const doScenes = async () => {", "const doRegenScene = async");
    assert.ok(scenes.includes("const id = board.id"), "planning must capture the board id");
    assert.ok(scenes.includes("setCurrentBoard(b, id)"), "late batches must not clobber another board");
    const regen = between(pageSrc, "const doRegenScene = async", "// Show the prompt the AI would use");
    assert.ok(regen.includes("setCurrentBoard(b, id)"), "regen must be guarded too");
    const repairFn = between(pageSrc, "const doStoryboardRepair = async () => {", "const doApprove = async () => {");
    assert.ok(repairFn.includes("if (!setCurrentBoard(result.board, id)) return;"),
      "a repair that finishes after a board switch must be discarded");
    const migration = between(pageSrc, "const doMigratePartial = async () => {", "const doDeleteBoard = async () => {");
    assert.ok(migration.includes("setCurrentBoard(fresh, board.id)"), "migration reloads must be guarded");
    const deletion = between(pageSrc, "const doDeleteBoard = async () => {", "// Delete one saved storyboard");
    assert.ok(deletion.includes("setCurrentBoard(null, board.id)"), "delete must clear the current id");
    const duplicate = between(pageSrc, "const doDuplicateBoard = async () => {", "// Duplicate one saved storyboard");
    assert.ok(duplicate.includes("setCurrentBoard(nb)"), "a duplicate becomes the new current board");
  });

  it("offers an explicit Re-check after a failed/unavailable audit", () => {
    const panel = block(pageSrc, '<section className="beat-meta-box dir-approval-check"', "</section>");
    assert.ok(panel.includes("checkForBoard?.note || !approvalValidation || approvalErrors.length > 0"),
      "the Re-check control must appear for the note/error state");
    const recheck = buttonContaining(pageSrc, "Re-check");
    assert.ok(recheck.includes("disabled={busy != null || checkForBoard?.repairing === true || checkForBoard?.checking === true || !board}"),
      "Re-check must be enabled only when not busy/repairing/checking with a board selected");
    assert.ok(recheck.includes("refreshApprovalCheck(board.id)"), "Re-check must call the real audit helper");
  });

  it("repairs explicitly, reloads the board, re-audits and reports remaining errors", () => {
    const repairFn = between(pageSrc, "const doStoryboardRepair = async () => {", "const doApprove = async () => {");
    assert.ok(repairFn.includes("if (!board || busy || checkForBoard?.repairing) return;"),
      "repair must not run twice or while busy");
    assert.ok(repairFn.includes("directorStoryboardRepair(id)"));
    assert.ok(repairFn.includes("await refreshApprovalCheck(id, true)"), "coverage + validate must re-run after repair");
    assert.ok(repairFn.includes("approvalRepairReport(result)"), "repair count + remaining count must be reported inline");

    const report = between(pageSrc, "const approvalRepairReport =", "const boardAuditSignature =");
    assert.ok(/repair\$\{word\(entries\)\}/.test(report), "report must state repairs applied");
    assert.ok(report.includes("remaining"), "report must state what still blocks approval");
    assert.ok(pageSrc.includes("approve stays blocked until the errors are resolved"), "a failed repair must never auto-approve");
    assert.ok(pageSrc.includes("repairFailed: true") && pageSrc.includes("checkForBoard.repairFailed === true"),
      "a failed repair must lock Approve until a fresh audit succeeds");

    const panel = block(pageSrc, '<section className="beat-meta-box dir-approval-check"', "</section>");
    assert.ok(panel.includes("onClick={() => void doStoryboardRepair()}"));
    assert.ok(panel.includes("Auto-fix coverage"));
    assert.ok(panel.includes("disabled={busy != null || checkForBoard?.repairing === true || checkForBoard?.checking === true || !approvalValidation}"),
      "repair must not run while checks are pending or when validation is unavailable");
  });
});
