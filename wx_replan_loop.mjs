// Scene re-plan loop: POST /scenes batch-by-batch until the timeline is covered
// (board.status === "ready") or the plan stalls. Progress goes to wx_replan_log.txt.
import fs from "node:fs";
import path from "node:path";

const BASE = "http://localhost:8790";
const ID = "shiv_tandav_new_story";
const COOKIE = fs.readFileSync(path.join(process.env.TEMP, "opencode", "ss_cookie.txt"), "utf8").trim();
const LOG = "wx_replan_log.txt";
const log = (m) => { const line = `[${new Date().toISOString().slice(11, 19)}] ${m}`; console.log(line); fs.appendFileSync(LOG, line + "\n"); };

const post = async (body, timeoutMs = 25 * 60 * 1000) => {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(`${BASE}/api/director/boards/${ID}/scenes`, {
      method: "POST",
      headers: { "Cookie": COOKIE, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = { error: "non-json response", status: r.status, text: text.slice(0, 300) }; }
    if (!r.ok) return { error: json.error || `HTTP ${r.status}`, ...json };
    return json;
  } catch (e) {
    return { error: "transport: " + (e.message || e) };
  } finally { clearTimeout(timer); }
};

let batch = 0, stall = 0, lastLen = -1;
log(`re-plan start — master approved, target audio 446.76s`);
for (let i = 0; i < 60; i++) {
  const t0 = Date.now();
  const r = await post({ count: 8 });
  const secs = ((Date.now() - t0) / 1000).toFixed(0);
  if (r.error) {
    if (/already running/i.test(r.error)) { log(`wait: ${r.error}`); await new Promise((s) => setTimeout(s, 15000)); continue; }
    log(`BATCH ERROR after ${secs}s: ${r.error}`);
    if (/transport/i.test(r.error)) { await new Promise((s) => setTimeout(s, 20000)); continue; }
    break;
  }
  const scenes = r.scenes || [];
  batch++;
  const metrics = (r.scenePlanningMetrics && r.scenePlanningMetrics.batches) || [];
  const lastBatch = metrics[metrics.length - 1];
  const received = lastBatch ? lastBatch.received : "?";
  const planned = r.scenePlanningMetrics && r.scenePlanningMetrics.plannedSeconds;
  log(`batch ${batch}: ${secs}s — scenes ${lastLen} -> ${scenes.length} (received ${received}, planned ${planned != null ? Math.round(planned) : "?"}s), status=${r.status}`);
  if (scenes.length === lastLen) { stall++; if (stall >= 2) { log("stalled: no scene growth for 2 batches — stopping"); break; } }
  else stall = 0;
  lastLen = scenes.length;
  if (r.status === "ready") { log(`PLANNING COMPLETE — ${scenes.length} scenes cover the audio timeline`); break; }
}
log("re-plan loop ended");
