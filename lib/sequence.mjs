// Shared character-sequence pipeline (version-aware).
// Both scripts/character_sequence.mjs (LTX) and character_sequence_wan.mjs (Wan)
// are thin wrappers around runSequence() — they only differ in the clip builder.
//
// Versioning: regenerating an asset writes a new _vN file and never overwrites
// old versions. state.json (see lib/sequence_state.mjs) records which version
// is "main" per asset; stitch() always concatenates the selected mains.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  run, download, uploadToInput, firstImageUrl, firstVideoUrl, firstAudioUrl,
  buildAceSongGraph, hashSeed,
  withQualityMotion,
} from "./comfy.mjs";
import {
  loadState, nextVersion, resolveMain, setMain, versionsOf,
  nextFinalVersion, getKeyframeRefFrom, setKeyframeRefFrom, isPinnedState,
} from "./sequence_state.mjs";
import { normalizeClipToSpec, probeClipSpec } from "./lipsync.mjs";
import { fileSlug } from "./variant.mjs";
import { genBeatAudio, dialogueWavFile, audioDuration } from "./tts.mjs";
import { FFMPEG, FFPROBE } from "./ffmpeg.mjs";
import {
  assembleTimelineFinal, buildTimelineAssemblyPlan, resolveMasterAudio,
  usePlainAbsoluteWindows,
} from "./final_timeline.mjs";

function dialogueLinesOf(beat) {
  const d = beat && Array.isArray(beat.dialogue) ? beat.dialogue : [];
  return d.filter((x) => x && String(x.line || "").trim());
}

// ---------------------------------------------------------------- consistency
// Beat image requests are isolated from the Generate Reference section:
// only the beat's saved prompt (and any beat-specific approved asset pixels)
// can guide its keyframe. The project-wide reference prompt/image is used by
// the explicit reference workflow only. Clips still carry the fidelity lock.

/**
 * Clip fidelity lock: the i2v model must only animate THIS scene's own
 * keyframe image — never redesign, restyle, morph or distort it — at 8k
 * clarity. The clip's frame 0 must match the scene's keyframe image.
 */
export const CLIP_FIDELITY_SUFFIX =
  "Keep the exact character, face, clothing, colors, lighting and background from the input image — do not redesign, restyle or change anything; animate natural motion only, highly clear 8k uhd quality, smooth natural motion, no distortion, no distorted faces, no deformed faces, no morphing, no flicker, no extra limbs, no blurry, no low quality";

/**
 * Preserve the beat's saved image prompt exactly. Generate Reference section
 * text and project-wide character metadata never get appended to a scene
 * image request.
 */
export function keyframePromptFor(beatImage) {
  return String(beatImage ?? "");
}

/**
 * Motion prompt with the fidelity + quality lock appended unless already
 * present. The motion animates THIS scene's own keyframe only.
 */
export function motionPromptFor(motion) {
  const t = String(motion || "").trim();
  if (!t) return CLIP_FIDELITY_SUFFIX;
  const hasFidelity = t.toLowerCase().includes("animate natural motion only");
  const hasQuality = /8k uhd quality|no distortion|no morphing/i.test(t);
  if (hasFidelity && hasQuality) return t;
  if (hasFidelity) return withQualityMotion(t);
  return `${t}, ${CLIP_FIDELITY_SUFFIX}`;
}

/**
 * Text-continuity wording for connected movies/documentaries (devotional
 * Shiv/Ram/Krishna cuts): prompt suffix on beats N>1 so the i2v model holds
 * the same face/clothing/lighting and animates forward instead of cutting.
 * Pixels always stay per-scene (every clip animates its own keyframe) — this
 * suffix is wording only, never a cross-scene frame input.
 */
export const CHAIN_MOTION_SUFFIX =
  "seamless continuation from the previous shot's last frame — hold the exact same character, face, clothing, colors, lighting and background from the input image, no cut, no scene jump, smooth continuous motion forward";

function probeDuration(file) {
  try {
    const out = execFileSync(FFPROBE,
      ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file],
      { encoding: "utf8" }).trim();
    const dur = Number(out);
    return Number.isFinite(dur) && dur > 0 ? dur : 0;
  } catch { return 0; }
}

/** Dub fallback: mux the dialogue voice onto the clip (looped to fit) when
 *  true lip-sync is unavailable — the beat still speaks with the right voice
 *  and length. Stored as a new clip version + clip main, same convention.
 *  Normalized to the pre-sync clip's concat spec (AAC 48kHz stereo — the TTS
 *  wav is 16kHz mono) so the `-c copy` final-cut stitch stays safe. */
