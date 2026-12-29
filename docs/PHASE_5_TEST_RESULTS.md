# Phase 5 — Test Results

Run date: 2026-12-22 · repo root `comfyui-video-pipelines-KIDS`, Node on
Windows, remote ComfyUI
(`COMFY_BASE` from `.env`, probed live: version 0.40.0, LTX-2.5 / Flux /
Wan / ACE-Step installed), LM Studio up, `ffmpeg`/`ffprobe` on PATH,
**edge-tts CLI absent**.

---

## 1. Classification: real-provider vs pure/mocked

| Test | Kind | What it really touches |
| --- | --- | --- |
| `tests/movie_media.test.mjs` (7 tests) | **Pure + store (no network)** | `lib/movie.mjs` helpers, the real SQLite store (`data/movie.sqlite`), the real `edgeTtsAvailable()` spawn probe |
| `tests/movie_store.test.mjs`, `tests/movie_identity.test.mjs` | Pure + store (pre-existing, unchanged) | SQLite store |
| `frontend/tests/movie_media_smoke.mjs` | **LIVE real providers** | real HTTP server (`npm run serve`), real ComfyUI renders (Flux keyframe + LTX clip), real ffmpeg/ffprobe, real edge-tts probe (absent → asserted 503) |
| Full suite `tests/*.test.mjs` | mostly pure; some read source text | no provider is ever mocked into a fake success anywhere in Phase 5 |

No test fakes a provider result. The only place a "provider unavailable"
branch is asserted is the speech probe, and the assertion is that the
unavailability is **reported honestly** (`503` + install hint), never that
it succeeds.

## 2. Unit + store tests — `tests/movie_media.test.mjs`

```
✔ Movie clip settings clamp to what the installed LTX graph can render
✔ The clip prompt animates the keyframe and never re-describes the cast
✔ Dialogue strings split into speaker and spoken line
✔ The audio plan speaks only real text and never invents a line
✔ Movie media jobs queue oldest-first and honour cancel/retry
✔ Shot media versions never overwrite and a clip needs an APPROVED keyframe
✔ The speech provider reports its real availability instead of assuming it
ℹ tests 7  ℹ pass 7  ℹ fail 0
```

Combined with the existing movie tests:

```
node --test tests/movie_media.test.mjs tests/movie_store.test.mjs tests/movie_identity.test.mjs
ℹ tests 18  ℹ pass 18  ℹ fail 0
```

Pinned behaviours worth calling out:

- **No overwrite:** `nextMovieAssetVersion` → 1, 2, …; a regeneration is a
  NEW row; old versions and rejected media survive in history.
- **Approval gates:** the clip input is `approvedMovieShotAsset(shot,
  "keyframe")`; an approved **audio** row never satisfies it; a rejected v1
  never shadows an approved v2.
- **Retry restores the original spec** (prompt + settings byte-identical);
  a running/finished job cannot be retried; cancelling a running job flags
  the pump (`cancel_requested`) without touching the asset.
- **Audio honesty:** `buildMovieAudioPlan` throws (`no dialogue text`,
  `no narration text`, `Unsupported audio kind`) instead of inventing a
  line; the plan's `source` records which real field was used.
- **Provider honesty:** `edgeTtsAvailable({ttlMs:0})` must return a boolean
  plus a non-empty explanation; when absent the detail names `edge-tts`.

## 3. Full regression suite — `node --test tests/*.test.mjs`

```
ℹ tests 966
ℹ pass 957
ℹ fail 6
```

The 6 failures are **pre-existing**, not Phase 5's:

```
tests/director.test.mjs:1125        lineNamesCharacter bridges the script gap
tests/director.test.mjs:1144        reveal guard, Devanagari story + Latin cast
tests/image_workflows.test.mjs:80   (graph/registry pin)
tests/storyboard_approval_ui.test.mjs:92, 142, 149   (source-text pins)
```

