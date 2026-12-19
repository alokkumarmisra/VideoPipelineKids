// Target duration is shown as minutes + seconds (447s -> "7m 45s").
// Run: node --test tests/director_duration_display.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
// Normalize CRLF so the string slices match the file's actual content.
const page = fs.readFileSync(path.join(ROOT, "frontend/src/components/DirectorPage.tsx"), "utf8").replace(/\r\n/g, "\n");

const slice = (start, end, label) => {
  const a = page.indexOf(start);
  assert.ok(a >= 0, `missing ${label}`);
  const b = page.indexOf(end, a);
  assert.ok(b > a, `missing end of ${label}`);
  return page.slice(a, b);
};

test("the clock helper splits seconds into whole minutes and a remainder", () => {
  const helper = slice("const formatMinutesSeconds", "function DirectorAssetPreview", "formatMinutesSeconds");
  assert.match(helper, /Math\.floor\(total \/ 60\)/);
  assert.match(helper, /total % 60/);
  assert.match(helper, /\$\{minutes\}m \$\{rest\}s/);
  // Under a minute stays honest as seconds only.
  assert.match(helper, /\$\{rest\}s/);
});

test("every Target duration display uses the minute-aware label", () => {
  const custom = slice('<label htmlFor="dir-target">Target duration</label>', "</div>\n              </div>", "brief target control");
  assert.ok(custom.includes("formatMinutesSeconds(targetSeconds)"));

  const saved = slice('className="dir-saved-brief-field"><span>Target duration</span>', "</div>", "saved brief target");
  assert.ok(saved.includes("formatMinutesSeconds(board.input.song?.durationSeconds ?? board.input.targetSeconds)"));
  assert.ok(!saved.includes("} seconds"));

  const imported = slice('<span className="shotlist-detail-label">Target duration</span>', "</p></span>", "imported board target");
  assert.ok(imported.includes("formatMinutesSeconds(inputBoard.input.song?.durationSeconds ?? inputBoard.input.targetSeconds)"));
  assert.ok(!imported.includes("}s<"));

  const progress = page.slice(page.indexOf("shots · ~"), page.indexOf("shots · ~") + 260);
  assert.ok(progress.includes("formatMinutesSeconds(boardPlannedSeconds(board.scenes))"));
  assert.ok(progress.includes("formatMinutesSeconds(board.input.song?.durationSeconds ?? board.input.targetSeconds)"));

  const editDialog = slice('<label>Target duration (sec)', "</div>", "edit brief target dialog");
  assert.ok(editDialog.includes("formatMinutesSeconds(inputBoard.input.song?.durationSeconds ?? inputDraft.targetSeconds)"));
});
