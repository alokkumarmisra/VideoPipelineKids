// Movie shot clip renderer (Phase 5). Animates ONE approved keyframe with the
// existing LTX 2.5 i2v graph — no new workflow, no new model: the graph comes
// from workflows/ltx2_5_i2v.json via buildLtxGraph, and the job carries the
// prompt + settings the server built from the Phase 3 shot rows.
import fs from "node:fs";
import path from "node:path";
import { buildLtxGraph, download, firstVideoUrl, run, uploadToInput } from "../lib/comfy.mjs";

const arg = (key) => {
  const index = process.argv.indexOf(key);
  return index >= 0 ? process.argv[index + 1] : "";
};
const jobFile = arg("--job-file"), output = arg("--out");
if (!jobFile || !output) throw new Error("--job-file and --out are required");
const job = JSON.parse(fs.readFileSync(jobFile, "utf8"));
const settings = job.settings || {};
if (!job.prompt || !String(job.prompt).trim()) throw new Error("The shot clip has no saved prompt");
if (!job.keyframe) throw new Error("The shot clip has no keyframe to animate");
const keyframe = path.isAbsolute(job.keyframe) ? job.keyframe : path.resolve(process.cwd(), job.keyframe);
if (!fs.existsSync(keyframe)) throw new Error(`The shot keyframe is missing on disk: ${job.keyframe}`);
if (fs.existsSync(output)) throw new Error(`Refusing to overwrite existing clip: ${output}`);

// The keyframe is a generated Movie output — it must live in the Movie store.
const image = await uploadToInput(keyframe, `movie_keyframe_${job.shot_id || "shot"}`);
const graph = buildLtxGraph({
  prompt: job.prompt,
  image,
  duration: Number(settings.duration) || 3,
  fps: Number(settings.fps) || 16,
  ratio: settings.ratio || "16:9 (Widescreen)",
  megapixels: Number(settings.megapixels) || 0.5,
  prefix: job.prefix || `movie/clip/${job.job_id}`,
  negative: settings.negative,
});
const result = await run(graph, `movie-clip-${job.job_id}`);
const url = firstVideoUrl(result);
if (!url) throw new Error("ComfyUI returned no clip video");
fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
await download(url, output);
console.log(`[movie] ${JSON.stringify({
  job_id: job.job_id,
  kind: "clip",
  output,
  workflow: job.workflow || "ltx2_5_i2v",
  model: job.model || "",
  keyframe: job.keyframe,
  duration: Number(settings.duration) || 3,
  fps: Number(settings.fps) || 16,
  bytes: fs.statSync(output).size,
})}`);