function muxVoiceOntoClip({ outDir, prefix, n, title, clipFile, wavFile, tag }) {
  const clipPath = path.join(outDir, clipFile);
  const wavPath = path.join(outDir, wavFile);
  const audioDur = probeDuration(wavPath);
  if (!audioDur) throw new Error(`dialogue dub: unreadable audio ${wavFile}`);
  const target = Math.ceil((audioDur + 0.25) * 10) / 10;
  const spec = probeClipSpec(clipPath);
  const vf = (spec && spec.width && spec.height)
    ? ["-vf", `scale=${spec.width}:${spec.height},fps=${spec.fps || 24}`] : [];
  const work = path.join(outDir, `dub_tmp_${n}`);
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  try {
    const cover = path.join(work, "cover.mp4");
    const clipDur = probeDuration(clipPath);
    let src = clipPath;
    if (clipDur < target) {
      const reps = Math.max(2, Math.ceil(target / Math.max(clipDur, 0.1)) + 1);
      const list = `${cover}.list.txt`;
      fs.writeFileSync(list,
        Array(reps).fill(`file '${clipPath.replace(/'/g, "'\\''")}'`).join("\n") + "\n");
      execFileSync(FFMPEG, ["-y", "-v", "error", "-f", "concat", "-safe", "0",
        "-i", list, "-t", String(target), "-c", "copy", cover]);
      try { fs.unlinkSync(list); } catch { /* keep going */ }
      src = cover;
    }
    const v = nextVersion(outDir, prefix, "clip", n, ".mp4", title);
    const dest = path.join(outDir, v === 1
      ? `${prefix}_clip${n}_${fileSlug(title)}.mp4`
      : `${prefix}_clip${n}_${fileSlug(title)}_v${v}.mp4`);
    execFileSync(FFMPEG, ["-y", "-v", "error", "-i", src, "-i", wavPath,
      "-map", "0:v", "-map", "1:a", ...vf, "-c:v", "libx264", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest", dest]);
    const mainFile = path.basename(dest);
    setMain(outDir, prefix, "clip", n, title, mainFile, { pinned: false });
    console.log(`${tag} beat ${n} dialogue dubbed (voice muxed) -> ${mainFile}`);
    console.log(`[asset] ${JSON.stringify({ kind: "video", file: mainFile, stage: "clip", index: n, dubbed: true })}`);
    return mainFile;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** Strip engine/format suffixes to get the base project name. */
function baseProjectOf(prefix) {
  let s = String(prefix || "");
  if (s.endsWith("_vertical")) s = s.slice(0, -"_vertical".length);
  if (s.endsWith("_wan")) s = s.slice(0, -"_wan".length);
  return s;
}

/**
 * Pin the sampler seed of a built graph so the same asset+version always
 * renders from the same noise (faces drift less between scenes).
 * Flux 2 Klein exposes it on node "75:73" (noise_seed). The Flux.1-dev
 * workflows (text-to-image / reference-image) are left ALONE — their graphs
 * ship a random seed ("randomize") and are used exactly as authored.
 */
function pinSeed(graph, seed) {
  if (graph["75:73"] && graph["75:73"].inputs) graph["75:73"].inputs.noise_seed = seed;
  return graph;
}

/**
 * Resolve the reference image every keyframe must anchor on: the version
 * selected as "main" in this output dir, falling back to the main ref of a
 * sibling dir (same project, other engine/format) so an upload once covers
 * ltx/wan/vertical runs. Returns { file, fullPath, fromDir? } with
 * file=null when no reference exists anywhere yet.
 */
export function resolveRefForRun(outDir, prefix) {
  // Explicit deselect (gallery main toggled off): no reference input at all —
  // not even a sibling cut's. Reference pixels only condition generation
  // again after an explicit pick / upload / fresh generation.
  try {
    if (loadState(outDir).refOff) return { file: null, fullPath: null };
  } catch { /* fall through to normal resolution */ }
  const own = resolveMain(outDir, prefix, "ref", 0, ".png", null, loadState(outDir));
  if (own && fs.existsSync(path.join(outDir, own))) {
    return { file: own, fullPath: path.join(outDir, own) };
  }
  try {
    const parent = path.dirname(outDir);
    const base = baseProjectOf(prefix);
    for (const suffix of ["", "_wan", "_vertical", "_wan_vertical"]) {
      const dirName = `${base}${suffix}`;
      if (dirName === prefix) continue;
      const dir = path.join(parent, dirName);
      if (!fs.existsSync(dir)) continue;
      const f = resolveMain(dir, dirName, "ref", 0, ".png", null, loadState(dir));
      if (f && fs.existsSync(path.join(dir, f))) {
        return { file: f, fullPath: path.join(dir, f), fromDir: dirName };
      }
    }
  } catch { /* no fallback — pure text-to-image */ }
  return { file: null, fullPath: null };
}

/**
 * Is beat n's keyframe already done and, when it has a per-scene reference,
 * still valid under that reference? Project-wide Generate Reference data is
 * deliberately ignored. Full Generate remains missing-only.
 */
export function keyframeUpToDate(outDir, prefix, index, title, refMain) {
  if (!versionsOf(outDir, prefix, "seq", index, ".png", title).length) return false;
  // Null means this scene has no per-scene reference. Ignore old provenance
  // from the project-wide Generate Reference section in that mode.
  if (refMain == null) return true;
  const builtFrom = getKeyframeRefFrom(outDir, index);
  return builtFrom == null || builtFrom === refMain;
}

/**
 * Run (or resume) the full character sequence.
 * @param {object} o
 *   scenario, outDir, prefix, tag, cfg,
 *   buildRef(prompt)            -> Flux graph for the reference image
 *   buildKeyframe(prompt, i, refImage?) -> Flux graph for beat i (1-based;
 *     refImage = ComfyUI input-folder filename of the reference visual,
 *     null = no reference yet, fall back to pure text-to-image)
 *   buildClip(motion, image, i) -> i2v graph for beat i
 *   videoNode                   -> SaveVideo node id (LTX "75", Wan "56")
 *   regen?: { kind: "ref"|"keyframe"|"clip", index: number }  -> generate only this asset
 */
export async function runSequence({
  scenario, outDir, prefix, tag, cfg,
  buildRef, buildKeyframe, buildClip, videoNode, regen,
  noDialogue = false,
  nativeAudio = false,
  chain = false,
  imageMode: imageModeOpt,
}) {
  // --chain (or cfg.chainContinuity): chained beats carry "seamless
  // continuation" TEXT wording in their motion prompts. Pixels always stay
  // per-scene (every clip animates its own keyframe). Explicit flag wins;
  // scenario config opts in devotional boards automatically
  // (see lib/documentary.mjs boardToScenario).
  chain = !!(chain || cfg.chain === true || cfg.chainContinuity === true);
  if (chain) {
    console.log(`${tag} continuity: CHAINED wording — clips carry seamless-continuation text but still animate their own keyframes`);
  }
  const seq = cfg.sequence;
  const N = seq.length;
  const finalBase = `${prefix}_final.mp4`;
  // Every stitch writes a NEW final-cut version (v1 = <prefix>_final.mp4,
  // vN = <prefix>_final_vN.mp4) and never overwrites previous stitches.
  const nextFinalPath = () => {
    const v = nextFinalVersion(outDir, prefix);
    return path.join(outDir, v === 1 ? finalBase : `${prefix}_final_v${v}.mp4`);
  };

  const asset = (kind, file, stage, index) =>
    console.log(`[asset] ${JSON.stringify({ kind, file, stage, index })}`);
  const nativeAudioMarker = path.join(outDir, ".ltx-native-audio-v1");
  const refreshLegacyDialogueClips = nativeAudio && !fs.existsSync(nativeAudioMarker);

  // Only Flux 2 Klein (`flux`) supports the existing img2img anchor input.
  const imageMode = imageModeOpt ?? cfg.imageMode ?? "flux_text_image";
  if (imageMode !== "flux" && seq.some((beat) => beat && beat.reference_image_path)) {
    console.log(`${tag} approved Director asset images are attached; select Flux 2 Klein to use per-scene pixel references (the selected workflow accepts prompt text only)`);
  }

  // force=true (regen) always writes a fresh version; force=false (full run)
  // skips the asset when any version already exists on disk (resume).
  // A freshly generated version always becomes the selected main (regen v4
  // with v1/v2/v3 on disk selects v4); skips keep the current selection.
  const genRef = async (force = false) => {
    let newFile = null;
    if (imageMode === "flux" && !force) {
      console.log(`${tag} reference — imageMode is "flux", skipping reference generation (pure text-to-image)`);
    } else if (!force && versionsOf(outDir, prefix, "ref", 0, ".png").length) {
      console.log(`${tag} reference — already generated, skipping`);
    } else {
      const v = nextVersion(outDir, prefix, "ref", 0, ".png");
      const dest = path.join(outDir, v === 1 ? `${prefix}_ref.png` : `${prefix}_ref_v${v}.png`);
      if (fs.existsSync(dest)) {
        console.log(`${tag} reference — v${v} exists, skipping`);
      } else {
        console.log(`${tag} reference image (v${v})...`);
        const refGraph = buildRef(cfg.referencePrompt);
        pinSeed(refGraph, hashSeed(`${prefix}:ref:v${v}`));
        const entry = await run(refGraph);
        await download(firstImageUrl(entry), dest);
        newFile = path.basename(dest);
      }
    }
    // A freshly generated version NEVER selects itself: reference input is
    // explicit-only (checkbox / click / upload), so the new file just lists
    // in the gallery and the previous pick (or none) stays in effect.
    // A skip keeps the current pick untouched.
    const refState = loadState(outDir);
    if (newFile) {
      asset("image", newFile, "reference");
      return;
    }
    const resolved = resolveMain(outDir, prefix, "ref", 0, ".png", null, refState);
    if (resolved == null) {
      console.log(refState.refOff
        ? `${tag} reference — deselected, skipping (keyframes run text-only)`
        : `${tag} reference — no version selected, skipping (keyframes run text-only)`);
      return;
    }
    const mainFile = path.basename(resolved);
    setMain(outDir, prefix, "ref", 0, null, mainFile, { pinned: isPinnedState(refState, "ref", 0) });
    asset("image", mainFile, "reference");
  };

  const genKeyframe = async (i, force = false) => {
    const n = i + 1;
    // Scene keyframes never consume the project-wide Generate Reference
    // prompt or image. Only references attached directly to this beat (such
    // as approved Director assets) can provide image conditioning.
    // Resume rule (pure missing-only): a full Generate never regenerates an
    // existing version. Per-scene approved reference changes can be checked
    // explicitly; project-wide reference changes are irrelevant to keyframes.
    const identityFree = seq[i].identity_free === true;
    const sceneReferencePaths = !identityFree && imageMode === "flux"
      ? [...new Set([
        ...(Array.isArray(seq[i].reference_images) ? seq[i].reference_images : []).map((item) => String(item && item.path || "").trim()).filter(Boolean),
        String(seq[i].reference_image_path || "").trim(),
      ].filter((file) => file && fs.existsSync(file)))]
      : [];
    const useSceneReference = sceneReferencePaths.length > 0;
    const refMain = identityFree || !useSceneReference ? null : sceneReferencePaths.map((file) => `asset:${file}`).join("|");
    const anchorPaths = identityFree ? [] : sceneReferencePaths;
    const anchorLabel = useSceneReference ? `approved scene assets (${sceneReferencePaths.length})` : "none (text-to-image)";
    if (!keyframeUpToDate(outDir, prefix, n, seq[i].title, refMain)) {
      console.log(`${tag} keyframe ${n}/${N} (${seq[i].title}) — already generated, skipping (per-scene reference changed; --regen keyframe ${n} to rebuild)`);
    } else {
      console.log(`${tag} keyframe ${n}/${N} (${seq[i].title}) — already generated, skipping`);
    }
    let generated = force;
    let newFile = null;
    if (!force && versionsOf(outDir, prefix, "seq", n, ".png", seq[i].title).length) {
      // skip — any version on disk counts as done (pure resume)
    } else {
      const v = nextVersion(outDir, prefix, "seq", n, ".png", seq[i].title);
      const dest = path.join(outDir, v === 1 ? `${prefix}_seq${n}_${fileSlug(seq[i].title)}.png` : `${prefix}_seq${n}_${fileSlug(seq[i].title)}_v${v}.png`);
      if (!force && fs.existsSync(dest)) {
        console.log(`${tag} keyframe ${n}/${N} — v${v} exists, skipping`);
      } else {
        // Anchor only on this beat's approved references. The project-wide
        // Generate Reference section never supplies pixels to scene requests.
        let refInputs = [];
        if (anchorPaths.length) {
          for (let refIndex = 0; refIndex < anchorPaths.length; refIndex += 1) {
            const anchorPath = anchorPaths[refIndex];
            if (!fs.existsSync(anchorPath)) {
              throw new Error(`[${tag}] scene ${n} missing reference image: ${anchorPath}`);
            }
            const uploaded = await uploadToInput(anchorPath, `${prefix}_kfAnchor${n}_${refIndex + 1}`);
            const meta = (Array.isArray(seq[i].reference_images) ? seq[i].reference_images : []).find((item) => String(item?.path || "") === String(anchorPath)) || {};
            refInputs.push({
              image: uploaded,
              path: anchorPath,
              id: meta.reference_id || meta.asset_id || meta.id || `ref_${refIndex + 1}`,
              asset_id: meta.asset_id || null,
              category: meta.category || meta.type || "reference",
              type: meta.type || meta.category || "reference",
              strength: meta.reference_strength ?? meta.strength ?? 1,
            });
          }
          console.log(`[${tag}] scene ${n} reference plan: ${refInputs.map((r) => `${r.id}(${r.category},strength=${r.strength})`).join(", ")}`);
        } else {
          console.log(`${tag} keyframe ${n}/${N} — no reference yet, text-to-image only`);
        }
        console.log(`${tag} keyframe ${n}/${N} (${seq[i].title}, v${v}) from ${anchorLabel}...`);
        // Character consistency: pin the sampler seed per beat+version
        // (deterministic — same inputs reproduce, a regen takes a fresh take)
        // instead of pure random, so faces drift less between scenes.
        // Overridden post-build (both Flux graphs sample at 75:73), so the
        // buildKeyframe(prompt, i, refImage) shape stays untouched.
        const kfPrompt = keyframePromptFor(seq[i].image);
        const kfGraph = buildKeyframe(kfPrompt, i, refInputs.length > 1 ? refInputs : (refInputs[0] || null));
        pinSeed(kfGraph, hashSeed(`${prefix}:kf${n}:v${v}`));
        const entry = await run(kfGraph);
        await download(firstImageUrl(entry), dest);
        generated = true;
        newFile = path.basename(dest);
      }
      // Record the global or per-scene approved reference used by this version.
      setKeyframeRefFrom(outDir, n, refMain);
    }
    // A freshly generated version becomes the selected main (regen v4 with
    // v1/v2/v3 on disk selects v4); skips keep the current selection and its
    // pin (see genRef — a skip must never silently unpin a user's pick).
    const kfState = loadState(outDir);
    const mainFile = newFile ?? path.basename(resolveMain(outDir, prefix, "seq", n, ".png", seq[i].title, kfState));
    setMain(outDir, prefix, "seq", n, seq[i].title, mainFile, { pinned: newFile ? false : isPinnedState(kfState, "seq", n) });
    asset("image", mainFile, "keyframe", n);
    return generated;
  };

  const genClip = async (i, force = false) => {
    const n = i + 1;
    const beat = seq[i];
    const lines = noDialogue ? [] : dialogueLinesOf(beat);
    const ttsCfg = cfg.tts && typeof cfg.tts === "object" ? cfg.tts : {};
    // DIALOGUE-FIRST (Generate includes voice + lip-sync): synthesize the
    // voice BEFORE the clip request so the ComfyUI duration is sized from the
    // REAL audio length (long lines -> long clips, short lines stay short).
    // Resumable like every other asset (existing wav is kept). Best-effort:
    // a missing edge-tts binary warns and the beat stays silent instead of
    // failing the whole run.
    let wavBase = null;
    if (lines.length && !nativeAudio) {
      try {
        const r = genBeatAudio({ outDir, prefix, n, title: beat.title, dialogue: lines, ttsCfg, tag, beat });
        wavBase = r.file;
      } catch (e) {
        console.log(`${tag} beat ${n} dialogue voice skipped: ${String(e.message || e).slice(0, 200)}`);
        wavBase = null;
      }
    }
    let newFile = null;
    if (!force && !(refreshLegacyDialogueClips && lines.length) && versionsOf(outDir, prefix, "clip", n, ".mp4", beat.title).length) {
      console.log(`${tag} clip ${n}/${N} (${beat.title}) — already generated, skipping`);
    } else {
      const v = nextVersion(outDir, prefix, "clip", n, ".mp4", beat.title);
      const dest = path.join(outDir, v === 1 ? `${prefix}_clip${n}_${fileSlug(beat.title)}.mp4` : `${prefix}_clip${n}_${fileSlug(beat.title)}_v${v}.mp4`);
      if (fs.existsSync(dest)) {
        console.log(`${tag} clip ${n}/${N} — v${v} exists, skipping`);
      } else {
        // Same-scene linkage (mandatory): a clip is ALWAYS generated from
        // its OWN keyframe main image. Starting beat N from beat N-1's last
        // frame made the video show the wrong scene/face/location versus the
        // displayed keyframe image — that pixel chaining is removed. Chain
        // mode now contributes TEXT continuity only (CHAIN_MOTION_SUFFIX
        // wording), while pixels stay strictly per-scene: frame 0 of clip N
        // == keyframe N.
        // Fidelity lock first: the clip must animate its keyframe, never
        // redesign the character — a motion-only beat without the lock lets
        // the i2v model drift off the reference look.
        let motion = motionPromptFor(beat.motion);
        if (chain && n > 1 && !/seamless continuation/i.test(String(motion || ""))) {
          motion = `${String(motion || "").trim()}${String(motion || "").trim() ? ", " : ""}${CHAIN_MOTION_SUFFIX}`;
        }
        const kfFile = resolveMain(outDir, prefix, "seq", n, ".png", beat.title, loadState(outDir));
        if (!kfFile) throw new Error(`no keyframe for beat ${n} — generate it first`);
        const startLabel = kfFile;
        console.log(`${tag} i2v clip ${n}/${N} (${beat.title}, v${v}) from own keyframe ${startLabel}...`);
        const inputName = await uploadToInput(path.join(outDir, kfFile), `${prefix}_kf${n}`);
        // buildClip reads beatTargetDuration live, so the wav synthesized
        // above already grew this request to the dialogue length.
        // LTX-2.5 generates audio natively from the same positive prompt.
        // Include the storyboard's spoken lines as an audio instruction; do
        // not synthesize or mux a separate Edge-TTS track in this mode.
        const nativePrompt = nativeAudio && lines.length
          ? `${motion}\n\nNative audio: include the following spoken dialogue clearly and in order, with the named speaker(s), natural delivery, and no additional words: ${lines.map((d) => `${d.speaker}: "${d.line}"`).join("; ")}`
          : motion;
        const entry = await run(buildClip(nativePrompt, inputName, i), `clip${n}`);
        await download(firstVideoUrl(entry, videoNode), dest);
        newFile = path.basename(dest);
      }
    }
    // A freshly generated version becomes the selected main (so the next
    // stitch uses it); skips keep the current selection and its pin.
    const clipState = loadState(outDir);
    let mainFile = newFile ?? path.basename(resolveMain(outDir, prefix, "clip", n, ".mp4", beat.title, clipState));
    setMain(outDir, prefix, "clip", n, beat.title, mainFile, { pinned: newFile ? false : isPinnedState(clipState, "clip", n) });
    asset("video", mainFile, "clip", n);
    // DIALOGUE-SECOND: lip-sync the clip to its voice so Generate lands
    // talking videos directly (no separate pass needed). A synced take is a
    // new clip version + clip main. Best-effort with honest fallback:
    // Easy-Wav2Lip when installed (true lip-sync, frontal close-ups pass its
    // face check), else the voice muxed over the clip (dubbed — speaks with
    // the right voice/length, no mouth movement). Skipped when the main is
    // already newer than the wav (resume: already synced).
    if (lines.length && wavBase) {
      let synced = false;
      try {
        const wavT = fs.statSync(path.join(outDir, wavBase)).mtimeMs;
        const clipT = fs.statSync(path.join(outDir, mainFile)).mtimeMs;
        synced = clipT + 1 >= wavT && !newFile;
      } catch { synced = false; }
      if (!synced) {
        try {
          const { lipSyncBeat } = await import("./lipsync.mjs");
          mainFile = lipSyncBeat({ outDir, prefix, n, title: beat.title, clipFile: mainFile, wavFile: wavBase, tag });
        } catch (e) {
          console.log(`${tag} beat ${n} lip-sync unavailable (${String(e.message || e).slice(0, 160)}) — dubbing voice instead`);
          try {
            mainFile = muxVoiceOntoClip({ outDir, prefix, n, title: beat.title, clipFile: mainFile, wavFile: wavBase, tag });
          } catch (e2) {
            console.log(`${tag} beat ${n} dialogue dub failed: ${String(e2.message || e2).slice(0, 200)} — keeping silent clip`);
          }
        }
      }
    }
  };

  // --regen: generate a single asset (or its downstream chain) and re-stitch.
  const stitch = async (requireAll = true) => {
    const st = loadState(outDir);
    const picks = [];
    for (let i = 0; i < seq.length; i++) {
      const file = resolveMain(outDir, prefix, "clip", i + 1, ".mp4", seq[i].title, st);
      if (!file) {
        if (requireAll) throw new Error(`no clip for beat ${i + 1} (${seq[i].title}) — generate it before stitching`);
        console.log(`${tag} final cut skipped — beat ${i + 1} (${seq[i].title}) has no clip yet`);
        return false;
      }
      picks.push(file);
    }
    // No scenes (or nothing stitchable) — never feed an empty list to
    // ffmpeg (it exits non-zero and fails the whole run, e.g. a reference
    // batch on a project with no beats yet).
    if (!picks.length) {
      console.log(`${tag} final cut skipped — no scenes to stitch yet`);
      return false;
    }
    const finalPath = nextFinalPath();
    const finalFile = path.basename(finalPath);
    await finalizeFinalCut({
      outDir, prefix, cfg, picks, finalPath, tag,
      fallbackDuration: seq.reduce((n, s) => n + (Number(s.duration) || 3), 0),
    });
    return finalFile;
  };
  if (regen) {
    const { kind, index } = regen;
    if (kind === "ref") await genRef(true);
    else {
      if (index < 1 || index > N) throw new Error(`beat ${index} out of range (1..${N})`);
      if (kind === "keyframe") {
        await genKeyframe(index - 1, true);
      } else if (kind === "clip") await genClip(index - 1, true);
      else throw new Error(`unknown regen kind: ${kind}`);
    }
    const finalFile = await stitch(false);
    if (finalFile) asset("video", finalFile, "final");
    console.log(`${tag} DONE`);
    return;
  }

  // Full run (resumable, missing-only: assets that already have a version on
  // disk are skipped, so a re-run only generates what is missing, then
  // stitches). A newly built keyframe forces its own clip to build too
  // (same scene only). Reference generation remains an explicit reference
  // action and is never triggered by a scene generation run.
  console.log(`${tag} keyframe prompts use each beat's saved image prompt; project Generate Reference data is excluded${chain ? "; clip continuity uses wording only, pixels stay per-scene" : ""}`);
  // Resume marker (log/Terminal only — the skips below do the actual work):
  // after Stop -> Generate the run visibly continues from the first scene
  // still missing a keyframe or clip version instead of looking like a
  // scene-1 restart. Pure disk check: any version on disk counts as done.
  {
    const sceneDone = (i) =>
      versionsOf(outDir, prefix, "seq", i + 1, ".png", seq[i].title).length > 0 &&
      versionsOf(outDir, prefix, "clip", i + 1, ".mp4", seq[i].title).length > 0;
    const firstMissing = seq.findIndex((_, i) => !sceneDone(i));
    if (firstMissing > 0) {
      console.log(`[resume] ${JSON.stringify({ from: firstMissing + 1, total: N })}`);
    }
  }
  const kfRegen = new Set();
  for (let i = 0; i < N; i++) {
    // Per-scene pixels: keyframes never chain, so a regen affects only its
    // own beat (no downstream cascade).
    if (await genKeyframe(i)) kfRegen.add(i + 1);
  }
  // Per-scene pixels: a clip starts from its OWN keyframe, so a keyframe
  // change forces only its own clip — never later beats.
  const clipChanged = async (i, force, reason) => {
    if (reason) console.log(reason);
    const before = versionsOf(outDir, prefix, "clip", i + 1, ".mp4", seq[i].title).length;
    await genClip(i, force);
    const after = versionsOf(outDir, prefix, "clip", i + 1, ".mp4", seq[i].title).length;
    return force || after > before;
  };
  for (let i = 0; i < N; i++) {
    if (kfRegen.has(i + 1)) {
      await clipChanged(i, true,
        `${tag} clip ${i + 1}/${N} (${seq[i].title}) — keyframe changed, regenerating...`);
    } else {
      await genClip(i);
    }
  }
  if (refreshLegacyDialogueClips && !noDialogue) {
    fs.writeFileSync(nativeAudioMarker, "LTX native audio enabled\n");
    console.log(`${tag} replaced cached dialogue clips with LTX-native audio takes`);
  }
  const finalFile = await stitch();
  if (finalFile) asset("video", finalFile, "final");
  console.log(`${tag} DONE`);
}

/**
 * Concat-safe final-cut stitch.
 *
 * The fast path is the historical `ffmpeg concat -c copy` (lossless, instant)
 * — valid only when every picked clip shares codec/resolution/fps/pix_fmt AND
 * audio layout. Lip-synced takes used to break that invariant (Wav2Lip muxes
 * the raw 16kHz mono TTS wav; takes now self-normalize on creation, but
 * legacy takes and mixed engine/format projects can still mismatch), which
 * showed up as a final cut that freezes/corrupts exactly at the mismatched
 * beat while the single-clip download plays fine.
 *
 * When the picks are uniform the behavior is byte-for-byte the old path.
 * Otherwise only the mismatched picks are re-encoded into a temp dir to the
 * first clip's video spec (+ AAC 48kHz stereo when ANY pick carries audio,
 * silent-filled for picks without it, so voices are never stripped), then the
 * same `-c copy` concat runs over the uniform list.
 */
export function stitchFiles({ outDir, picks, finalPath, tag }) {
  const abs = picks.map((f) => path.join(outDir, f));
  const specs = abs.map((f) => probeClipSpec(f));
  const base = specs[0];
  const same = (s) => !!(s && base &&
    s.width === base.width && s.height === base.height &&
    Math.abs(s.fps - base.fps) < 0.02 &&
    s.pixFmt === base.pixFmt && s.vcodec === base.vcodec &&
    s.hasAudio === base.hasAudio && s.sampleRate === base.sampleRate &&
    s.channels === base.channels && s.acodec === base.acodec);
  let listFiles = abs;
  let tmpDir = null;
  if (!base || !specs.every(same)) {
    const wantAudio = specs.some((s) => s && s.hasAudio);
    const refW = (base && base.width) || 960;
    const refH = (base && base.height) || 512;
    const refFps = (base && base.fps) || 24;
    console.log(`${tag} clips differ in codec/audio params — normalizing mismatched takes to ${refW}x${refH}@${refFps}${wantAudio ? " + AAC 48kHz stereo" : ""} before stitch...`);
    tmpDir = path.join(outDir, "stitch_norm_tmp");
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    const vf = `scale=${refW}:${refH},fps=${refFps}`;
    listFiles = abs.map((f, i) => {
      if (specs[i] && same(specs[i])) return f;
      const tmp = path.join(tmpDir, `norm${i}.mp4`);
      const s = specs[i];
      if (s && !s.hasAudio && !wantAudio) {
        execFileSync(FFMPEG, ["-y", "-v", "error", "-i", f,
          "-vf", vf, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", tmp]);
      } else if (!s || !s.hasAudio) {
        // Silent pick in a voiced project — inject silent stereo so the
        // concat layout stays identical (voices elsewhere are preserved).
        execFileSync(FFMPEG, ["-y", "-v", "error", "-i", f,
          "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
          "-map", "0:v", "-map", "1:a", "-vf", vf,
          "-c:v", "libx264", "-pix_fmt", "yuv420p",
          "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest", tmp]);
      } else {
        normalizeClipToSpec(f, tmp, { width: refW, height: refH, fps: refFps });
        if (!wantAudio) {
          const stripped = tmp + ".v.mp4";
          execFileSync(FFMPEG, ["-y", "-v", "error", "-i", tmp,
            "-c:v", "copy", "-an", stripped]);
          fs.renameSync(stripped, tmp);
        }
      }
      return tmp;
    });
  }
  try {
    const list = path.join(outDir, "concat_list.txt");
    fs.writeFileSync(list,
      listFiles.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join("\n") + "\n");
    execFileSync(FFMPEG, ["-y", "-v", "error", "-f", "concat", "-safe", "0",
      "-i", list, "-c", "copy", finalPath], { stdio: "inherit" });
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return path.basename(finalPath);
}

/**
 * Music beds cost one extra ComfyUI job per project, so they are OPT-IN now:
 * cfg.musicBed === true (or --music-bed in the runners). A supplied master
 * song/sourceAudio always wins. cfg.skipMusicBed is a hard off switch.
 */
export function musicBedEnabled(cfg) {
  if (!cfg || cfg.musicBed !== true || cfg.skipMusicBed === true) return false;
  if (!String(cfg.musicStyle || "").trim()) return false;
  return !(cfg.song || cfg.sourceAudio)?.file;
}

/** Generate/reuse an optional ACE-Step instrumental and mix it under the cut. */
async function applyMusicBed({ outDir, prefix, cfg, finalPath, tag, fallbackDuration }) {
  if (!musicBedEnabled(cfg)) return;
  const musicStyle = String(cfg.musicStyle).trim();
  const bedPath = path.join(outDir, `music_bed_${hashSeed(musicStyle).toString(16)}.mp3`);
  if (!fs.existsSync(bedPath)) {
    console.log(`${tag} generating instrumental music bed via ACE-Step...`);
    const duration = Math.min(300, Math.max(15, Math.ceil(probeDuration(finalPath) || fallbackDuration)));
    const graph = buildAceSongGraph({
      tags: `${musicStyle}, instrumental soundtrack, no vocals`, lyrics: "[Instrumental]", duration,
      bpm: Number.isFinite(Number(cfg.musicBpm)) ? Math.min(140, Math.max(60, Number(cfg.musicBpm))) : 80,
      seed: Number.isFinite(Number(cfg.musicSeed)) ? Number(cfg.musicSeed) : 0,
      steps: 8, timesignature: "4", language: "en",
      keyscale: String(cfg.musicKeyscale || "E minor"), prefix: `${prefix}/music_bed`,
    });
    const entry = await run(graph, `${tag} music-bed`);
    await download(firstAudioUrl(entry), bedPath);
    console.log(`[asset] ${JSON.stringify({ kind: "audio", file: path.basename(bedPath), stage: "music" })}`);
  } else console.log(`${tag} music bed — exists, reusing`);
  const duration = probeDuration(finalPath);
  if (!(duration > 0)) throw new Error("could not determine final video duration for music mix");
  const mixedPath = `${finalPath}.music.tmp.mp4`;
  const volume = Number.isFinite(Number(cfg.musicVolume)) ? Math.min(1, Math.max(0, Number(cfg.musicVolume))) : 0.22;
  try {
    execFileSync(FFMPEG, ["-y", "-v", "error", "-i", finalPath, "-stream_loop", "-1", "-i", bedPath,
      "-filter_complex", `[1:a]volume=${volume},afade=t=out:st=${Math.max(0, duration - 2).toFixed(3)}:d=${Math.min(2, duration).toFixed(3)}[music];[0:a][music]amix=inputs=2:duration=first:normalize=0[aout]`,
      "-map", "0:v:0", "-map", "[aout]", "-c:v", "copy", "-c:a", "aac", "-t", duration.toFixed(3), mixedPath], { stdio: "inherit" });
    fs.copyFileSync(mixedPath, finalPath);
  } finally { try { fs.unlinkSync(mixedPath); } catch {} }
  console.log(`${tag} music bed mixed under clip audio at ${Math.round(volume * 100)}%`);
}

/**
 * Attach the uploaded original (or saved song) as the ONLY soundtrack of a
 * sequential concat. Shared by full Generate and the explicit Stitch-only
 * path — previously only Stitch-only did this, so Generate silently dropped
 * the master audio the board had measured against.
 */
function attachMasterAudio({ cfg, finalPath, tag }) {
  const master = resolveMasterAudio(cfg);
  if (!master) return null;
  const videoDuration = probeDuration(finalPath);
  // The master is the CLOCK, but never at the cost of cutting rendered video:
  // dialogue-sized clips can run a fraction past the uploaded file, and the
  // timeline path already uses max(master, last beat) for the same reason.
  const targetDuration = Math.max(master.durationSeconds, videoDuration || 0);
  const muxTemp = `${finalPath}.mux.tmp.mp4`;
  const args = ["-y", "-v", "error", "-i", finalPath, "-i", master.path,
    "-map", "0:v:0", "-map", "1:a:0"];
  if (videoDuration > 0 && videoDuration + 0.05 < master.durationSeconds) {
    args.push("-vf", `tpad=stop_mode=clone:stop_duration=${(master.durationSeconds - videoDuration).toFixed(3)}`, "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p");
  } else args.push("-c:v", "copy");
  // Metadata duration can exceed the encoded file by a fraction. Padding the
  // audio keeps the mux at the true timeline length instead of ending early.
  args.push("-af", "apad", "-c:a", "aac", "-b:a", "320k", "-t", targetDuration.toFixed(3), "-movflags", "+faststart", muxTemp);
  try {
    execFileSync(FFMPEG, args, { stdio: "inherit" });
    fs.copyFileSync(muxTemp, finalPath);
  } finally { try { fs.unlinkSync(muxTemp); } catch {} }
  console.log(`${tag} master soundtrack attached (${master.durationSeconds.toFixed(2)}s) -> ${path.basename(finalPath)}`);
  return master;
}

/**
 * One final-cut finisher for both Generate and Stitch-only. When the config
 * carries absolute audio-clock windows on every beat, clips are composited at
 * those offsets (gaps stay silent/black, overlaps overlay in beat order) and
 * the master audio drives the output length. Legacy configs keep the exact
 * historical concat -c copy path.
 */
export async function finalizeFinalCut({ outDir, prefix, cfg, picks, finalPath, tag, fallbackDuration = 0 }) {
  const master = resolveMasterAudio(cfg);
  const plan = buildTimelineAssemblyPlan({
    sequence: cfg.sequence,
    masterDuration: master ? master.durationSeconds : 0,
    fallbackDuration,
    // Director shot start/end are scene-relative; only imported storyboards
    // (or an explicit opt-in) may treat plain windows as master-clock values.
    requireSongAbsolute: !usePlainAbsoluteWindows(cfg),
  });
  if (plan.enabled) {
    assembleTimelineFinal({
      outDir, picks, windows: plan.windows, duration: plan.duration,
      masterAudioPath: master ? master.path : null, finalPath, tag,
    });
    if (plan.gaps.length || plan.overlaps.length) {
      console.log(`${tag} approved-timeline placement: ${plan.reason}`);
    }
  } else {
    stitchFiles({ outDir, picks, finalPath, tag });
    attachMasterAudio({ cfg, finalPath, tag });
  }
  await applyMusicBed({ outDir, prefix, cfg, finalPath, tag, fallbackDuration });
}

/** Re-stitch the final cut from the currently selected main versions. */
export async function stitchSequence({ scenario, outDir, prefix, tag, cfg }) {
  const seq = cfg.sequence;
  const st = loadState(outDir);
  const picks = [];
  for (let i = 0; i < seq.length; i++) {
    const s = seq[i];
    const file = resolveMain(outDir, prefix, "clip", i + 1, ".mp4", s.title, st);
    if (!file) throw new Error(`no clip for beat ${i + 1} (${s.title}) — generate it before stitching`);
    picks.push(file);
  }
  // Never feed an empty list to ffmpeg (exits non-zero) — a sceneless
  // project simply has no final cut yet.
  if (!picks.length) {
    console.log(`${tag} final cut skipped — no scenes to stitch yet`);
    return null;
  }
  const v = nextFinalVersion(outDir, prefix);
  const finalPath = path.join(outDir, v === 1 ? `${prefix}_final.mp4` : `${prefix}_final_v${v}.mp4`);
  await finalizeFinalCut({
    outDir, prefix, cfg, picks, finalPath, tag,
    fallbackDuration: seq.reduce((n, s) => n + (Number(s.duration) || 3), 0),
  });
  console.log(`[asset] ${JSON.stringify({ kind: "video", file: path.basename(finalPath), stage: "final" })}`);
  console.log(`${tag} final cut (${picks.length} clips) -> ${finalPath}`);
}
