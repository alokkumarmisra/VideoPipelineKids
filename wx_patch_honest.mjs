// Interim honest state:
// - 15 in-gap lines get the DP interpolated windows (fills between measured anchors)
// - L88-188 (no audio evidence) get their windows REMOVED (untimed) pending the user's decision
// Then one idempotent correction call re-derives + persists the master from the patched lines.
import fs from "node:fs";

const align = JSON.parse(fs.readFileSync("wx_align_result.json", "utf8")).lines;
const board = JSON.parse(fs.readFileSync("director/shiv_tandav_new_story.json", "utf8"));
const lines = board.lyric_timeline.lines;

let patchedInGap = 0, untimed = 0;
for (const o of align) {
  const line = lines.find((l) => Number(l.line_id) === Number(o.line_id));
  if (!line) continue;
  if (line.timing === "manual") continue;           // keep the applied anchors
  if (o.quality === "estimated" && o.window && Number(o.line_id) <= 87) {
    // in-gap fill between measured anchors — honest interpolation
    line.start_seconds = +o.window[0].toFixed(3);
    line.end_seconds = +o.window[1].toFixed(3);
    line.timing = "estimated";
    line.match = "estimated";
    patchedInGap++;
  } else if (Number(o.line_id) >= 88) {
    // no audio evidence anywhere in the song — untimed until the user decides
    delete line.start_seconds;
    delete line.end_seconds;
    delete line.words;
    line.timing = "estimated";
    line.match = "unmatched";
    untimed++;
  }
}
console.log("in-gap patched:", patchedInGap, "tail untimed:", untimed);
// recompute honest stats
const all = board.lyric_timeline.lines;
const manual = all.filter((l) => l.timing === "manual").length;
const measured = all.filter((l) => l.timing === "measured").length;
const timed = all.filter((l) => Number.isFinite(Number(l.start_seconds)) && Number.isFinite(Number(l.end_seconds)));
board.lyric_timeline.stats = {
  ...board.lyric_timeline.stats,
  lines: all.length,
  measured,
  manual,
  estimated: all.length - manual - measured,
  matched: all.filter((l) => l.match === "whisperx").length,
};
console.log("stats:", JSON.stringify(board.lyric_timeline.stats));
board.updatedAt = new Date().toISOString();
fs.writeFileSync("director/shiv_tandav_new_story.json", JSON.stringify(board, null, 2));
console.log("board written");
// correction payload to force a master re-derive (idempotent: line 1 same values)
const l1 = align.find((o) => o.line_id === 1);
fs.writeFileSync("wx_rederive.json", JSON.stringify({ corrections: [{ line_id: 1, start_seconds: +l1.window[0].toFixed(3), end_seconds: +l1.window[1].toFixed(3) }] }));
console.log("rederive payload ready");
