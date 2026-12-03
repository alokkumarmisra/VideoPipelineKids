// 1) clamp line 64's fill so it never overlaps line 65's anchor
// 2) re-attach the WhisperX VAD vocal_activity (the import seam drops it)
// 3) prepare an idempotent correction payload that re-derives the master
import fs from "node:fs";

const backup = JSON.parse(fs.readFileSync(process.env.TEMP + "/opencode/shiv_tandav_backup_133107.json", "utf8"));
const board = JSON.parse(fs.readFileSync("director/shiv_tandav_new_story.json", "utf8"));
const lines = board.lyric_timeline.lines;

const l64 = lines.find((l) => l.line_id === 64);
const l65 = lines.find((l) => l.line_id === 65);
if (l64 && l65 && Number(l64.end_seconds) > Number(l65.start_seconds)) {
  l64.end_seconds = Math.max(Number(l64.start_seconds) + 0.2, Number(l65.start_seconds) - 0.01);
  console.log("clamped line 64 end to", l64.end_seconds);
}
const va = backup.lyric_timeline && backup.lyric_timeline.vocal_activity;
if (va && Array.isArray(va.segments) && va.segments.length) {
  board.lyric_timeline.vocal_activity = va;
  console.log("vocal_activity re-attached:", va.segments.length, "segments");
} else {
  console.log("WARNING: no vocal_activity in backup");
}
board.updatedAt = new Date().toISOString();
fs.writeFileSync("director/shiv_tandav_new_story.json", JSON.stringify(board, null, 2));
fs.writeFileSync("wx_rederive.json", JSON.stringify({ corrections: [{ line_id: 1, start_seconds: 2.727, end_seconds: 15.764 }] }));
console.log("board written; rederive payload ready");
