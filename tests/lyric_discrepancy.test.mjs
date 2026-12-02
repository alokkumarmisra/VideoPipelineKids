// Time-Aligned Lyrics & Discrepancy Audit — pure lib tests.
// Run: node --test tests/lyric_discrepancy.test.mjs (from the repo root)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  normalizeText,
  lineHasDiscrepancy,
  lineDiscrepancy,
  discrepancySummary,
  methodLabel,
} from "../lib/lyric_discrepancy.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const cleanLine = (overrides = {}) => ({
  line_id: 1,
  lyric_text: "प्रेम है अमृत",
  heard_text: "प्रेम है अमृत",
  confidence: 0.95,
  low_confidence: false,
  timing: "measured",
  match: "whisperx",
  language: "hi",
  words: [],
  ...overrides,
});

describe("normalizeText", () => {
  it("collapses whitespace, lowercases and strips punctuation", () => {
    assert.equal(normalizeText("  Prema  hai,  Amrit! "), "prema hai amrit");
    assert.equal(normalizeText("A,B.C"), "abc");
    assert.equal(normalizeText(null), "");
    assert.equal(normalizeText(undefined), "");
  });
});

describe("lineHasDiscrepancy", () => {
  it("reports no discrepancy when text matches and timing is measured", () => {
    assert.equal(lineHasDiscrepancy(cleanLine()), false);
  });
  it("flags a discrepancy when ASR heard text differs from the lyric", () => {
    assert.equal(lineHasDiscrepancy(cleanLine({ heard_text: "प्रेम है अमृत अ" })), true);
  });
  it("flags low-confidence lines even when text matches", () => {
    assert.equal(lineHasDiscrepancy(cleanLine({ low_confidence: true })), true);
  });
  it("flags estimated timing as a discrepancy", () => {
    assert.equal(lineHasDiscrepancy(cleanLine({ timing: "estimated" })), true);
  });
  it("flags non-whisperx match as a discrepancy", () => {
    assert.equal(lineHasDiscrepancy(cleanLine({ match: "estimated" })), true);
  });
  it("is safe on null/undefined input", () => {
    assert.equal(lineHasDiscrepancy(null), false);
    assert.equal(lineHasDiscrepancy(undefined), false);
  });
});

describe("lineDiscrepancy", () => {
  it("returns a structured report with cleaned text and window", () => {
    const d = lineDiscrepancy(cleanLine({
      line_id: 3, start_seconds: 6.5, end_seconds: 9.25,
      heard_text: "prem hai amrit",
    }));
    assert.equal(d.lineId, 3);
    assert.equal(d.originalText, "प्रेम है अमृत");
    assert.equal(d.recognizedText, "prem hai amrit");
    assert.equal(d.hasDiscrepancy, true);
    assert.equal(d.confidencePct, 95);
    assert.equal(d.measured, true);
    assert.equal(d.estimated, false);
    assert.equal(d.window.label, "00:00:06.500 → 00:00:09.250");
    assert.equal(d.match, "whisperx");
  });
  it("marks estimated lines and non-word mismatches", () => {
    const d = lineDiscrepancy(cleanLine({
      timing: "estimated",
      heard_text: "प्रेम है अमृत",
      words: [{ word: "प्रेम", recognizedWord: "प्रेम" }, { word: "है", recognizedWord: "हे" }],
    }));
    assert.equal(d.estimated, true);
    assert.equal(d.measured, false);
    assert.equal(d.hasDiscrepancy, true);
    assert.equal(d.words[0].discrepancy, false);
    assert.equal(d.words[1].discrepancy, true);
  });
});

describe("discrepancySummary", () => {
  it("counts discrepancies, low confidence, estimated and measured lines", () => {
    const lines = [
      cleanLine({ line_id: 1, heard_text: "प्रेम है अमृत" }),            // clean
      cleanLine({ line_id: 2, heard_text: "प्रेम है अमृत", low_confidence: true }), // discrepancy (low conf)
      cleanLine({ line_id: 3, timing: "estimated" }),                      // estimated
    ];
    const s = discrepancySummary(lines);
    assert.equal(s.total, 3);
    assert.equal(s.discrepancies, 2);
    assert.equal(s.lowConfidence, 1);
    assert.equal(s.estimated, 1);
    assert.equal(s.measured, 2);
    assert.equal(s.clean, 1);
    assert.equal(s.pct, 67);
    assert.equal(s.fullyAligned, false);
  });
  it("reports fully aligned when there are no discrepancies", () => {
    const s = discrepancySummary([cleanLine(), cleanLine({ line_id: 2 })]);
    assert.equal(s.fullyAligned, true);
    assert.equal(s.pct, 0);
  });
  it("is safe on empty input", () => {
    const s = discrepancySummary([]);
    assert.equal(s.total, 0);
    assert.equal(s.discrepancies, 0);
    assert.equal(s.fullyAligned, false);
  });
});

describe("methodLabel", () => {
  it("labels lyrics_plus_audio as Method B", () => {
    assert.equal(methodLabel("lyrics_plus_audio"), "Method B (Original Lyrics + Audio)");
  });
  it("labels audio_only as Method A", () => {
    assert.equal(methodLabel("audio_only"), "Method A (Audio Only)");
  });
  it("defaults unknown to Method A", () => {
    assert.equal(methodLabel(null), "Method A (Audio Only)");
    assert.equal(methodLabel(""), "Method A (Audio Only)");
  });
});

// ---------------------------------------------------------------------------
// Static wiring — the lyrics save route stays server-side; the audit UI was
// removed together with the Audio Analysis tab (the synchronized timeline
// tab owns the audio step now).
// ---------------------------------------------------------------------------
describe("authoritative lyrics wiring (static)", () => {
  const serverSrc = fs.readFileSync(path.join(ROOT, "frontend", "server.mjs"), "utf8");
  const apiSrc = fs.readFileSync(path.join(ROOT, "frontend", "src", "api.ts"), "utf8");
  const pageSrc = fs.readFileSync(path.join(ROOT, "frontend", "src", "components", "DirectorPage.tsx"), "utf8");

  it("server stores the authoritative lyrics on the board (no schema migration)", () => {
    assert.ok(
      serverSrc.includes("/^\\/api\\/director\\/boards\\/[^/]+\\/lyrics$/"),
      "the lyrics save route is missing",
    );
    assert.ok(serverSrc.includes("board.input.originalLyricsInput = originalLyrics"), "lyrics are not persisted on the board");
  });

  it("api client exposes saveOriginalLyrics", () => {
    assert.ok(apiSrc.includes("export const saveOriginalLyrics"), "saveOriginalLyrics is missing");
  });

  it("the removed Audio Analysis tab is really gone from the Director flow", () => {
    assert.ok(!pageSrc.includes("AudioIntelligencePanel"), "the removed audio tab panel must not be imported");
    assert.ok(pageSrc.includes('"Audio Upload"'), "the synchronized timeline tab replaced it (renamed Audio Upload)");
  });
});
