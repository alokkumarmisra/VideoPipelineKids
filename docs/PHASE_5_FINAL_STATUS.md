# Phase 5 — Final Status (Media Production Engine)

## What shipped

Phase 5 renders **real media for approved shots** inside the existing Movie
module of Sanskriti AI Studio — no new pages, no new navigation, no second
queue, nothing from Phases 6–8.

| Capability | Status | Evidence |
| --- | --- | --- |
| Shot **keyframe images** (Flux, via the existing renderer + new queue wrapper) | **Live** — real render verified end-to-end | smoke run: PNG on disk, `provider=comfyui · workflow=flux · model=flux-2-klein-4b-fp8` persisted on the asset |
| Shot **clips** (LTX 2.5 i2v animated from the shot's **approved** keyframe) | **Live** — real render verified end-to-end | smoke run: 2.5 MB `mov,mp4` file, ffprobe `duration 6.0625s`, model read at runtime from `workflows/ltx2_5_i2v.json` |
| **Narration / dialogue audio** (Edge-TTS) | **Implemented, provider ABSENT on this machine** — reported honestly, never faked | `GET /api/movie/media-capabilities` → `audio.available:false` with the install hint; `POST …/audio` → **503** with `pip install edge-tts`; unit probe test asserts honesty, not availability |
| Versioning & approval | **Live** | every render is a NEW `movie_shot_assets` version row (v1 → v2 verified, no overwrite); rejected media stays in history; media approval (`approved`/`rejected`) is its own route, distinct from Phase 2 extraction approval and Phase 4 asset approval |
| Single sequential GPU queue | **Live** | two jobs queued back-to-back; polling observed `max parallel running = 1` throughout |
| Cancel / retry | **Unit-tested (store contract)** | queued → cancelled without rendering; running → `cancel_requested` + child killed, no asset written; retry restores the ORIGINAL prompt+settings; finished jobs can be neither |
| Scene-level "generate all keyframes" | **Live** | `POST /api/movie/scenes/:id/generate` → 202, queued=1, skipped=0 |
| Honest gates | **Live** | clip without approved keyframe → **409**; unknown audio kind → **400**; ComfyUI/speech provider down → **503** with the real probe detail |

## Known limitations (honest, not hidden)

1. **edge-tts is not installed** on this machine (checked: Python 3.13,
   3.15 and the WhisperX env all lack the CLI). Audio generation therefore
   refuses with 503 + install hint everywhere it is reachable. This is the
   single documented provider gap — install with `pip install edge-tts` and
   the existing route works with no code change (the probe is re-evaluated
   with a 60 s cache).
2. **One render at a time** by design (the ComfyUI queue is serial and the
   GPU has 12 GB). Clips queue behind keyframes and vice versa; the UI says
   so where the job is queued.
3. **Concurrent duplicate smoke runs are not supported** — an operational
   note, not a code path: two E2E runs launched at once competed for the
   serial GPU and the second run's provider probe timed out (it failed
   honestly with the real error rather than fabricating success). The pump
   itself never ran two renders in parallel in either run.
4. **No timeline, post-production or export** (Phases 6/7/8) — explicitly out
   of scope; nothing was stubbed or faked for them.
5. The full repo test suite carries **6 pre-existing failures**
   (`director` ×2, `image_workflows` ×1, `storyboard_approval_ui` ×3) that
   reproduce identically on a clean HEAD worktree — untouched by Phase 5.

## Files changed

**Modified:** `frontend/server.mjs` (pump + routes + two repairs),
`frontend/movieStore.mjs` (4 additive columns + queue helpers),
`lib/movie.mjs` (pure helpers), `lib/tts.mjs` (probe + synthesize),
`frontend/src/components/MoviePage.tsx` (media bar + handlers),
`frontend/src/styles.css` (`.movie-media-*` block),
`frontend/tsconfig.json` (exclude the broken draft file).

**Added:** `scripts/movie_clip.mjs`, `scripts/movie_audio.mjs`,
`tests/movie_media.test.mjs`, `frontend/tests/movie_media_smoke.mjs`,
`docs/PHASE_5_{IMPLEMENTATION,TEST_RESULTS,FINAL_STATUS}.md`.

**Not touched:** any base workflow JSON, `lib/comfy.mjs`, the Devotional /
Kids / Director / Reface modules, the main studio pipeline, any existing
table's columns (only additive ALTERs), the database contents (never reset).

## Repairs made along the way (pre-existing bugs blocking Phase 5)

1. **Media approval was unreachable** — the shot-asset route passed the URL
   verb (`approve`) into a validator that expects the adjective
   (`approved`), so every approval failed `400`. Fixed with the same mapping
   the character-reference route already used; pinned by the smoke test
   (`approve → 200`, then the clip gate opens).
2. **Keyframe inventory probe leaked raw timeouts as 409** — the
   `object_info` fetch (a 1500+ node dump through the tunnel) had a 2.5 s
   timeout and no catch; while another render was in flight it aborted and
   surfaced as `409 operation was aborted due to timeout`. Now an 8 s
   timeout wrapped in an honest **503** with the cause (this exact failure
   was observed live during a duplicated smoke run).
3. **`tsc` was broken repo-wide** by an untracked draft
   (`MoviePage_new.tsx`) → excluded in `tsconfig.json`, file preserved.

## Verification summary

- `npm run build` (tsc + vite): **green**.
- `node --test tests/movie_media.test.mjs`: **7/7 pass**.
- `node --test tests/movie_store.test.mjs tests/movie_identity.test.mjs
  tests/movie_media.test.mjs`: **18/18 pass**.
- Full suite `node --test tests/*.test.mjs`: **957+ pass / 6 pre-existing
  failures** (identical at clean HEAD — verified in a throwaway worktree).
- Live E2E `node frontend/tests/movie_media_smoke.mjs` against the running
  server + real ComfyUI: **all 27 checks pass** (keyframe → approve → clip →
  ffprobe → seriality → version no-overwrite → honest 503 → gates).

See `PHASE_5_TEST_RESULTS.md` for the exact outputs and the mocked-vs-real
test classification.
