// Generic grounding regression guards. Run:
//   node --test tests/semantics_grounding.test.mjs
//
// The reported scenes were abstract fragments ("उनका", "संसार", "अहंकार",
// "बल्कि"). Nothing here is specific to those words: the same rules must hold
// for ANY abstract line, in any language, on any board.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  analyzeLine, attachSemantics, validateSceneSemantics, repairSceneSemantics,
  mergeModelSemantics, isGenericActionText,
} from "../lib/semantics.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const READ = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

const staged = (text, { duration = 3, sem = null, extra = {} } = {}) => {
  const row = sem || analyzeLine(text, { index: 0, duration: 5 });
  return attachSemantics({
    scene_number: 1,
    title: text,
    duration_seconds: duration,
    action: "",
    characters: [],
    camera: { shot_type: "Close-Up", angle: "Eye Level", movement: "Static" },
    continuity_from_previous_scene: "start of the sequence",
    ...extra,
  }, row);
};

describe("abstract-action grounding (generic)", () => {
  const fragments = ["उनका", "संसार", "अहंकार", "बल्कि", "cosmic stillness", "quietly, however"];

  it("never emits the placeholder — every line gets a concrete symbolic action", () => {
    const actions = new Set();
    for (const text of fragments) {
      const sem = analyzeLine(text, { duration: 5 });
      const action = sem.action_plan[0].action;
      assert.equal(isGenericActionText(action), false, `placeholder leaked for ${text}`);
      assert.ok(action.includes(text), `action must use the line's own words: ${text} -> ${action}`);
      assert.equal(sem.action_plan[0].symbolic, true);
      assert.ok(sem.action_plan[0].source_terms.includes(text));
      assert.ok(sem.action_plan[0].motion.length > 8);
      actions.add(action);
    }
    // One distinct visible action per source fragment, not one shared template.
    assert.equal(actions.size, fragments.length);
  });

  it("validation accepts a concrete symbolic action and rejects only generic text", () => {
    for (const text of fragments) {
      const sem = analyzeLine(text, { duration: 5 });
      const scene = staged(text, { sem });
      const check = validateSceneSemantics(scene, sem);
      assert.equal(check.mainActionSpecified, true, `${text}: ${check.errors.join("; ")}`);
      assert.ok(!check.errors.some((e) => e.includes("main_action_specified")));
    }

    const sem = analyzeLine("उनका", { duration: 5 });
    const placeholder = staged("उनका", { sem });
    placeholder.action_plan = placeholder.action_plan.map((a) => ({
      ...a, action: "उनका performs the action described in the line", symbolic: false,
    }));
    const check = validateSceneSemantics(placeholder, sem);
    assert.equal(check.mainActionSpecified, false);
    assert.match(check.errors.join(" | "), /no grounded visible action/);
  });
});

describe("character resolution (generic)", () => {
  it("does not demand a cast id for a pronoun or abstract fragment", () => {
    for (const text of ["उनका", "संसार", "अहंकार", "बल्कि"]) {
      const sem = analyzeLine(text, { duration: 5 });
      const check = validateSceneSemantics(staged(text, { sem }), sem);
      assert.ok(!check.errors.some((e) => e.includes("character_resolved")), `${text}: ${check.errors.join("; ")}`);
    }
  });

  it("still requires a cast id when the bible resolved a real character", () => {
    const bible = { characters: [{ character_id: "doggy", name: "डॉगी" }] };
    const sem = analyzeLine("प्यारा डॉगी दौड़ता है", { index: 0, bible, duration: 5 });
    const check = validateSceneSemantics(staged("प्यारा डॉगी दौड़ता है", { sem }), sem);
    assert.ok(check.errors.some((e) => e.includes("character_resolved")));
  });

  it("repair stages only canonically resolved ids", () => {
    const bible = { characters: [{ character_id: "doggy", name: "डॉगी" }] };
    const sem = analyzeLine("प्यारा डॉगी दौड़ता है", { index: 0, bible, duration: 5 });
    const fixed = repairSceneSemantics(staged("प्यारा डॉगी दौड़ता है", { sem }), sem);
    assert.deepEqual(fixed.characters, ["doggy"]);
  });
});

describe("beat timing (generic)", () => {
  it("retiles analysis-time beats onto the scene's real duration", () => {
    for (const text of ["उनका", "संसार", "अहंकार", "बल्कि"]) {
      const sem = analyzeLine(text, { duration: 5 });
      const scene = staged(text, { sem, duration: 3 });
      const last = scene.beats[scene.beats.length - 1];
      assert.equal(last.end_seconds, 3, `${text}: beats still end at ${last.end_seconds}`);
      const check = validateSceneSemantics(scene, sem);
      assert.ok(!check.errors.some((e) => e.includes("duration_sufficient")), `${text}: ${check.errors.join("; ")}`);
    }
  });
});

describe("repair + model merge never reintroduce placeholders", () => {
  it("repairs a legacy placeholder action from the source line", () => {
    const sem = analyzeLine("अहंकार", { index: 0, duration: 5 });
    const legacy = staged("अहंकार", { sem });
    legacy.action_plan = [{
      action: "अहंकार performs the action described in the line",
      body_part: "whole_body", motion: "x", start_pose: "x", end_pose: "x", grounded: false,
    }];
    assert.equal(validateSceneSemantics(legacy, sem).mainActionSpecified, false);
    const fixed = repairSceneSemantics(legacy, sem);
    assert.equal(isGenericActionText(fixed.action_plan[0].action), false);
    assert.equal(validateSceneSemantics(fixed, sem).mainActionSpecified, true);
  });

  it("refuses a model action that merely echoes the placeholder", () => {
    const merged = mergeModelSemantics({
      lines: [{ line_id: 1, actions: [{ action: "performs the action described in the line" }] }],
    }, [{ text: "संसार" }]);
    assert.equal(isGenericActionText(merged[0].action_plan[0].action), false);
    assert.equal(merged[0].action_plan[0].grounded, false);
    assert.equal(merged[0].action_plan[0].symbolic, true);
  });
});

describe("server wiring", () => {
  it("repairs before reporting grounding issues", () => {
    const server = READ("frontend/server.mjs");
    assert.match(server, /if \(!validateSceneSemantics\(scene, sem\)\.ok\) \{[\s\S]{0,400}repairSceneSemantics\(scene, sem\);[\s\S]{0,300}const after = validateSceneSemantics\(scene, sem\);/);
    assert.ok(server.includes("validateSceneSemantics(repairSceneSemantics({ ...scene }, sem), sem)"));
  });
});