**Proof they pre-date Phase 5:** a throwaway `git worktree add <tmp> HEAD`
(clean HEAD, no Phase 5 files) ran exactly these three files:

```
ℹ tests 110  ℹ pass 104  ℹ fail 6     ← identical 6 failures
```

The worktree was removed afterwards. Phase 5 changed none of those files'
behaviour (`lib/director.mjs`, `lib/image_workflows.mjs`,
`DirectorPage.tsx` are untouched).

## 4. Live end-to-end smoke — `frontend/tests/movie_media_smoke.mjs`

Scenario: login → probe capabilities → create a throwaway movie → save the
Phase 3 blueprint → register + upload + approve + **lock** a location
reference (Phase 4) → queue a keyframe → poll jobs → approve the keyframe →
queue a clip → queue a second keyframe behind it → poll to completion →
ffprobe the clip → probe audio honesty → assert the gates → clean up.

**Run 1 (after the approval-route repair): 28/28 checks PASS**, including:

```
PASS  image provider (ComfyUI) reported available
PASS  video provider reports the model read from the real workflow file
      — ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors
PASS  speech provider reports its REAL availability
      — unavailable: edge-tts is not installed (the `edge-tts` CLI is not on
      PATH). Install it with `pip install edge-tts` …
PASS  keyframe rendered and landed in review
      — v1 data/movie/Movies/MOV_…/keyframe_v1_MJOB_….png
PASS  keyframe carries real provider/model metadata — comfyui · flux · flux-2-klein-4b-fp8
PASS  approve the keyframe (media approval gate) — HTTP 200
PASS  queue the shot clip from the APPROVED keyframe — HTTP 202
PASS  clip job model matches the model read from the workflow file
PASS  scene-level generate queues the scene's keyframes — 202 queued=1 skipped=0
PASS  never two renders at once (single sequential media queue)
      — max parallel running = 1
PASS  clip rendered as a new shot asset version — v1 …/clip_v1_MJOB_….mp4
PASS  regeneration produced a NEW keyframe version (no overwrite) — v2,v1
PASS  clip file exists on disk — 2,521,921 bytes
PASS  clip is a real container (ffprobe)
      — { "format_name": "mov,mp4,m4a,3gp,3g2,mj2", "duration": "6.062500" }
PASS  clip settings persisted on the asset
      — {"duration":6,"fps":16,"megapixels":0.5,"ratio":"16:9 (Widescreen)"}
PASS  speech provider honestly refused (503) while edge-tts is absent
PASS  unsupported audio kind rejected — HTTP 400
PASS  clip refused without an approved keyframe — HTTP 409
      "Approve a keyframe for this shot before generating a clip."
… ALL SMOKE CHECKS PASSED   (throwaway project cleaned up)
```

**Run 0 (before the approval repair) failed 4 checks** — and that failure
was the find: `POST /api/movie/shot-assets/:id/approve` returned
`400 Invalid review status` for *every* asset because the route passed the
URL verb (`approve`) into a validator expecting the adjective
(`approved`). This was **pre-existing at HEAD** (confirmed with
`git show HEAD:…` — same regex, same validator) and blocked all Phase 5
media approval. Fixed with the mapping the character-reference route
already used; run 1 then passed.

**Run 2 (accidental duplicate launch) failed 8 checks** — my operational
mistake: a second smoke run was started while run 1 was still rendering on
the serial GPU, so the second run's `object_info` inventory probe aborted
(`409 The operation was aborted due to timeout`). Two learnings, both
applied:

1. the pump still never ran two renders in parallel (`max parallel = 0/1`
   in both runs) — the seriality guarantee held even under duplication;
2. the raw-timeout-as-409 was a real reporting bug in the keyframe route —
   repaired: the inventory probe now has an 8 s timeout and reports an
   honest **503 with the cause**.

**Run 3 (single clean re-run after the probe repair):** see the run log
appended below.

## 5. Documented provider limitation (not a test failure)

