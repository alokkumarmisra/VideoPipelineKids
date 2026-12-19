// The Director flow lands on the next actionable tab after processing.
// The tab order IS the execution order: Brief → Audio Upload → Characters &
// World → Generate Scenes → Generate Media → Export. The old "Audio Analysis"
// tab is gone: audio upload + WhisperX analysis live in the "Audio Upload" tab
// (the renamed Synchronized Audio Visual Timeline), which sits between Brief
// and Characters & World. A finished Director pass opens the next unprocessed
// stage; the timeline tab's approval opens Characters & World.
// Run: node --test tests/director_post_processing_tab.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const page = fs.readFileSync(path.join(ROOT, "frontend/src/components/DirectorPage.tsx"), "utf8");

const slice = (start, end, label) => {
  const a = page.indexOf(start);
  assert.ok(a >= 0, `missing ${label}`);
  const b = page.indexOf(end, a);
  assert.ok(b > a, `missing end of ${label}`);
  return page.slice(a, b);
};

test("the tab order is the execution order with Audio Upload right after Brief", () => {
  const tabs = slice("const DIRECTOR_TABS", "function processedDirectorImports", "DIRECTOR_TABS");
  const ids = [...tabs.matchAll(/id: "([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(ids, ["brief", "av", "assets", "scenes", "media", "export"]);
  // The old Audio Analysis tab is really gone.
  assert.ok(!ids.includes("audio"));
  // The tab carries the requested user-facing name.
  assert.ok(tabs.includes("Audio Upload"));
});

test("a completed Director story analysis opens the next unprocessed stage", () => {
  const analyze = slice("const doAnalyze =", "// ----- Generate Assets stage", "doAnalyze");
  assert.ok(analyze.includes('setActiveDirectorTab(firstPendingDirectorStage(b))'));
  assert.ok(!analyze.includes('setActiveDirectorTab("audio")'));
  assert.ok(!analyze.includes('setActiveDirectorTab("scenes")'));
  // The derived blueprint assets are loaded with the new board, so the tab
  // has real rows (and their Upload controls) as soon as it is shown.
  assert.ok(analyze.includes("void loadAssetProduction(b.id)"));
});

test("firstPendingDirectorStage follows the execution order and skips Audio Upload for plain stories", () => {
  const helper = slice("function firstPendingDirectorStage", "/** Clock label", "firstPendingDirectorStage");
  const ids = [...helper.matchAll(/includes\("([a-z]+)"\)/g)].map((m) => m[1]);
  // The stage order is walked in the tab order: brief → av → assets → scenes.
  assert.ok(ids.includes("brief") && ids.includes("av") && ids.includes("assets"));
  assert.ok(ids.indexOf("brief") < ids.indexOf("av") && ids.indexOf("av") < ids.indexOf("assets"));
  // A plain story board (no song, no narration audio) never stops on Audio Upload.
  assert.ok(helper.includes("input.song || input.whisperxAudio || input.sourceAudio"));
});

test("approving the synchronized timeline hands the flow to Characters & World", () => {
  const send = slice("const handleAVApproved", "const doAnalyze =", "handleAVApproved");
  assert.ok(send.includes('setActiveDirectorTab("assets")'));
  // The board is refreshed so the approved lyric-timeline master is visible.
  assert.ok(send.includes("refreshTimelineFromServer"));
  assert.ok(send.indexOf("setTimelineApproval(\"approved\")") < send.indexOf('setActiveDirectorTab("assets")'));
});

test("opening a saved board lands on the first stage that still needs work", () => {
  const open = slice("const openBoard =", "requestedBoard?.nonce", "openBoard");
  assert.ok(open.includes("setActiveDirectorTab(firstPendingDirectorStage(b))"));
  assert.ok(!open.includes('setActiveDirectorTab("scenes");'), "the old unconditional scenes jump is gone");
});

test("the timeline tab is mounted in its own panel with the audio step wired in", () => {
  assert.ok(page.includes('id="director-panel-av"'));
  const panel = slice('id="director-panel-av"', 'id="director-panel-brief-board"', "av tab panel");
  assert.ok(panel.includes("<SynchronizedAVTimeline"));
  assert.ok(panel.includes("onUploadAudio={handleAudioUpload}"), "the audio upload step rides the timeline tab");
  assert.ok(panel.includes("onAnalyzeAudio={handleAnalyzeTimeline}"), "re-analysis stays reachable");
  assert.ok(panel.includes("onApproved={() => void handleAVApproved()}"), "approval advances the tab flow");
});
