// Apply the DP-anchored windows (lines 1-87) as manual corrections through the
// designed seam: PUT /api/director/boards/:id/master-timeline
import fs from "node:fs";

const align = JSON.parse(fs.readFileSync("wx_align_result.json", "utf8")).lines;
const corrections = align
  .filter((o) => o.quality === "measured" && o.window)
  .map((o) => ({ line_id: o.line_id, start_seconds: +o.window[0].toFixed(3), end_seconds: +o.window[1].toFixed(3) }));
console.log("corrections:", corrections.length, "first:", JSON.stringify(corrections[0]), "last:", JSON.stringify(corrections[corrections.length - 1]));
fs.writeFileSync("wx_corrections.json", JSON.stringify({ corrections }));
