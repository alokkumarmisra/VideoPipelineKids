// TRIM the script to the sung half (user decision):
// - keep the full script in input.originalLyricsInputFull
// - input.originalLyricsInput = lines 1..88 (line 88 "त्रिशूल।" completes the
//   last sung sentence and gets the honest remaining-audio window 444.587-446.76)
// - timeline: drop rows >88, set line 88's estimated window, refresh stats
import fs from "node:fs";

const board = JSON.parse(fs.readFileSync("director/shiv_tandav_new_story.json", "utf8"));
const full = String(board.input.originalLyricsInput || "");
const allLines = full.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
console.log("full script lines:", allLines.length);

const KEEP = 88;
const trimmed = allLines.slice(0, KEEP).join("\n");
board.input.originalLyricsInputFull = full;
board.input.originalLyricsInput = trimmed;
board.input.lyricsTrimmed = { at: new Date().toISOString(), kept_lines: KEEP, dropped_lines: allLines.length - KEEP, reason: "audio covers lines 1-87 (+ त्रिशूल tail); lines 89-188 are not in the uploaded song" };
console.log("trimmed to", KEEP, "lines; full script kept in originalLyricsInputFull");

const t = board.lyric_timeline;
const before = t.lines.length;
t.lines = t.lines.filter((l) => Number(l.line_id) <= KEEP);
const l88 = t.lines.find((l) => Number(l.line_id) === 88);
if (l88) {
  l88.start_seconds = 444.587;
  l88.end_seconds = 446.76;
  l88.timing = "estimated";
  l88.match = "estimated";
  l88.words = [];
  console.log("line 88 window set: 444.587-446.76 (estimated — completes the last sung sentence)");
}
console.log("timeline lines:", before, "->", t.lines.length);
const timed = t.lines.filter((l) => Number.isFinite(Number(l.start_seconds)) && Number.isFinite(Number(l.end_seconds)));
t.stats = { ...t.stats, lines: t.lines.length, manual: t.lines.filter((l) => l.timing === "manual").length, measured: t.lines.filter((l) => l.timing === "measured").length, estimated: t.lines.filter((l) => l.timing === "estimated").length, matched: t.lines.filter((l) => l.match === "whisperx").length };
console.log("stats:", JSON.stringify(t.stats), "| timed lines:", timed.length, "/", t.lines.length);
// whisper transcript stays FULL (it is the audio truth); alignment source is the trimmed lyrics
board.updatedAt = new Date().toISOString();
fs.writeFileSync("director/shiv_tandav_new_story.json", JSON.stringify(board, null, 2));
fs.writeFileSync("wx_rederive.json", JSON.stringify({ corrections: [{ line_id: 1, start_seconds: 2.727, end_seconds: 15.764 }] }));
console.log("board written; rederive payload ready");