**edge-tts is not installed on this machine.** Verified by direct probe of
every Python on PATH (3.13, 3.15, the WhisperX env) — none has the module.
Consequences, all honest:

- `GET /api/movie/media-capabilities` → `audio.available:false` + install hint;
- `POST /api/movie/shots/:id/audio` → **503** + the same hint (never a fake
  queued job);
- the UI shows the same hint on the audio controls;
- `scripts/movie_audio.mjs` exits non-zero with the install hint if run
  directly.

Installing (`pip install edge-tts`) needs **no code change** — the probe
re-evaluates within its 60 s cache and the route/queue/render path is the
same one exercised by the store tests. The rendered-audio path itself is
therefore **unit-tested but not live-rendered** in this environment, and is
reported as such rather than claimed green.

## 6. Build

```
npm run build   →  tsc && vite build
✓ 78 modules transformed, dist/assets/index-*.js 839.95 kB
✓ built in 1.08s          (only the pre-existing >500 kB chunk warning)
```

(`frontend/src/components/MoviePage_new.tsx`, an untracked broken draft,
is excluded via `tsconfig.json` so `tsc` can run at all; the file itself
is preserved.)

---

### Run 3 log (single clean live run after the inventory-probe repair)

```
logged in as admin
PASS  GET /api/movie/media-capabilities — HTTP 200
  image  { provider: comfyui, workflow: flux, available: true }
  video  { provider: comfyui, workflow: ltx2_5_i2v, available: true,
           model: ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors }
  audio  { provider: edge-tts, available: false,
           detail: "edge-tts is not installed (the `edge-tts` CLI is not on
           PATH). Install it with `pip install edge-tts` to enable narration
           and dialogue." }
PASS  image provider (ComfyUI) reported available
PASS  video provider reports the model read from the real workflow file — ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors
PASS  speech provider reports its REAL availability — unavailable: edge-tts is not installed …
PASS  create throwaway movie project — MOV_D34494411329
PASS  save the Phase 3 production blueprint — HTTP 200
PASS  register the location — HTTP 201
PASS  location row persisted — LOC_C49C79974F11
PASS  upload the location reference — HTTP 200
PASS  approve the location reference — HTTP 200
PASS  lock the location identity — HTTP 200
PASS  queue the shot keyframe — HTTP 202
PASS  keyframe rendered and landed in review — v1 …/keyframe_v1_MJOB_A960B7331297.png
PASS  keyframe carries real provider/model metadata — comfyui · flux · flux-2-klein-4b-fp8
PASS  approve the keyframe (media approval gate) — HTTP 200
PASS  queue the shot clip from the APPROVED keyframe — HTTP 202
PASS  clip job model matches the model read from the workflow file — ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors
PASS  scene-level generate queues the scene's keyframes — HTTP 202 queued=1 skipped=0
PASS  never two renders at once (single sequential media queue) — max parallel running = 1
PASS  clip rendered as a new shot asset version — v1 …/clip_v1_MJOB_3B572ADE2AF5.mp4
PASS  regeneration produced a NEW keyframe version (no overwrite) — v2,v1
PASS  clip file exists on disk — 2,689,550 bytes
PASS  clip is a real container (ffprobe) — mov,mp4,m4a — duration 6.062500s
PASS  clip settings persisted on the asset — {"duration":6,"fps":16,"megapixels":0.5,"ratio":"16:9 (Widescreen)"}
PASS  speech provider honestly refused (503) while edge-tts is absent
PASS  unsupported audio kind rejected — HTTP 400 kind must be one of: narration, dialogue
PASS  add a second shot without a keyframe — HTTP 200
PASS  clip refused without an approved keyframe — HTTP 409 Approve a keyframe for this shot before generating a clip.
· cleaned up MOV_D34494411329
ALL SMOKE CHECKS PASSED        (28/28, exit 0)
```

The repaired inventory probe was exercised by this run (the same code path
that aborted in run 2) and enqueued the keyframe with `HTTP 202`.
