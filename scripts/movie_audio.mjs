// Movie shot audio renderer (Phase 5). Narration and character dialogue are
// spoken by the SAME Edge-TTS provider the studio already uses for dialogue
// beats (lib/tts.mjs) — no new provider, no voice cloning. The server probes
// the CLI before queueing; this script fails honestly if it vanished since.
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_VOICE, synthesizeSpeech, edgeTtsAvailable } from "../lib/tts.mjs";

const arg = (key) => {
  const index = process.argv.indexOf(key);
  return index >= 0 ? process.argv[index + 1] : "";
};
const jobFile = arg("--job-file"), output = arg("--out");
if (!jobFile || !output) throw new Error("--job-file and --out are required");
const job = JSON.parse(fs.readFileSync(jobFile, "utf8"));
const availability = edgeTtsAvailable();
if (!availability.ok) throw new Error(availability.detail);

const text = String(job.text || "").trim();
if (!text) throw new Error(`The ${job.kind || "audio"} job has no text to speak`);
const result = synthesizeSpeech({
  voice: String(job.voice || "").trim() || DEFAULT_VOICE,
  text,
  outFile: output,
  rate: job.rate,
  pitch: job.pitch,
});
if (!result.bytes) throw new Error("edge-tts produced no audio file");
console.log(`[movie] ${JSON.stringify({
  job_id: job.job_id,
  kind: job.kind || "narration",
  output,
  provider: "edge-tts",
  model: result.voice,
  speaker: job.speaker || "",
  chars: text.length,
  bytes: result.bytes,
})}`);
