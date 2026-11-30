// The Director flow lands on the next actionable tab after processing.
// Audio Analysis is optional, so a finished Director pass opens
// Characters & World (Tab 3) instead of leaving the user on Tab 2.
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

test("the tab order puts Characters & World immediately after Audio Analysis", () => {
  const tabs = slice("const DIRECTOR_TABS", "function processedDirectorImports", "DIRECTOR_TABS");
  const ids = [...tabs.matchAll(/id: "([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(ids, ["brief", "audio", "assets", "scenes", "media", "export"]);
});

test("a completed Director story analysis opens Characters & World", () => {
  const analyze = slice("const doAnalyze =", "// ----- Generate Assets stage", "doAnalyze");
  assert.ok(analyze.includes('setActiveDirectorTab("assets")'));
  assert.ok(!analyze.includes('setActiveDirectorTab("audio")'));
  assert.ok(!analyze.includes('setActiveDirectorTab("scenes")'));
  // The derived blueprint assets are loaded with the new board, so the tab
  // has real rows (and their Upload controls) as soon as it is shown.
  assert.ok(analyze.includes("void loadAssetProduction(b.id)"));
});

test("sending an approved timeline to the Director advances past Audio Analysis", () => {
  const send = slice("const handleSendToDirector", "const doAnalyze =", "handleSendToDirector");
  assert.ok(send.includes('setActiveDirectorTab("assets")'));
  assert.ok(send.indexOf('setError("Timeline sent to AI Director successfully') < send.indexOf('setActiveDirectorTab("assets")'));
});
