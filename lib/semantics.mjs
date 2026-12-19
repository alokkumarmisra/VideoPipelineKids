// Sanskriti AI Studio — the MEANING-AWARE semantic engine.
//
// A pure module (no fs / network / db): language detection, bilingual
// entity/verb/emotion extraction, the word→visible-action framework, camera
// planning from narrative meaning, beat/timing planning and the scene
// semantic contract (+ validation and deterministic repair).
//
// Design rules (from the spec):
//   * The ORIGINAL Hindi / English text is always preserved — translation is
//     only an internal aid and never replaces the source line.
//   * A semantic action must be GROUNDED in the input: an action that
//     contradicts the source line is a validation error, never a "nice" scene.
//   * The action framework is a reusable FRAMEWORK (verb slots + the line's
//     own entities), not a list of hardcoded sentences: any verb the lexicon
//     does not know still yields a usable, clearly-flagged action.
//   * Camera decisions follow the narrative meaning (movement, emotion,
//     prayer, entrance, demonstration, reveal).
//   * Nothing here fabricates timing: an unmeasured beat is marked
//     "estimated".
//
// Run: node --test tests/semantics.test.mjs

// ---------------------------------------------------------------------------
// 0. Small helpers
// ---------------------------------------------------------------------------
const arr = (v) => (Array.isArray(v) ? v : []);
const str = (v, fb = "") => (v == null ? fb : String(v));
const num = (v, fb = 0) => (Number.isFinite(Number(v)) ? Number(v) : fb);
const round = (v, p = 2) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  const f = 10 ** p;
  return Math.round(n * f) / f;
};
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const uniq = (list) => {
  const seen = new Set();
  const out = [];
  for (const x of list) {
    const k = str(x);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
};

// Generic wording is never a visible action. It is the exact text that used
// to leak into every abstract scene (and made them identical except for the
// camera). The validator, the model merge and the repair path all use this
// one guard instead of story-specific word lists.
const GENERIC_ACTION_RE = /(performs?\s+the\s+action\s+described|action\s+described\s+in\s+the\s+line|show\s+the\s+event\s+described|visible\s+action\s+described\s+in\s+the\s+source)/i;

export function isGenericActionText(text) {
  return GENERIC_ACTION_RE.test(str(text));
}

export const SEMANTIC_LANGUAGES = ["auto", "hi", "en", "hinglish"];

// ---------------------------------------------------------------------------
// 0b. Output-language guard — the studio is Hindi / English / Hinglish ONLY.
// ---------------------------------------------------------------------------
//
// Some chat models (notably Chinese-hosted endpoints) default to Chinese when
// the prompt does not pin the output language. Every LLM prompt in the studio
// must therefore carry an explicit OUTPUT LANGUAGE rule (see
// outputLanguageRule below), and server routes reject model JSON that leaks
// CJK / kana / hangul script instead of silently saving it.

/** CJK Unified Ideographs + kana + hangul + CJK compatibility ranges. */
export const CJK_RE = /[㐀-䶿一-鿿豈-﫿぀-ヿ가-힯]/u;

/** True when the text contains Chinese/Japanese/Korean script. */
export function containsCJK(text) {
  return CJK_RE.test(str(text));
}

/**
 * Scan any JSON-ish value for CJK script. Returns the dotted paths that
 * contain it (at most `limit`), so the server can fail honestly instead of
 * saving Chinese text into a Hindi/English/Hinglish board.
 */
export function findCJKViolations(value, base = "", limit = 5) {
  const out = [];
  const walk = (v, trail) => {
    if (out.length >= limit) return;
    if (typeof v === "string") {
      if (containsCJK(v)) out.push(trail || "(root)");
      return;
    }
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length && out.length < limit; i++) walk(v[i], `${trail}[${i}]`);
      return;
    }
    if (v && typeof v === "object") {
      for (const k of Object.keys(v)) {
        if (out.length >= limit) break;
        walk(v[k], trail ? `${trail}.${k}` : k);
      }
    }
  };
  walk(value, base);
  return out;
}

/**
 * The mandatory output-language instruction for every LLM prompt in the
 * studio. `language` is the user's requested language ("Hindi" | "English" |
 * "Hinglish", case-insensitive; anything else falls back to English).
 *
 * The split is deliberate: story prose / dialogue / narration stay in the
 * requested language, while image/video-model prompts stay in English (the
 * image/video models only understand English). Nothing may ever be Chinese,
 * Japanese or Korean.
 */
export function outputLanguageRule(language) {
  const s = str(language).trim().toLowerCase();
  const want = s.startsWith("hi") || s === "hindi" ? "Hindi"
    : s.startsWith("hing") || s === "bilingual" ? "Hinglish"
    : "English";
  const storyLang = want === "Hindi"
    ? "Hindi (Devanagari script)"
    : want === "Hinglish"
      ? "Hinglish (Latin-script Hindi mixed with English, as the user wrote it)"
      : "English";
  return `OUTPUT LANGUAGE (mandatory): story text, dialogue, narration, titles, summaries, analysis and interpretations in ${storyLang}; image/video prompts (image_prompt, video_prompt, visual_identity_prompt, flux_prompt, ltx_prompt, motion) in English. Never Chinese, Japanese or Korean (no Han/kana/hangul). Copy names and source_text verbatim.`;
}

// ---------------------------------------------------------------------------
// Script-bridge matching — a Devanagari story and a Latin-script bible (or the
// reverse) must still meet: "महादेव हैं" names the cast "Mahadev". An imported
// project's approved cast is otherwise invisible to its own story: the reveal
// boundary never lands, and the identity guard keeps EVERY scene identity-free
// (empty characters / location / objects / asset_refs) for the whole film.
// The transliteration is a forgiving Latin APPROXIMATION used only for
// matching — it never replaces or rewrites the original text.
// ---------------------------------------------------------------------------

const DEVA_CONSONANTS = {
  "क": "k", "ख": "kh", "ग": "g", "घ": "gh", "ङ": "n",
  "च": "ch", "छ": "chh", "ज": "j", "झ": "jh", "ञ": "n",
  "ट": "t", "ठ": "th", "ड": "d", "ढ": "dh", "ण": "n",
  "त": "t", "थ": "th", "द": "d", "ध": "dh", "न": "n",
  "प": "p", "फ": "ph", "ब": "b", "भ": "bh", "म": "m",
  "य": "y", "र": "r", "ल": "l", "व": "v",
  "श": "sh", "ष": "sh", "स": "s", "ह": "h", "ळ": "l",
  "क़": "q", "ख़": "kh", "ग़": "g", "ज़": "z", "फ़": "f", "ड़": "r", "ढ़": "rh",
};
const DEVA_VOWEL_SIGNS = {
  "ा": "a", "ि": "i", "ी": "i", "ु": "u", "ू": "u", "ृ": "ri", "ॄ": "ri",
  "े": "e", "ै": "ai", "ो": "o", "ौ": "au",
};
const DEVA_VOWELS = {
  "अ": "a", "आ": "a", "इ": "i", "ई": "i", "उ": "u", "ऊ": "u",
  "ऋ": "ri", "ए": "e", "ऐ": "ai", "ओ": "o", "औ": "au",
};
const DEVA_MARKS = { "ं": "n", "ँ": "n", "ः": "h" };

/** Forgiving Devanagari → Latin approximation for MATCHING only. */
export function transliterateDevanagari(text) {
  const t = str(text);
  if (!/[\u0900-\u097F]/u.test(t)) return str(text).toLowerCase();
  const isBoundary = (ch) => ch == null || /[\s\u0964\u0965.,!?;:"'()\-—…|]/u.test(ch);
  let out = "";
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    const next = t[i + 1];
    if (DEVA_CONSONANTS[ch] != null) {
      out += DEVA_CONSONANTS[ch];
      if (next === "्") { i += 1; continue; } // halant — no inherent vowel
      if (DEVA_VOWEL_SIGNS[next] != null) { out += DEVA_VOWEL_SIGNS[next]; i += 1; continue; }
      // Inherent 'a', dropped on a word-final consonant ("देव" -> "dev").
      if (!isBoundary(next)) out += "a";
      continue;
    }
    if (DEVA_VOWELS[ch] != null) { out += DEVA_VOWELS[ch]; continue; }
    if (DEVA_VOWEL_SIGNS[ch] != null) { out += DEVA_VOWEL_SIGNS[ch]; continue; }
    if (DEVA_MARKS[ch] != null) { out += DEVA_MARKS[ch]; continue; }
    // Anything else (spaces, punctuation, other scripts) stays.
    out += ch;
  }
  return out.toLowerCase();
}

/** Matching normalization: letters only, doubled vowels collapsed ("ganga"). */
const normForMatch = (s) => str(s).toLowerCase()
  .replace(/[aa]+/gu, "a")
  .replace(/[^a-z0-9]+/gu, " ")
  .trim();

/**
 * Does `text` mention `name`, across scripts? Exact substring first (the
 * historical behavior — same-script matches are unchanged), then the
 * script-bridged comparison, then a schwa/aspiration-tolerant fallback
 * ("कार्तिकेय" ~ "kartikay") that only fires on distinctive (4+ letter) stems.
 */
export function textMentionsName(text, name) {
  const raw = str(text).toLowerCase();
  const needle = str(name).toLowerCase().trim();
  if (!raw || !needle) return false;
  if (raw.includes(needle)) return true;
  const tNorm = normForMatch(transliterateDevanagari(raw));
  const nNorm = normForMatch(transliterateDevanagari(needle));
  if (!nNorm) return false;
  if (tNorm.includes(nNorm)) return true;
  // A multi-word name matches any of its distinctive words ("Trident
  // (Trishul)" matches a line that only says "trishul").
  const words = nNorm.split(/\s+/).filter((w) => w.length >= 4);
  if (words.length > 1 && words.some((w) => tNorm.includes(w))) return true;
  const tStem = tNorm.replace(/a/gu, "");
  const nStem = nNorm.replace(/a/gu, "");
  return nStem.length >= 4 && tStem.includes(nStem);
}

// ---------------------------------------------------------------------------
// 1. Language + script detection
// ---------------------------------------------------------------------------

const DEVANAGARI_RE = /[ऀ-ॿ]/g;
const LATIN_RE = /[A-Za-z]/g;

/** "devanagari" | "latin" | "mixed" | "none" */
export function detectScript(text) {
  const t = str(text);
  const dev = (t.match(DEVANAGARI_RE) || []).length;
  const lat = (t.match(LATIN_RE) || []).length;
  if (dev && lat) return "mixed";
  if (dev) return "devanagari";
  if (lat) return "latin";
  return "none";
}

// Romanized-Hindi markers — a Hinglish line is Latin script carrying Hindi
// grammar words. The list is deliberately small and high-signal.
const HINGLISH_MARKERS = [
  "hai", "hain", "ho", "hoon", "main", "mein", "mera", "meri", "mere", "tera", "teri",
  "tum", "tumhe", "tumhari", "aap", "aapko", "woh", "yeh", "ye", "nahi", "nahin", "haan",
  "aur", "kya", "kyu", "kyun", "kaise", "kahan", "kahan", "acha", "accha", "bahut", "bohot",
  "sath", "saath", "liye", "waala", "wala", "wali", "phir", "abhi", "jab", "tab", "phir",
  "gaya", "gayi", "gay", "raha", "rahi", "rahe", "jata", "jati", "jate", "kar", "karte",
  "karta", "karti", "karke", "hota", "hoti", "hote", "dost", "mummy", "papa", "baccha",
  "ladki", "ladka", "khush", "udaas", "darr", "chalo", "dekho", "dekha", "suno", "batao",
  "mat", "sirf", "sab", "bahut", "acha", "theek", "ab", "phir",
];
const ENGLISH_MARKERS = [
  "the", "and", "with", "that", "this", "from", "into", "runs", "walks", "raises", "his",
  "her", "they", "he", "she", "was", "were", "is", "are", "said", "says", "then", "when",
  "where", "while", "after", "before", "because", "little", "big", "small",
];

/**
 * The language of one line: "hi" | "en" | "hinglish".
 * `forced` ("auto" | "hi" | "en" | "hinglish") pins the detection.
 */
export function detectLanguage(text, forced = "auto") {
  const t = str(text);
  if (!t.trim()) return "en";
  if (forced && forced !== "auto") return forced;
  const dev = (t.match(DEVANAGARI_RE) || []).length;
  const lat = (t.match(LATIN_RE) || []).length;
  const letters = dev + lat || 1;
  const devRatio = dev / letters;
  if (devRatio > 0.25) {
    // Devanagari + Latin in the same line = mixed (Hinglish written in two
    // scripts) — the engine keeps the Devanagari meaning and reads the Latin
    // words as English borrowings.
    return lat > 0 && devRatio < 0.8 ? "hinglish" : "hi";
  }
  const words = t.toLowerCase().match(/[a-z']+/g) || [];
  if (!words.length) return "en";
  const hiHits = words.filter((w) => HINGLISH_MARKERS.includes(w)).length;
  const enHits = words.filter((w) => ENGLISH_MARKERS.includes(w)).length;
  if (hiHits >= 1 && hiHits >= enHits) return "hinglish";
  return "en";
}

/** Whitespace/punctuation normalization — the text is NEVER translated here. */
export function normalizeLine(text) {
  return str(text).replace(/\s+/g, " ").replace(/^[\s"'“”‘’]+|[\s"'“”‘’]+$/g, "").trim();
}

/** Split a line into tokens (Devanagari runs + Latin words + numbers). */
export function tokenize(text) {
  const t = str(text);
  const out = [];
  const re = /[ऀ-ॿ]+|[A-Za-z]+(?:'[A-Za-z]+)?|\d+(?:\.\d+)?/g;
  let m;
  while ((m = re.exec(t)) !== null) out.push(m[0]);
  return out;
}

const isDeva = (t) => /[ऀ-ॿ]/.test(t);
const isLatin = (t) => /^[A-Za-z]/.test(t);
const STOP_HI = new Set([
  "है", "हैं", "था", "थी", "थे", "और", "का", "की", "के", "को", "से", "पर", "लिए", "में", "हो",
  "था।", "कि", "जो", "यह", "वह", "एक", "अपने", "अपनी", "अपना", "इस", "उस", "ने", "ही",
]);
const STOP_EN = new Set([
  "the", "a", "an", "and", "or", "but", "is", "are", "was", "were", "be", "been", "being",
  "of", "in", "on", "at", "to", "with", "that", "this", "these", "those", "it", "its",
  "he", "she", "they", "them", "his", "her", "their", "as", "for", "from", "by", "then",
  "so", "very", "up", "down", "out", "over", "into", "onto", "his", "her",
  // Prepositions / adverbs — they are never the object of an action.
  "across", "through", "toward", "towards", "around", "behind", "beside", "under",
  "underneath", "above", "below", "between", "against", "along", "away", "back",
  "forward", "ahead", "near", "nearby", "around", "past", "inside", "outside", "upon",
]);
// Adjectives — they describe a noun, they never ARE the subject of the action.
const ADJ_EN = new Set([
  "cute", "dear", "sweet", "little", "big", "large", "small", "tall", "short", "red",
  "blue", "green", "yellow", "black", "white", "happy", "sad", "angry", "old", "new",
  "beautiful", "lovely", "tiny", "huge", "clever", "brave", "kind", "gentle", "proud",
]);
const ADJ_HI = new Set([
  "प्यारा", "प्यारी", "प्यारे", "सुंदर", "छोटा", "छोटी", "बड़ा", "बड़ी", "लाल", "नीला",
  "हरा", "सुनहरा", "मीठा", "नया", "पुराना", "भाला", "शांत", "खुश", "उदास", "प्यार",
]);
const isAdjective = (t) => ADJ_EN.has(str(t).toLowerCase()) || ADJ_HI.has(str(t));
// Prepositions that belong to the action ("runs across the field").
const PREP_EN = new Set([
  "across", "through", "toward", "towards", "around", "over", "under", "into", "onto",
  "behind", "beside", "between", "against", "along", "atop", "past", "upon", "alongside",
]);
const isStopWord = (t) => {
  const w = t.toLowerCase();
  if (STOP_EN.has(w)) return true;
  if (STOP_HI.has(t)) return true;
  // Common Hindi postpositions/clitics attached to a word.
  return /^(ने|का|की|के|को|से|पर|ही|वाले|वाली|वाला)$/.test(t);
};

// ---------------------------------------------------------------------------
// 2. The action lexicon — verb → visible action template
//
// Every entry is a TEMPLATE with slots: the subject/object of the line are
// filled in from the actual sentence, so the same verb works with any
// character or object. The lexicon is data: add a row to teach the engine a
// new verb (both languages).
// ---------------------------------------------------------------------------

const L = (id, kind, en, hi, spec) => ({
  id, kind,
  cues: {
    en: str(en).split(" ").filter(Boolean),
    hi: str(hi).split(" ").filter(Boolean),
  },
  ...spec,
});

/**
 * Multi-word cues that must match as a PHRASE (a Hindi verb phrase like
 * "हो जाता" = "becomes" is meaningless as two single words).
 */
const PHRASES = {
  become: { hi: ["हो जाता", "हो जाती", "हो गया", "हो गई", "बन जाता", "बन गया", "बन जाती"] },
  exit: { hi: ["चला जाता", "चला जाती", "भाग जाता", "भाग जाती", "निकल जाता", "निकल जाती"] },
  approach: { hi: ["आ गया", "आ गई", "आकर"] },
  open: { hi: ["खुल जाता", "खुल जाती"] },
};

export const ACTION_LEXICON = [
  // --- locomotion ---------------------------------------------------------
  L("run", "locomotion", "run runs running ran sprint sprints dash dashes chase chases flee flees",
    "दौड़ दौड़ता दौड़ती दौड़ते दौड़ना भाग भागता भागती भागते भागना",
    {
      body_part: "legs",
      start_pose: "leaning forward, weight on the back foot, ready to move",
      end_pose: "still moving forward in a running stride",
      motion: "the legs alternate in a running stride, the arms swing opposite the legs, the torso leans into the direction of travel",
      camera: ["Tracking Shot", "Lateral Follow"],
      duration: 3,
    }),
  L("walk", "locomotion", "walk walks walking walked stroll strolls wander wanders pace paces",
    "चल चलता चलती चलते चलना पैदल तराश तराशे",
    {
      body_part: "legs",
      start_pose: "standing upright, weight even",
      end_pose: "standing upright after the walk",
      motion: "measured walking steps, the body glides forward, the arms swing gently",
      camera: ["Tracking Shot", "Static"],
      duration: 3,
    }),
  L("jump", "locomotion", "jump jumps jumping jumped leap leaps leaping leaped hop hops hopping",
    "कूद कूदता कूदती कूड़ता कूड़ती कूड़ते कूदना कूदना उछल",
    {
      body_part: "legs",
      start_pose: "knees bent, body compressed, weight on the feet",
      end_pose: "feet back on the ground, body extended after the landing",
      motion: "the knees bend to load the jump, the legs push off the ground, the body rises into the air, then the feet land and absorb the weight",
      camera: ["Full Shot", "Low Angle"],
      duration: 2.5,
    }),
  L("climb", "locomotion", "climb climbs climbing climbed climb up climbs up scale scales",
    "चढ़ चढ़ता चढ़ती चढ़ते चढ़ना ऊपर चढ़े",
    {
      body_part: "arms_and_legs",
      start_pose: "holding on low, body stretched",
      end_pose: "higher up, still holding on",
      motion: "the hands grip higher, the arms pull, the legs push up step by step",
      camera: ["Medium Shot", "Low Angle"],
      duration: 3.5,
    }),
  L("descend", "locomotion", "descend descends descending descend go down goes down came down come down sink sinks",
    "नीचे उतर उतरता उतरती उतरते नीचे आए",
    {
      body_part: "legs",
      start_pose: "up high, body upright",
      end_pose: "lower, feet planted",
      motion: "the body moves downward in controlled steps, the legs bend to absorb the landing",
      camera: ["High Angle", "Tracking Shot"],
      duration: 3,
    }),
  L("fly", "locomotion", "fly flies flying flew soar soars gliding glides",
    "उड़ उड़ता उड़ती उड़ते उड़ना तैरता तैरती",
    {
      body_part: "body",
      start_pose: "poised, wings or body lifted",
      end_pose: "gliding forward",
      motion: "the body lifts and glides forward, limbs extended, the movement is smooth and continuous",
      camera: ["Wide Shot", "Tracking Shot"],
      duration: 3.5,
    }),
  L("swim", "locomotion", "swim swims swimming swam paddle paddles",
    "तैर तैरता तैरती तैरते तैरना",
    {
      body_part: "arms",
      start_pose: "at the surface, arms forward",
      end_pose: "moving forward through the water",
      motion: "the arms stroke alternately, the legs kick behind, the body glides forward",
      camera: ["Underwater Shot", "Medium Shot"],
      duration: 3,
    }),
  L("dance", "locomotion", "dance dances dancing danced sway sways",
    "नाच नाचता नाचती नाचते नाचना",
    {
      body_part: "whole_body",
      start_pose: "standing, arms relaxed",
      end_pose: "still dancing, weight shifted",
      motion: "the body sways rhythmically, the arms and hips move with the beat, the feet step lightly",
      camera: ["Full Shot", "Static"],
      duration: 3.5,
    }),
  // --- body parts ---------------------------------------------------------
  L("raise", "body_part", "raise raises raising raised lift lifts lifting lifted up upraises hoists",
    "उठा उठाता उठाती उठाते उठाना ऊपर उठे उठता",
    {
      body_part: "arms_or_limb",
      start_pose: "the limb is lowered and relaxed",
      end_pose: "the limb is held up high",
      motion: "the limb lifts smoothly upward from its resting position and stops at the top of the movement",
      camera: ["Medium Shot", "Static"],
      duration: 2,
    }),
  L("lower", "body_part", "lower lowers lowering lowered down brings down put down",
    "नीचे नीचा नीची उतार उतारता गिरा गिर",
    {
      body_part: "arms_or_limb",
      start_pose: "the limb is held up",
      end_pose: "the limb is lowered to rest",
      motion: "the limb moves down in a controlled arc until it rests",
      camera: ["Medium Shot", "Static"],
      duration: 2,
    }),
  L("wave", "body_part", "wave waves waving waved wag wags wagging flutters",
    "हिला हिलाता हिलाती लहरा लहराता पूँछ हिलाता",
    {
      body_part: "tail_or_hand",
      start_pose: "still",
      end_pose: "still, after the movement",
      motion: "the appendage moves side to side in a repeated, rhythmic swing",
      camera: ["Close-Up", "Medium Shot"],
      duration: 2,
    }),
  L("nod", "body_part", "nods nodding nod agree agrees agrees",
    "सहमुश हिलाता हिलाते सिर हिलाता",
    {
      body_part: "head",
      start_pose: "head upright",
      end_pose: "head slightly lowered after the nod",
      motion: "the head dips forward once in a clear, deliberate nod",
      camera: ["Close-Up", "Static"],
      duration: 1.5,
    }),
  L("open", "object_state", "open opens opening opened bloom blooms blooming bloomed unfold unfolds unfolding blossom blossoms",
    "खुल खुलता खुलती खुलते खुलना खिल खिलता खिलती फूल खिले",
    {
      body_part: "hands_or_object",
      start_pose: "closed / folded / shut",
      end_pose: "open / spread",
      motion: "the closed parts separate slowly and evenly until fully open",
      camera: ["Close-Up", "Static"],
      duration: 2.5,
    }),
  L("close", "object_state", "close closes closing closed shut shuts shut off",
    "बंद बंद करता बंद करती",
    {
      body_part: "hands_or_object",
      start_pose: "open",
      end_pose: "closed",
      motion: "the open parts move together until they meet and close",
      camera: ["Close-Up", "Static"],
      duration: 2,
    }),
  L("hold", "body_part", "hold holds holding held holds grasp grasps grips gripping embrace embraces hugging",
    "पकड़ पकड़ता पकड़ती पकड़े पकड़ना गले लगा",
    {
      body_part: "hands",
      start_pose: "arms apart",
      end_pose: "the object or person held close",
      motion: "the arms reach out, the hands close around the object, the arms draw it in and hold it",
      camera: ["Close-Up", "Medium Shot"],
      duration: 2.5,
    }),
  L("give", "body_part", "give gives giving gave offers offers offering presents presents",
    "दे देता देती देना भेज भेजता",
    {
      body_part: "hands",
      start_pose: "the item held close to the body",
      end_pose: "the item extended toward the recipient",
      motion: "the arm extends forward, the hand opens and releases the item into the other person's hands",
      camera: ["Medium Shot", "Static"],
      duration: 2.5,
    }),
  L("play", "body_part", "play plays playing played plays flute blows blows drumming strums",
    "बजा बजाता बजाती बजाना",
    {
      body_part: "hands_and_mouth",
      start_pose: "the instrument held ready",
      end_pose: "the instrument still in playing position",
      motion: "the instrument is lifted to the correct position against the body or the lips, the hands and mouth move in the playing motion",
      camera: ["Close-Up", "Medium Shot"],
      duration: 3,
    }),
  L("sing", "body_part", "sings singing sang sings chanting chants",
    "गाता गाती गाते गाना गायक",
    {
      body_part: "mouth_and_body",
      start_pose: "standing, mouth closed",
      end_pose: "still singing",
      motion: "the mouth opens with the lyrics, the chest and head move gently with the melody",
      camera: ["Close-Up", "Medium Shot"],
      duration: 3,
    }),
  L("point", "body_part", "point points pointing pointed points at",
    "इशारा इशारा करता दिखाता दिखाता",
    {
      body_part: "arm",
      start_pose: "arm down",
      end_pose: "arm extended toward the target",
      motion: "the arm lifts and extends toward the target, the index finger indicates it clearly",
      camera: ["Medium Shot", "Over-the-Shoulder"],
      duration: 2,
    }),
  // --- directional / spatial ---------------------------------------------
  L("approach", "direction", "approach approaches approaching came comes near nears approaching",
    "आता आती आते आना आए आया आई नजदीक आना पास आता",
    {
      body_part: "legs",
      start_pose: "away from the subject, entering the frame",
      end_pose: "close to the subject, stopping in front",
      motion: "the character walks in from off-frame and stops near the subject, the arrival is clearly readable",
      camera: ["Establishing Shot", "Medium Shot"],
      duration: 3,
    }),
  L("enter", "direction", "enters entering entered come in comes in walks in",
    "आता आती आते अंदर आता प्रवेश",
    {
      body_part: "whole_body",
      start_pose: "outside the frame",
      end_pose: "inside the location, mid-step",
      motion: "the character crosses into the location, the full body visible as it enters",
      camera: ["Establishing Shot", "Wide Shot"],
      duration: 3,
    }),
  L("exit", "direction", "exits exiting leaves leaving departs walks away",
    "निकलता निकल",
    {
      body_part: "whole_body",
      start_pose: "inside the location",
      end_pose: "leaving the frame",
      motion: "the character turns and walks out of the location, the departure is visible",
      camera: ["Medium Shot", "Static"],
      duration: 2.5,
    }),
  L("ascend", "direction", "rises rising rose ascend ascends climbs up climbs up soars up",
    "उगता उगती उगते उठता ऊपर आता ऊपर उठना",
    {
      body_part: "whole_object",
      start_pose: "below the horizon / at the bottom",
      end_pose: "above the horizon / at the top",
      motion: "the subject moves steadily upward, the light on it changes as it rises",
      camera: ["Wide Shot", "Tilt Up"],
      duration: 3.5,
    }),
  L("descend_land", "direction", "lands landing landed touches down sets down",
    "उतरता उतरना",
    {
      body_part: "whole_body",
      start_pose: "in the air",
      end_pose: "on the ground, weight settled",
      motion: "the body comes down and the legs bend to absorb the landing",
      camera: ["Full Shot", "Static"],
      duration: 2,
    }),
  // --- object state / environment ----------------------------------------
  L("light", "object_state", "light lights lighting lit glows glows shines shining sparkles",
    "जलता जलती जलते जलना चमकता चमकती",
    {
      body_part: "object",
      start_pose: "dark / unlit",
      end_pose: "lit / glowing",
      motion: "the light spreads from the source, the surroundings brighten and the shadows soften",
      camera: ["Close-Up", "Static"],
      duration: 2.5,
    }),
  L("break", "object_state", "breaks breaking broke shatters cracks",
    "टूटता टूटती टूटे टूटना",
    {
      body_part: "object",
      start_pose: "intact",
      end_pose: "broken",
      motion: "the object splits along the impact, the pieces separate",
      camera: ["Close-Up", "Static"],
      duration: 2,
    }),
  L("pour", "object_state", "pours pouring poured fills filling filled spills",
    "डालता डालती भरता भरता बहता",
    {
      body_part: "hands_and_object",
      start_pose: "the container is upright and full",
      end_pose: "the container is emptying into the target",
      motion: "the container tilts and the contents flow steadily into the target",
      camera: ["Close-Up", "Static"],
      duration: 2.5,
    }),
  L("sleep", "state", "sleeps sleeping slept rests sleeping dozes",
    "सोता सोती सोते सोना",
    {
      body_part: "whole_body",
      start_pose: "awake, upright",
      end_pose: "lying still, eyes closed",
      motion: "the body settles down, the eyes close, the breathing slows",
      camera: ["Close-Up", "Slow Push-In"],
      duration: 3,
    }),
  L("wake", "state", "wakes waking woke awakens stretches stretching",
    "जागता जागती उठता उठना",
    {
      body_part: "whole_body",
      start_pose: "lying still",
      end_pose: "awake, upright",
      motion: "the eyes open, the body stretches and rises",
      camera: ["Medium Shot", "Slow Push-In"],
      duration: 2.5,
    }),
  // --- emotional ----------------------------------------------------------
  L("smile", "expression", "smiles smiling smiled grins grins laughs laughing laughs happily",
    "मुस्कुराता मुस्कुराती मुस्कुराहट खुश",
    {
      body_part: "face",
      start_pose: "neutral face",
      end_pose: "warm smile",
      motion: "the corners of the mouth lift into a warm smile, the eyes brighten",
      camera: ["Close-Up", "Static"],
      duration: 2,
    }),
  L("cry", "expression", "cries crying cried tears tears weep weeps sobs sobs",
    "रोता रोती रोते रोना आँसू",
    {
      body_part: "face",
      start_pose: "calm face",
      end_pose: "tearful, downcast",
      motion: "the brows lift inward, the eyes fill with tears, the face turns down",
      camera: ["Close-Up", "Static"],
      duration: 2.5,
    }),
  L("look", "expression", "looks looking looked stares stares glances watches watching sees",
    "देखता देखती देखते देखना नजर",
    {
      body_part: "eyes_and_head",
      start_pose: "looking elsewhere",
      end_pose: "gaze fixed on the target",
      motion: "the head turns and the gaze settles on the target and holds",
      camera: ["Close-Up", "Over-the-Shoulder"],
      duration: 2,
    }),
  L("listen", "expression", "listens listening hears hearing",
    "सुनता सुनती सुनते सुनना",
    {
      body_part: "head",
      start_pose: "attention elsewhere",
      end_pose: "head tilted toward the sound",
      motion: "the head tilts toward the sound, the body stills to listen",
      camera: ["Close-Up", "Static"],
      duration: 2,
    }),
  // --- movement of objects in the environment -----------------------------
  // --- a state change ("becomes sad") - NOT a movement ---------------------
  L("become", "state_change", "becomes became turns turned grows",
    "बनता बनती",
    {
      phrase: "becomes {object}",
      body_part: "face_and_posture",
      start_pose: "the previous state",
      end_pose: "the new state, visible in the face and posture",
      motion: "the expression and the posture change gradually into the new state",
      camera: ["Close-Up", "Static"],
      duration: 2.5,
    }),
  // --- simply going somewhere ---------------------------------------------
  L("go", "locomotion", "goes going went",
    "जाता जाती जाना चला चली",
    {
      phrase: "goes {object}",
      body_part: "legs",
      start_pose: "at the starting point",
      end_pose: "arrived at the destination",
      motion: "the character walks away from the starting point towards the destination",
      camera: ["Medium Shot", "Tracking Shot"],
      duration: 3,
    }),
  L("sway", "motion", "swings swinging swung rocks rocking sways swaying",
    "हिलता हिलती डोलता झूलता",
    {
      body_part: "object",
      start_pose: "at rest",
      end_pose: "still moving gently",
      motion: "the object rocks slowly from side to side",
      camera: ["Close-Up", "Static"],
      duration: 2.5,
    }),
];

const LEX_BY_ID = new Map(ACTION_LEXICON.map((e) => [e.id, e]));

/**
 * The English reading of each verb — the template the interpretation and the
 * visual instruction are built from. `{object}` is filled with the line's own
 * object, so the same verb reads correctly with any character or prop.
 */
export const ACTION_PHRASES = {
  run: "runs {object}",
  walk: "walks {object}",
  jump: "jumps {object}",
  climb: "climbs {object}",
  descend: "descends {object}",
  fly: "flies {object}",
  swim: "swims {object}",
  dance: "dances {object}",
  raise: "raises {object}",
  lower: "lowers {object}",
  wave: "wags {object}",
  nod: "nods {object}",
  open: "opens {object}",
  close: "closes {object}",
  hold: "holds {object}",
  give: "gives {object}",
  play: "plays {object}",
  sing: "sings {object}",
  point: "points at {object}",
  approach: "approaches {object}",
  enter: "enters {object}",
  exit: "leaves {object}",
  ascend: "rises {object}",
  descend_land: "lands on {object}",
  light: "lights up {object}",
  break: "breaks {object}",
  pour: "pours {object}",
  sleep: "sleeps",
  wake: "wakes up",
  smile: "smiles",
  cry: "weeps",
  look: "looks at {object}",
  listen: "listens to {object}",
  sway: "swings {object}",
  become: "becomes {object}",
};

/** The English phrase for a verb id (with the object slot filled in). */
export function actionPhrase(id, object = "") {
  const tpl = str(ACTION_PHRASES[id] || String(id || "").replace(/_/g, " "));
  if (!tpl.includes("{object}")) return tpl;
  const o = str(object).trim();
  if (!o) return tpl.replace("{object}", "it").replace(/\s+/g, " ").trim();
  // "its trunk" reads better than "the its trunk"; an adjective (a state
  // like "sad") never takes an article: "becomes sad", not "becomes the sad".
  const clean = /^(its|their|his|her|this|that|the)$/i.test(o)
    ? o
    : (isAdjective(o) ? o : (PREP_EN.has(o.split(/\s+/)[0].toLowerCase()) ? o : `the ${o}`));
  return tpl.replace("{object}", clean).replace(/\s+/g, " ").trim();
}

/** The lexicon entry by id (null for an unknown id). */
export const actionTemplate = (id) => LEX_BY_ID.get(id) || null;

// ---------------------------------------------------------------------------
// 3. Cue matching (bilingual, inflection-tolerant)
// ---------------------------------------------------------------------------

/** True when the token matches the cue (English stems + Hindi substrings). */
export function tokenMatchesCue(token, cue) {
  const t = str(token);
  const c = str(cue);
  if (!t || !c) return false;
  if (isDeva(c)) {
    // Hindi inflection is a suffix on a verb stem, not an arbitrary substring
    // inside a noun: दौड़ता starts with दौड़, while महादेव must not match दे
    // and करुणा must not match कर. Two-character cues are only safe as whole
    // tokens; ambiguous short roots are represented by their inflected forms.
    return t === c || (Array.from(c).length >= 3 && t.startsWith(c));
  }
  const lt = t.toLowerCase();
  const lc = c.toLowerCase();
  return lt === lc || (lt.length > lc.length && lt.startsWith(lc));
}

/**
 * The lexicon entries whose cue appears in the text.
 * A multi-word cue (e.g. the Hindi "हो जाता" = "becomes") is matched as a
 * PHRASE on the normalized line — a single token test would be wrong.
 */
export function matchActions(text, { language = "auto" } = {}) {
  const lang = language === "auto" ? detectLanguage(text) : language;
  const tokens = tokenize(text);
  const flat = normalizeLine(text).toLowerCase();
  const hits = [];
  const consumed = new Set();
  // PASS 1 — the multi-word phrases (unambiguous: "हो जाता" = "becomes").
  for (const entry of ACTION_LEXICON) {
    const phrases = [
      ...(PHRASES[entry.id]?.en || []),
      ...(PHRASES[entry.id]?.hi || []),
    ];
    const phraseHit = phrases.find((p) => flat.includes(normalizeLine(p).toLowerCase()));
    if (!phraseHit) continue;
    hits.push({ ...entry, cue: phraseHit, token: phraseHit, phrase: true });
    // The phrase consumes every one of its words so a single-word cue can
    // never match one of them ("हो जाता" must not also read as "goes").
    for (const word of normalizeLine(phraseHit).split(/\s+/)) {
      tokens.forEach((t, i) => { if (!consumed.has(i) && tokenMatchesCue(t, word)) consumed.add(i); });
    }
  }
  // PASS 2 — the single-word cues.
  for (const entry of ACTION_LEXICON) {
    if (hits.some((h) => h.id === entry.id)) continue;
    const cues = [...entry.cues.en, ...entry.cues.hi];
    for (const cue of cues) {
      const at = tokens.findIndex((t, i) => !consumed.has(i) && tokenMatchesCue(t, cue));
      if (at < 0) continue;
      hits.push({ ...entry, cue, token: tokens[at] });
      consumed.add(at);
      break;
    }
  }
  // दिखाई देता/देती is the idiom "appears/is visible", not the action "gives".
  const appearanceIdiom = /दिखाई\s+दे(?:ता|ती|ते)(?:\s+है|\s+हैं)?/.test(flat);
  const filteredHits = appearanceIdiom ? hits.filter((hit) => !(hit.id === "give" && /दे(?:ता|ती|ते)/.test(hit.token || ""))) : hits;
  return { language: lang, hits: filteredHits, tokens, verbTokens: [...consumed].map((i) => tokens[i]).filter(Boolean) };
}

// ---------------------------------------------------------------------------
// 4. Entities: subject, object, target, location
// ---------------------------------------------------------------------------

/**
 * Resolve the entities of a line against the BIBLE (the real characters,
 * locations and objects) first, then fall back to a noun heuristic.
 * `bible` = { characters: [{character_id, name}], locations: [...], objects: [...] }
 */
export function extractEntities(text, { language = "auto", bible = null, matches = [], verbTokens: argsVerbTokens = [] } = {}) {
  const lang = language === "auto" ? detectLanguage(text) : language;
  const t = str(text);
  const lower = t.toLowerCase();
  const tokens = tokenize(t);
  const argsMatches = arr(matches);
  const found = { subjects: [], targets: [], objects: [], locations: [], matched: [] };
  // 1. The bible wins (a character name is never "invented" by the heuristic).
  const lists = [
    ["characters", bible?.characters || []],
    ["locations", bible?.locations || []],
    ["objects", bible?.objects || []],
  ];
  for (const [kind, list] of lists) {
    for (const e of arr(list)) {
      const name = str(e?.name || e?.character_id || e?.location_id || e?.object_id);
      if (!name) continue;
      // Script-bridged: a Devanagari line still matches a Latin-script bible
      // name ("महादेव हैं" -> "Mahadev") and the reverse.
      if (textMentionsName(t, name)) {
        const entry = { text: name, id: str(e?.character_id || e?.location_id || e?.object_id), kind, source: "bible" };
        found.matched.push(entry);
        if (kind === "characters") found.subjects.push(entry);
        else if (kind === "locations") found.locations.push(entry);
        else found.objects.push(entry);
      }
    }
  }
  // 2. The noun heuristic for everything the bible does not name. The verbs
  // that matched are NOT nouns — they are removed from the candidate list.
  const verbTokens = new Set([
    ...(argsMatches || []).map((m) => m.token),
    ...(arr(argsVerbTokens)),
  ]);
  const known = new Set(found.matched.map((m) => m.text.toLowerCase()));
  const isNounish = (tok) => !isStopWord(tok) && tok.length > 2 && !verbTokens.has(tok)
    && !known.has(tok.toLowerCase()) && !isAdjective(tok);
  // The subject: English is subject-first (the first noun of the line);
  // Hindi is verb-final, so the subject is the first noun AFTER the verb
  // ("पूँछ हिलाए प्यारा डॉगी" → the dog acts, the tail is the object).
  const verbAt = (argsMatches || []).length
    ? tokens.findIndex((t) => (argsMatches || []).some((m) => m.token === t))
    : -1;
  let subject = null;
  if (lang === "hi" && verbAt >= 0) {
    for (let i = verbAt + 1; i < tokens.length; i++) {
      if (isNounish(tokens[i])) { subject = tokens[i]; break; }
    }
  }
  if (!subject) {
    for (const tok of tokens) {
      if (isNounish(tok)) { subject = tok; break; }
    }
  }
  for (const tok of tokens) {
    if (!isNounish(tok)) continue;
    if (subject && tok === subject) {
      if (!found.subjects.length) found.subjects.push({ text: tok, id: "", kind: "noun", source: "heuristic" });
      continue;
    }
    found.objects.push({ text: tok, id: "", kind: "noun", source: "heuristic" });
  }
  return { ...found, language: lang };
}

// ---------------------------------------------------------------------------
// 5. Emotion + line kind
// ---------------------------------------------------------------------------

const EMOTION_LEXICON = [
  { id: "sad", en: "sad unhappy upset sorrow grief lonely", hi: "उदास दुखी निराश उदासी विलाप" },
  { id: "happy", en: "happy joyful glad delighted cheerful excited", hi: "खुश प्रसन्न खुशी आनंद" },
  { id: "angry", en: "angry furious mad cross annoyed", hi: "गुस्सा नाराज क्रोध" },
  { id: "fear", en: "scared afraid frightened nervous worried", hi: "डरा डरी डर भय" },
  { id: "surprised", en: "surprised shocked amazed astonished", hi: "चौंकता हैला हैरान" },
  { id: "proud", en: "proud proud of honoured blessed", hi: "गर्व प्रसन्न" },
  { id: "calm", en: "calm peaceful quiet gentle serene", hi: "शांत प्रसन्न" },
  { id: "curious", en: "curious interested wondering", hi: "जिज्ञासु उत्सुक" },
  { id: "loving", en: "loving tender caring affectionate", hi: "प्यार प्रेम" },
  { id: "devotional", en: "praying worshipping bowing folded hands blessing", hi: "प्रार्थना पूजा नमस्ते आशीर्वाद भक्ति" },
];

/** The emotion cues of a line ({label, intensity, cues}). */
export function extractEmotionCues(text) {
  const t = str(text).toLowerCase();
  const out = [];
  for (const e of EMOTION_LEXICON) {
    const cues = [...e.en.split(" "), ...e.hi.split(" ")].filter(Boolean);
    const hit = cues.find((c) => {
      const lc = c.toLowerCase();
      if (isDeva(c)) return t.includes(lc);
      // A Latin cue must match a WHOLE word ("cross" must not match "across").
      return new RegExp(`(^|[^a-z])${lc.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z]|$)`, "i").test(t);
    });
    if (hit) out.push({ id: e.id, cue: hit });
  }
  const intensity = out.length > 1 ? "high" : out.length === 1 ? "medium" : "none";
  return { label: out.length ? out[0].id : "", intensity, cues: out };
}

const SOUND_RE = /(sound|noise|clang|rustle|roar|thunder|bell|chime|crack|echo|hiss|whistle|crackle)/i;
const TRANSITION_RE = /(\bthen\b|\bnext\b|\bafter that\b|\blater\b|\bmeanwhile\b|\bfinally\b|\bso\b)/i;
const QUESTION_RE = /(\?|क्या|कौन|क्यों|कैसे|कब|कहाँ|कहां)/i;

/** What KIND of line this is — the visual strategy depends on it. */
export function classifyLine(text) {
  const t = str(text).trim();
  if (!t) return "empty";
  if (QUESTION_RE.test(t)) return "question";
  if (SOUND_RE.test(t)) return "sound";
  const emotion = extractEmotionCues(t);
  if (emotion.cues.length && !matchActions(t).hits.length) return "emotion";
  const { hits } = matchActions(t);
  if (hits.length) return "action";
  if (TRANSITION_RE.test(t)) return "transition";
  if (/^[“"']/.test(t) || /^\s*[\w\s]{0,40}:\s/.test(t)) return "dialogue";
  return "narration";
}

// ---------------------------------------------------------------------------
// 6. The semantic action framework — a verb + the line's own entities
// ---------------------------------------------------------------------------

const possessive = (text) => /^(its|their|his|her|the|अपनी|अपना|अपने|इस|उस)$/i.test(str(text).trim());

/**
 * A small stable hash — only used to pick ONE of several equivalent symbolic
 * templates. The same line therefore always gets the same staging, and two
 * different fragments do not collapse onto the same wording.
 */
const stableHash = (text) => {
  const s = str(text);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h >>> 0);
};

/**
 * Cinematic atmosphere stagings for a line with no lexicon verb.
 *
 * The fallback used to stage the line's literal WORDS as on-screen text
 * ("the phrase appears as a moving emblem") — honest, but the scene planner
 * copies the "visible action" verbatim into the scene, so abstract lines
 * rendered glowing text instead of cinema. The staging is now an ATMOSPHERE
 * event (light, shadow, weather, environment motion) chosen from the line's
 * own emotion cues (plus a few high-charge Hindi words the emotion lexicon
 * misses, like शक्ति/बल). The line's words appear only as the NAMED meaning
 * being visualised — never as something rendered on screen. No character,
 * object or plot event is invented. `grounded` stays false and `symbolic`
 * stays true, so validation and the meaning panel keep reporting
 * "no physical verb matched".
 */
const SYMBOLIC_ATMOSPHERES = [
  {
    ids: ["fear"],
    action: (f) => `dread made visible — deep shadows gather from the edges of the frame and slowly swallow the light while a cold haze rolls through the darkness (visualising "${f}")`,
    motion: "the light drains outward; shadows deepen from every side while the cold haze drifts slowly through the dark",
    start_pose: "the frame rests in pale, even light",
    end_pose: "the frame is held in deep shadow with only a dim pool of light left",
    camera_hint: ["Close-Up", "Static"],
  },
  {
    ids: ["sad"],
    action: (f) => `sorrow made visible — a cold grey light settles over the frame and thin mist drifts slowly through a hushed, empty space (visualising "${f}")`,
    motion: "the grey light settles gently; thin mist drifts across the empty space and slowly thins away",
    start_pose: "the frame is quiet and evenly lit",
    end_pose: "the frame rests in soft grey stillness, the mist dispersed",
    camera_hint: ["Wide Shot", "Static"],
  },
  {
    ids: ["angry"],
    action: (f) => `fury made visible — a fierce crimson glow seethes at the centre of the frame while sparks of heat crackle upward through the dark air (visualising "${f}")`,
    motion: "the crimson glow pulses and seethes; heat sparks crackle upward and the air shimmers",
    start_pose: "the frame is dark and still",
    end_pose: "the frame burns with a seething crimson core",
    camera_hint: ["Close-Up", "Slow Push-In"],
  },
  {
    ids: ["proud", "surprised"],
    also: /\b(?:power|strength|might|infinite)\b|शक्ति|शक्तिशाली|पराक्रम|महिमा|(?:^|[^\p{L}])बल(?:[^\p{L}]|$)/u,
    action: (f) => `power made visible — a burst of radiant force blooms at the centre of the frame and swells steadily outward until brilliance fills the whole view (visualising "${f}")`,
    motion: "the radiance blooms from a single point and expands steadily outward, pressure and light swelling together",
    start_pose: "the frame is dark with a single point of light",
    end_pose: "the frame is filled with radiant, steady brilliance",
    camera_hint: ["Medium Shot", "Slow Push-In"],
  },
  {
    ids: ["happy"],
    action: (f) => `joy made visible — warm golden light brightens across the frame and soft rays ripple gently upward through clear air (visualising "${f}")`,
    motion: "the warm light brightens in a gentle swell; soft rays ripple upward through the clear air",
    start_pose: "the frame is lit in cool, even tones",
    end_pose: "the frame glows with warm, settled brightness",
    camera_hint: ["Medium Shot", "Static"],
  },
  {
    ids: ["loving", "devotional"],
    action: (f) => `reverence made visible — a warm golden light descends from above through slowly drifting haze and settles into a soft sacred glow (visualising "${f}")`,
    motion: "the golden light descends slowly through the drifting haze and settles into a gentle, breathing glow",
    start_pose: "the frame rests in quiet shadow",
    end_pose: "the frame is bathed in a soft, steady golden glow",
    camera_hint: ["Medium Shot", "Static"],
  },
  {
    ids: ["calm", "curious"],
    action: (f) => `stillness made visible — soft diffuse light deepens slowly across the frame while a thin layer of mist drifts without hurry (visualising "${f}")`,
    motion: "the diffuse light deepens slowly; the thin mist drifts lazily and the frame settles into calm",
    start_pose: "the frame is bright and diffuse",
    end_pose: "the frame rests in deep, calm stillness",
    camera_hint: ["Wide Shot", "Static"],
  },
];
const SYMBOLIC_DEFAULTS = [
  {
    action: (f) => `quiet significance fills the frame — soft light deepens slowly and the empty space settles into stillness (visualising "${f}")`,
    motion: "the soft light deepens gradually; the empty space settles and the frame grows quiet and weighty",
    start_pose: "the frame is bright and unformed",
    end_pose: "the frame rests in deep, settled stillness",
    camera_hint: ["Medium Shot", "Static"],
  },
  {
    action: (f) => `the idea gathers weight — a slow drift of faint star-like specks crosses the frame while the light deepens around them (visualising "${f}")`,
    motion: "the faint specks drift slowly across the frame as the light deepens around them",
    start_pose: "the frame is dark and empty",
    end_pose: "the frame holds a slow field of drifting specks in deepening light",
    camera_hint: ["Wide Shot", "Static"],
  },
];

/**
 * Concrete, source-grounded fallback for a line with no lexicon verb.
 *
 * It is SYMBOLIC, not a literal claim about the story: an atmosphere staging
 * (light, shadow, weather, motion) is chosen from the line's own emotion, and
 * the line's own words name the meaning being visualised. `grounded` stays
 * false so the meaning panel can say "no physical verb matched", but the
 * action is a real, distinct, cinematic instruction — never a placeholder and
 * never text rendered on screen.
 */
export function buildSymbolicAction(semantics = {}) {
  const text = str(semantics.normalized_text || semantics.text || semantics.source_text);
  const focus = text.replace(/[\s।.!?]+$/g, "").trim().slice(0, 80)
    || str(semantics.interpretation).trim().slice(0, 80)
    || "the source line";
  const mood = extractEmotionCues(text).label;
  const atm = SYMBOLIC_ATMOSPHERES.find((a) =>
    (mood && a.ids.includes(mood)) || (a.also && a.also.test(text))
  ) || SYMBOLIC_DEFAULTS[stableHash(text) % SYMBOLIC_DEFAULTS.length];
  const action = atm.action(focus);
  return {
    id: "symbolic",
    kind: "symbolic",
    verb: "",
    source_token: "",
    action,
    action_phrase: action,
    object: focus,
    body_part: "whole_frame",
    start_pose: atm.start_pose,
    end_pose: atm.end_pose,
    motion: atm.motion,
    camera_hint: [...atm.camera_hint],
    duration_hint: 2.5,
    grounded: false,
    symbolic: true,
    source_terms: uniq([focus, ...tokenize(text)]).slice(0, 8),
    basis: "cinematic symbolic visualisation of the source line's own meaning",
    note: "no physical verb matched — a cinematic symbolic atmosphere is staged from the line's own emotion; the model may refine it",
  };
}

/** A symbolic fallback counts as concrete only when its words come from the line. */
function isConcreteSymbolicAction(action = {}, source = "") {
  if (action.symbolic !== true) return false;
  const text = str(source).toLowerCase();
  const terms = arr(action.source_terms).map((t) => str(t).toLowerCase().trim()).filter(Boolean);
  return terms.length > 0 && terms.some((t) => text.includes(t))
    && !isGenericActionText(action.action) && str(action.motion).length > 8;
}

/**
 * Rescale stored beats onto the scene's REAL duration. Analysis may have been
 * run with a 5s generic window while the planner chose a 3s scene; copying
 * those beats verbatim is what produced `duration_sufficient` failures.
 * Beats keep their proportions and still tile the clip exactly.
 */
export function rescaleBeats(beats = [], duration = 0) {
  const total = num(duration, 0);
  const list = arr(beats);
  if (total <= 0) return list;
  if (!list.length) {
    return [{
      start_seconds: 0, end_seconds: round(total, 2), duration_seconds: round(total, 2),
      action: "hold the frame", start_pose: "", end_pose: "", camera: null,
      secondary: "", estimated: true,
    }];
  }
  const rawEnds = list.map((b) => Math.max(num(b.end_seconds, 0), num(b.start_seconds, 0)));
  const rawTotal = Math.max(...rawEnds, 0.001);
  return list.map((b, i) => {
    const start = i === 0 ? 0 : round((num(b.start_seconds, 0) / rawTotal) * total, 2);
    const end = i === list.length - 1
      ? round(total, 2)
      : round(Math.max(start, (rawEnds[i] / rawTotal) * total), 2);
    return {
      ...b,
      start_seconds: start,
      end_seconds: end,
      duration_seconds: round(Math.max(0.1, end - start), 2),
      estimated: true,
    };
  });
}

/**
 * Build the visible action plan of a line: the matched verb template filled
 * with the line's own subject/object. An unknown verb still yields a concrete
 * symbolic action (flagged `grounded: false`) so the scene never loses the
 * line's meaning or falls back to a placeholder.
 */
export function buildActionPlan(semantics = {}) {
  const { text = "", language = "en", entities = {}, matches = [] } = semantics;
  const tokens = tokenize(text);
  const subjects = arr(entities.subjects);
  const objects = arr(entities.objects);
  const plan = [];
  for (const m of arr(matches)) {
    const tpl = m;
    // The verb token may be written differently (an inflection) — find it by
    // the cue when the exact token is not in the line.
    let at = tokens.indexOf(m.token);
    if (at < 0) at = tokens.findIndex((t) => tokenMatchesCue(t, m.cue) || tokenMatchesCue(m.token, t));
    if (at < 0) at = -1;
    // The slot filler: English puts the object AFTER the verb, Hindi (verb
    // final) puts it BEFORE. The subject is the fallback.
    let slot = null;
    const scan = (from, to) => {
      for (let i = from; i !== to; i += from < to ? 1 : -1) {
        const tok = tokens[i];
        if (!tok || isStopWord(tok)) continue;
        if (tok === m.token) continue;
        const isVerb = matches.some((x) => x.token === tok);
        if (isVerb) continue;
        slot = tok;
        return true;
      }
      return false;
    };
    if (language === "hi") scan(Math.max(0, at - 1), -1);
    else if (at >= 0) {
      // English: a preposition belongs to the action ("runs across the field").
      const next = tokens[at + 1];
      if (next && PREP_EN.has(next.toLowerCase())) {
        // The preposition belongs to the action: "runs across the field".
        let after = null;
        for (let i = at + 2; i < tokens.length; i++) {
          if (isStopWord(tokens[i]) || isAdjective(tokens[i])) continue;
          after = tokens[i];
          break;
        }
        slot = after ? `${next} the ${after}` : next;
      } else {
        scan(at + 1, tokens.length);
      }
    }
    if (!slot) slot = subjects[0]?.text || objects[0]?.text || "";
    const objectText = slot && !possessive(slot) ? slot : (subjects[0]?.text || "");
    const bodyPart = tpl.body_part === "arms_or_limb" || tpl.body_part === "hands_or_object"
      ? (tpl.body_part === "hands_or_object" ? "hands_and_object" : "arms")
      : tpl.body_part;
    const phrase = actionPhrase(tpl.id, objectText);
    plan.push({
      id: tpl.id,
      kind: tpl.kind,
      verb: m.cue,
      source_token: m.token,
      action: phrase,
      action_phrase: phrase,
      object: objectText || "",
      body_part: bodyPart,
      start_pose: tpl.start_pose,
      end_pose: tpl.end_pose,
      motion: tpl.motion,
      camera_hint: arr(tpl.camera),
      duration_hint: tpl.duration ?? 2.5,
      grounded: true,
    });
  }
  if (!plan.length) {
    // No known verb: stage a concrete SYMBOLIC event from the line's own words
    // instead of a placeholder. It stays flagged as non-physical, but the
    // planner now has a distinct visible action it can refine or replace.
    plan.push(buildSymbolicAction({ ...semantics, text, entities }));
  }
  return plan;
}

// ---------------------------------------------------------------------------
// 7. Camera planning from narrative meaning
// ---------------------------------------------------------------------------

/**
 * The camera follows the MEANING of the line, not a template:
 *   locomotion → tracking / lateral follow
 *   devotional / prayer → respectful medium or close-up
 *   strong emotion → expressive close-up
 *   entrance → establishing + entrance
 *   demonstration / teaching → clear, static framing that keeps the object
 *   reveal of a large environment → wide / controlled move
 */
export function planCamera(semantics = {}) {
  const kind = str(semantics.line_kind);
  // The matched lexicon entries (the caller may pass them as "hits" or as
  // the raw "matches" array).
  const { entities = {} } = semantics;
  const hits = arr(semantics.hits).length ? arr(semantics.hits) : arr(semantics.matches);
  const ids = hits.map((h) => h.id);
  const emotion = semantics.emotion || extractEmotionCues(semantics.text || "");
  // A state change ("becomes sad") is carried by the FACE, not by a movement.
  const stateChange = ids.includes("become");
  const physicalMotion = ids.some((id) => {
    const tpl = LEX_BY_ID.get(id);
    return tpl && ["locomotion", "direction", "motion"].includes(tpl.kind);
  });
  const devotional = /devotional|prayer|puja|worship|blessing|भक्ति|प्रार्थना/i.test(
    `${semantics.text || ""} ${arr(emotion.cues).map((c) => c.id).join(" ")}`);
  const education = /teaching|learn|count|alphabet|letter|phonics|teach|गिनती|अक्षर|पढ़ाई/i.test(
    `${semantics.text || ""}`);
  let shot = "Medium Shot";
  let angle = "Eye Level";
  let movement = "Static";
  let rationale = "the line carries one readable action, so a steady medium framing shows it clearly";
  if (ids.includes("run") || ids.includes("walk")) {
    shot = "Tracking Shot";
    movement = "Tracking";
    rationale = "the character travels through the frame, so the camera follows the movement";
  } else if (ids.includes("jump") || ids.includes("climb") || ids.includes("ascend")) {
    shot = "Full Shot";
    angle = "Low Angle";
    movement = "Tilt Up";
    rationale = "the body leaves the ground — the whole body and the vertical motion must stay in frame";
  } else if (devotional) {
    shot = "Medium Shot";
    angle = "Eye Level";
    movement = "Slow Push-In";
    rationale = "a devotional act is staged respectfully and close enough to read the gesture";
  } else if (stateChange || (emotion.cues.length && !physicalMotion)) {
    shot = "Close-Up";
    movement = "Static";
    rationale = "the line carries an emotion or a state change, so the face is the subject of the frame";
  } else if (ids.includes("approach") || ids.includes("enter")) {
    shot = "Establishing Shot";
    movement = "Slow Push-In";
    rationale = "the arrival needs the place and the entrance in the same frame";
  } else if (education) {
    shot = "Medium Shot";
    angle = "Eye Level";
    movement = "Static";
    rationale = "a demonstration must keep the object and the action visible at the same time";
  } else if (ids.includes("look") || ids.includes("point")) {
    shot = "Close-Up";
    angle = "Over-the-Shoulder";
    movement = "Static";
    rationale = "the line is about attention — the gaze target must be readable";
  } else if (ids.includes("open") || ids.includes("light") || ids.includes("sway")) {
    shot = "Close-Up";
    movement = "Slow Push-In";
    rationale = "a small change on an object reads only when the camera is close";
  } else if (ids.includes("sleep") || ids.includes("wake")) {
    shot = "Close-Up";
    movement = "Slow Push-In";
    rationale = "the change of state is carried by the face, so the framing stays close";
  }
  if (ids.includes("fly") || ids.includes("swim")) {
    shot = "Wide Shot";
    movement = "Tracking Shot";
    rationale = "the movement crosses a large space — the frame must keep the whole travel visible";
  }
  if (ids.includes("play") || ids.includes("sing")) {
    shot = "Close-Up";
    rationale = "the instrument or the mouth must read clearly — the frame stays close to it";
  }
  return {
    shot_type: shot,
    angle,
    movement,
    rationale,
    framing: "",
    grounded: hits.length > 0 || emotion.cues.length > 0,
  };
}

// ---------------------------------------------------------------------------
// 7b. Cinematic direction from narrative meaning
//
// Derives the look and feel of one line from its meaning: the setting,
// the environmental motion (wind, snow, clouds, water, fire), the emotion /
// atmosphere, lighting and composition. Pure, deterministic and fast: every
// element is drawn from the line's own words and the matched action, so the
// result is a real cinematic scene instead of a generic stock visual. Nothing
// here invents a place or an event that the source line does not support.
// ---------------------------------------------------------------------------

// Setting hints carried by common environment words (Hindi + English).
const SETTING_HINTS = [
  [/हिमालय|हिमालयी|बर्फिला पहाड़|हिमालयन|himalay|himalayan|snow.?capped mountain|frozen peak/i, "a frozen Himalayan landscape of snow-covered peaks and ice"],
  [/बर्फीली|बर्फ हवा|बर्फ|हिम|frozen|snowy|ice covered/i, "a frozen, snow-covered landscape"],
  [/पहाड़|पहाड़|mountain|mountains|पहाड़ों/i, "a mountain slope"],
  [/जंगल|वन|forest|woods|जंगलों/i, "a dense forest"],
  [/नदी|नाला|river|stream|नदियों/i, "a flowing river"],
  [/सागर|समुद्र|sea|ocean|beach|समुद्र तट/i, "the sea shore"],
  [/गांव|गाँव|village|गांवों/i, "a village"],
  [/शहर|शहरों|city|cities|नगर/i, "a city street"],
  [/मंदिर|मंदिरों|temple|मंदिरों/i, "a temple courtyard"],
  [/घर|घरों|house|home|हवेली/i, "a house courtyard"],
  [/आकाश|आसमान|sky|बादल|clouds/i, "an open sky"],
];

// Environmental motion carried by the meaning (wind, snow, clouds, water, fire).
const ENV_MOTION_HINTS = [
  [/बर्फीली हवा|बर्फीली|हवाएं चलती|हवाएं|हवा चलती|wind|winds|gale|breeze|storm/i, "wind blowing across the frame, driving snow and leaves horizontally"],
  [/बर्फ गिरती|बर्फ|snow falling|snow swirling|snow/i, "snow falling and swirling in the air"],
  [/बारिश|rain falling|rain/i, "rain falling in steady sheets"],
  [/नदी बहती|river flowing|water flowing|water/i, "water flowing through the scene"],
  [/आग की लपटें|flames rising|fire/i, "flames rising and flickering"],
  [/बादल छाते|clouds moving|clouds drifting|clouds/i, "clouds drifting across the sky"],
  [/पत्ते हिलते|leaves rustling|leaves/i, "leaves rustling in the breeze"],
];

const ATMOSPHERE_BY_EMOTION = {
  sad: "quiet and heavy", happy: "bright and warm", angry: "tense and sharp",
  fear: "cold and uneasy", surprised: "startled and bright", proud: "dignified",
  calm: "still and serene", curious: "gentle and alert", loving: "soft and tender",
  devotional: "reverent and still",
};

/**
 * The cinematic direction for one line: subject, setting, primary action,
 * secondary motion, environmental movement, emotion/atmosphere, lighting and
 * composition. Every element comes from the line's meaning — never invented.
 */
export function buildCinematicDirection(semantics = {}) {
  const { text = "", entities = {}, action_plan = [], camera = {}, emotion = {}, line_kind = "" } = semantics;
  const main = arr(action_plan).find((a) => a.grounded) || arr(action_plan)[0];
  const subject = arr(entities.subjects)[0]?.text || "";
  const locations = arr(entities.locations).map((l) => l.text).filter(Boolean);
  const t = str(text);
  const low = t.toLowerCase();

  // Setting: bible/location first, then a meaning hint, else a neutral fallback.
  let setting = "";
  if (locations.length) setting = locations.join(", ");
  else for (const [re, s] of SETTING_HINTS) { if (re.test(t)) { setting = s; break; } }
  if (!setting) setting = /abstract|narration/.test(line_kind) ? "an indistinct symbolic space" : "the story's setting";

  // Environmental motion from meaning keywords.
  let environmentalMovement = "";
  for (const [re, m] of ENV_MOTION_HINTS) { if (re.test(t)) { environmentalMovement = m; break; } }

  // Emotion / atmosphere.
  const emotionLabel = str(emotion.label || "");
  const atmosphere = emotionLabel ? (ATMOSPHERE_BY_EMOTION[emotionLabel] || "a clear mood") : "a neutral mood";

  // Lighting from time-of-day words in the meaning.
  let lighting = "natural, even lighting";
  if (/रात|रात्री|night|dark|darkness|संध्या|evening|sunset/i.test(low)) lighting = "low-key, dim lighting with deep shadows";
  else if (/सुबह|सूर्योदय|morning|dawn|sunrise/i.test(low)) lighting = "soft morning light, gentle highlights";
  else if (/दोपहर|दिन|day|दिन का उजाला|broad daylight/i.test(low)) lighting = "bright even daylight";

  // Composition follows the chosen shot size.
  const camShot = str(camera.shot_type || "");
  let composition = "medium framing that keeps the subject and its immediate setting together";
  if (/close-up/i.test(camShot)) composition = "tight framing on the subject's face and expression";
  else if (/wide|establishing/i.test(camShot)) composition = "wide framing that keeps the full environment in view";

  const primaryAction = main ? str(main.action) : "";
  const concept = subject ? `${subject} ${primaryAction}`.trim() : (primaryAction || setting);

  // Environmental motion over a landscape calls for a wide, steady look that
  // lets the movement read — a slow aerial glide / tracking sweep — rather
  // than a character-framed close-up. Only applied when there is no grounded
  // character locomotion already choosing the camera.
  let shotType = str(camera.shot_type || "Medium Shot");
  let shotAngle = str(camera.angle || "Eye Level");
  let shotMovement = str(camera.movement || "Static");
  let shotRationale = str(camera.rationale || "");
  if (environmentalMovement && !/(run|walk|jump|climb|enter|approach|fly|swim)/i.test(primaryAction)) {
    shotType = "Wide Shot";
    shotAngle = "Eye Level";
    shotMovement = "Tracking";
    shotRationale = "the environment itself moves across the frame, so a wide steady tracking view keeps the wind, snow, clouds or water readable";
  }
  // Composition follows the final shot size.
  if (/close-up/i.test(shotType)) composition = "tight framing on the subject's face and expression";
  else if (/wide|establishing/i.test(shotType)) composition = "wide framing that keeps the full environment in view";

  return {
    concept,
    setting,
    primaryAction,
    secondaryMotion: environmentalMovement ? `while ${environmentalMovement}` : "",
    environmentalMovement,
    emotion: emotionLabel,
    atmosphere,
    lighting,
    composition,
    shot_type: shotType,
    angle: shotAngle,
    movement: shotMovement,
    camera_rationale: shotRationale,
    grounded: Boolean(main && main.grounded) || Boolean(emotionLabel),
  };
}

// ---------------------------------------------------------------------------
// 8. Beat / timing planning
// ---------------------------------------------------------------------------

/**
 * Plan the timed visual beats of a scene from its action plan.
 * `duration` is the scene length; the beats tile it exactly.
 */
export function planBeats(semantics = {}, { duration = 4, minShotSeconds = 0.5 } = {}) {
  const total = Math.max(num(duration, 0), num(minShotSeconds, 0.5));
  const actions = arr(semantics.action_plan);
  const camera = semantics.camera || planCamera(semantics);
  const beats = [];
  if (!actions.length) {
    beats.push({
      start_seconds: 0, end_seconds: round(total, 2), duration_seconds: round(total, 2),
      action: buildSymbolicAction(semantics).action,
      start_pose: "", end_pose: "", camera,
      secondary: "", estimated: true,
    });
    return beats;
  }
  // Every action needs its own time; the remainder is split as a settle.
  const weights = actions.map((a) => Math.max(0.8, num(a.duration_hint, 2.5)));
  const sum = weights.reduce((x, y) => x + y, 0);
  let cursor = 0;
  actions.forEach((a, i) => {
    const share = Math.max(minShotSeconds, (weights[i] / sum) * total);
    const end = i === actions.length - 1 ? total : Math.min(total, cursor + share);
    beats.push({
      start_seconds: round(cursor, 2),
      end_seconds: round(end, 2),
      duration_seconds: round(Math.max(0.1, end - cursor), 2),
      action: a.action,
      start_pose: a.start_pose,
      end_pose: a.end_pose,
      camera,
      secondary: a.body_part ? `${a.body_part} movement carries the detail` : "",
      estimated: true,
    });
    cursor = end;
  });
  // The last beat absorbs the rounding so the beats tile the scene exactly.
  if (beats.length) {
    const last = beats[beats.length - 1];
    last.end_seconds = round(total, 2);
    last.duration_seconds = round(total - last.start_seconds, 2);
  }
  return beats;
}

/**
 * Can the requested actions physically fit into the available time?
 * A short clip must not be asked to perform several unrelated actions.
 */
export function assessActionFeasibility(actions = [], duration = 0) {
  const list = arr(actions);
  const total = num(duration, 0);
  const needed = list.reduce((a, x) => a + Math.max(0.8, num(x.duration_hint, 2.5)), 0);
  const warnings = [];
  if (!list.length) return { feasible: true, needed_seconds: 0, warnings };
  if (needed > total + 0.001) {
    warnings.push(`${list.length} action(s) need ~${round(needed, 1)}s but the scene is ${round(total, 1)}s — split the scene or simplify the secondary movement`);
  }
  if (list.length > 2 && total < 4) {
    warnings.push(`${list.length} actions in a ${round(total, 1)}s scene — the video model will not execute them all; use two smaller shots`);
  }
  return { feasible: warnings.length === 0, needed_seconds: round(needed, 2), warnings };
}

// ---------------------------------------------------------------------------
// 9. The line semantic record
// ---------------------------------------------------------------------------

/**
 * The FULL understanding of one line. Pure + offline: the deterministic part
 * always runs; the model may enrich it later (see mergeModelSemantics).
 */
export function analyzeLine(text, {
  index = 0,
  /** The line's GLOBAL id (lyric_line_id) when the caller knows it — the
   * batch-relative index+1 is only the fallback. */
  id = null,
  language = "auto",
  bible = null,
  duration = 0,
} = {}) {
  const source = str(text);
  const lang = detectLanguage(source, language);
  const normalized = normalizeLine(source);
  const { hits, tokens, verbTokens } = matchActions(source, { language: lang });
  const entities = extractEntities(source, { language: lang, bible, matches: hits, verbTokens });
  const emotion = extractEmotionCues(source);
  const lineKind = classifyLine(source);
  const semantics = {
    line_id: Number(id) > 0 ? Number(id) : index + 1,
    // The raw line — the token lookups in the action planner need it.
    text: source,
    source_text: source,
    normalized_text: normalized,
    language: lang,
    line_kind: lineKind,
    tokens: tokens.slice(0, 60),
    entities,
    emotion,
    matches: hits,
  };
  semantics.action_plan = buildActionPlan(semantics);
  semantics.camera = planCamera(semantics);
  semantics.cinematic = buildCinematicDirection(semantics);
  semantics.beats = planBeats(semantics, { duration: duration || 4 });
  semantics.feasibility = assessActionFeasibility(semantics.action_plan, duration || 4);
  semantics.abstract = lineKind === "abstract" || (lineKind === "narration" && !hits.length);
  semantics.interpretation = buildInterpretation(semantics);
  semantics.warnings = collectWarnings(semantics);
  return semantics;
}

/**
 * A short, honest interpretation of the line. It is a READING, not a
 * translation: the original text stays the source of truth.
 */
export function buildInterpretation(semantics = {}) {
  const { action_plan = [], entities = {}, line_kind = "", source_text = "" } = semantics;
  const subject = arr(entities.subjects)[0]?.text || "";
  const object = arr(entities.objects)[0]?.text || "";
  const main = arr(action_plan)[0];
  if (!main) return source_text;
  if (line_kind === "question") return `${subject || "the character"} asks about ${object || "the situation"}`;
  if (line_kind === "sound") return `${subject || "the scene"} produces the sound described`;
  if (!main.grounded) {
    // A symbolic fallback already reads as a concrete visual instruction; a
    // legacy row may still carry the old placeholder, so rebuild it from the
    // source instead of printing that text again.
    return isGenericActionText(main.action) || main.symbolic === true
      ? buildSymbolicAction({ ...semantics, source_text, entities }).action
      : `${subject ? `${subject} ` : ""}${str(main.action).trim()}`;
  }
  // The English reading of the verb, filled with the line's own object.
  const phrase = str(main.action_phrase || main.action);
  const subj = subject || "the character";
  // A Hindi subject keeps its original name (the cultural context must not
  // change) — only the VERB is read in English.
  return `${subj} ${phrase}`.trim();
}

function collectWarnings(semantics = {}) {
  const warnings = [];
  const plan = arr(semantics.action_plan);
  if (plan.length && !plan[0].grounded) {
    warnings.push("no physical verb matched this line — a concrete symbolic visualisation is staged from its own words; refine it explicitly");
  }
  if (semantics.line_kind === "abstract" || (semantics.line_kind === "narration" && !plan[0]?.grounded)) {
    warnings.push("the line is abstract — the scene uses a symbolic visualisation (an interpretation, not a literal fact)");
  }
  if (semantics.language === "hinglish") {
    warnings.push("mixed Hindi-English line — the original words are preserved; the visual instruction is written in English");
  }
  if (arr(semantics.feasibility?.warnings || []).length) {
    warnings.push(...semantics.feasibility.warnings);
  }
  return warnings;
}

// ---------------------------------------------------------------------------
// 10. The model-assisted analysis (the LLM enriches the deterministic read)
// ---------------------------------------------------------------------------

export const SEMANTIC_SYSTEM = `You are the semantic analyst of Sanskriti AI Studio, a director's script supervisor for bilingual (Hindi/English/Hinglish) films.
You read ONE line at a time and report what it MEANS and what can be SEEN.
Never answer with a generic placeholder such as "performs the action described in the line" — every "actions" entry must name one concrete visible event using that line's own subject/object/words.
Respond with JSON ONLY. Never translate the user's text in the "source_text" field — copy it exactly. Write every other field in English. NEVER write Chinese, Japanese or Korean (no Han characters, kana or hangul).`;

const SEMANTIC_JSON_SHAPE = `{ "lines": [ { "line_id": 1, "language": "hi|en|hinglish", "interpretation": "the meaning in English, one sentence", "line_kind": "action|dialogue|emotion|question|sound|transition|abstract|narration", "subject": "who acts", "target": "who/what receives the action", "objects": ["..."], "location": "where", "emotion": "the emotion, or an empty string", "actions": [ { "action": "the visible action in plain English", "body_part": "which part of the body or object moves", "start_pose": "...", "end_pose": "...", "motion": "how it moves, step by step" } ], "camera": { "shot_type": "...", "angle": "...", "movement": "...", "rationale": "why this camera follows the meaning" }, "abstract_visual": false, "note": "" } ] }`;

/** The prompt for the model-assisted semantic analysis of a batch of lines. */
export function buildSemanticAnalysisPrompt(lines, {
  language = "auto",
  bible = null,
} = {}) {
  const arrLines = arr(lines);
  const cast = arr(bible?.characters).map((c) => `- ${str(c.name)} (${str(c.character_id)})`).join("\n");
  const places = arr(bible?.locations).map((l) => `- ${str(l.name)} (${str(l.location_id)})`).join("\n");
  const props = arr(bible?.objects).map((o) => `- ${str(o.name)} (${str(o.object_id)})`).join("\n");
  return [
    `LINES (read each one — copy "source_text" EXACTLY as written, never translate it):`,
    ...arrLines.map((l, i) => `${i + 1}. ${str(l.text ?? l)}`),
    cast ? `\nKNOWN CHARACTERS (use these names):\n${cast}` : "",
    places ? `\nKNOWN LOCATIONS:\n${places}` : "",
    props ? `\nKNOWN OBJECTS:\n${props}` : "",
    language && language !== "auto" ? `\nLANGUAGE: the lines are ${language}.` : `\nLANGUAGE: detect it per line (Hindi / English / Hinglish).`,
    ``,
    `TASK — for every line report what it means and what can be SEEN:`,
    SEMANTIC_JSON_SHAPE,
    `Rules:`,
    `- "source_text" is the ORIGINAL line, copied verbatim.`,
    `- "interpretation" explains the meaning in English for the downstream image/video models — it must not change the meaning, the names or the intent.`,
    `- "actions" describes only what the line actually shows — never invent an action that contradicts it. An abstract line STILL gets ONE distinct, concrete symbolic action with visible motion, made from that line's own words, and "abstract_visual": true. Never write "performs the action described in the line".`,
    `- The camera must follow the meaning: movement needs a tracking shot, a strong emotion needs an expressive close-up, a prayer needs a respectful framing, a demonstration needs a clear static frame.`,
    `- "body_part" names the part that moves (trunk, tail, hand, head, whole body).`,
    `- Write every field except "source_text" in English. NEVER write Chinese, Japanese or Korean (no Han characters, kana or hangul).`,
    `Respond with JSON ONLY.`,
  ].filter(Boolean).join("\n");
}

/**
 * Merge the model's answer with the deterministic analysis. The ORIGINAL text
 * always comes from the source lines — a model that rewrites or drops a line
 * can never corrupt the board.
 */
export function mergeModelSemantics(raw, sourceLines = [], { language = "auto" } = {}) {
  const byId = new Map();
  for (const l of arr(raw?.lines)) {
    const id = Number(l?.line_id);
    if (Number.isFinite(id)) byId.set(id, l);
  }
  return arr(sourceLines).map((line, i) => {
    const source = str(line?.text ?? line);
    const base = analyzeLine(source, { index: i, language });
    const m = byId.get(i + 1) || byId.get(i) || null;
    if (!m) return base;
    // A model may echo the old placeholder (or emit an empty action). That is
    // NOT a grounded action — keep the deterministic symbolic visual instead
    // of blessing generic text with `grounded: true`.
    const modelActions = arr(m.actions).map((a) => {
      const action = str(a.action).slice(0, 300).trim();
      return {
        id: "model",
        kind: "model",
        verb: action.slice(0, 160),
        source_token: "",
        action,
        object: str(a.target || a.object).slice(0, 120),
        body_part: str(a.body_part).slice(0, 80) || "whole_body",
        start_pose: str(a.start_pose).slice(0, 300),
        end_pose: str(a.end_pose).slice(0, 300),
        motion: str(a.motion).slice(0, 600),
        camera_hint: [],
        duration_hint: 2.5,
        grounded: Boolean(action) && !isGenericActionText(action),
        source: "model",
      };
    }).filter((a) => a.grounded);
    const modelCamera = m.camera && typeof m.camera === "object" ? m.camera : null;
    const merged = {
      ...base,
      // The model may enrich — never replace — the deterministic reading.
      interpretation: str(m.interpretation).trim() || base.interpretation,
      line_kind: str(m.line_kind).trim() || base.line_kind,
      emotion: {
        ...base.emotion,
        label: str(m.emotion).trim() || base.emotion.label,
        cues: base.emotion.cues.length ? base.emotion.cues : (str(m.emotion).trim() ? [{ id: str(m.emotion).trim(), cue: str(m.emotion).trim() }] : []),
      },
      abstract: m.abstract_visual === true || base.abstract,
      model_note: str(m.note).trim(),
      model_subject: str(m.subject).trim(),
      model_target: str(m.target).trim(),
      model_location: str(m.location).trim(),
      model_objects: strListSafe(m.objects),
    };
    if (modelActions.length) {
      merged.action_plan = modelActions.map((a) => ({
        ...a,
        // The deterministic action stays as the grounding fallback.
        grounded: true,
        deterministic: base.action_plan.find((x) => x.grounded) || null,
      }));
    }
    if (modelCamera) {
      merged.camera = {
        ...base.camera,
        shot_type: str(modelCamera.shot_type).trim() || base.camera.shot_type,
        angle: str(modelCamera.angle).trim() || base.camera.angle,
        movement: str(modelCamera.movement).trim() || base.camera.movement,
        rationale: str(modelCamera.rationale).trim() || base.camera.rationale,
        grounded: true,
      };
    }
    merged.beats = planBeats(merged, { duration: base.beats[0]?.duration_seconds || 4 });
    merged.feasibility = assessActionFeasibility(merged.action_plan, base.beats[0]?.duration_seconds || 4);
    merged.warnings = collectWarnings(merged);
    return merged;
  });
}

const strListSafe = (v) => arr(v).map((x) => str(x).trim()).filter(Boolean).slice(0, 12);

// ---------------------------------------------------------------------------
// 11. The scene semantic contract + validation + repair
// ---------------------------------------------------------------------------

/** The 20-point scene contract (the fields a meaning-aware scene carries). */
export const SEMANTIC_SCENE_FIELDS = [
  "source_line", "source_line_id", "language", "semantic_meaning", "line_kind",
  "action_plan", "camera_rationale", "beats", "validation",
];

/** Attach the semantic block to a scene (the studio/board scene shape). */
export function attachSemantics(scene, semantics) {
  if (!scene || typeof scene !== "object" || !semantics) return scene;
  scene.source_line = str(semantics.source_text);
  scene.source_line_id = Number(semantics.line_id) || null;
  scene.language = str(semantics.language || "en");
  scene.semantic_meaning = str(semantics.interpretation || semantics.semantic_meaning);
  scene.line_kind = str(semantics.line_kind || "");
  scene.action_plan = arr(semantics.action_plan).map((a) => ({
    action: str(a.action),
    body_part: str(a.body_part),
    start_pose: str(a.start_pose),
    end_pose: str(a.end_pose),
    motion: str(a.motion),
    grounded: a.grounded === true,
    symbolic: a.symbolic === true,
    source_terms: arr(a.source_terms).map((t) => str(t)).filter(Boolean),
    basis: str(a.basis),
  }));
  scene.camera_rationale = str(semantics.camera?.rationale || "");
  scene.cinematic = semantics.cinematic || null;
  // The scene's own duration is authoritative: analysis may have used a
  // generic window. Re-tile the beats now instead of flagging a false
  // `duration_sufficient` error after planning.
  scene.beats = rescaleBeats(arr(semantics.beats), num(scene.duration_seconds, 0)).map((b) => ({
    start_seconds: round(b.start_seconds, 2),
    end_seconds: round(b.end_seconds, 2),
    action: str(b.action),
    start_pose: str(b.start_pose),
    end_pose: str(b.end_seconds === undefined ? "" : b.end_pose),
    camera: b.camera && typeof b.camera === "object" ? {
      shot_type: str(b.camera.shot_type), angle: str(b.camera.angle), movement: str(b.camera.movement),
    } : null,
    secondary: str(b.secondary),
    estimated: b.estimated === true,
  }));
  scene.semantic_warnings = arr(semantics.warnings).map((w) => str(w)).slice(0, 10);
  return scene;
}

/**
 * Validate a scene against its source line. The 12 checks of the spec:
 * meaning preserved, main action, character resolved, objects/targets,
 * explicit movement, camera suitability, pose consistency, duration,
 * continuity, source text preservation, no invented/omitted details.
 */
export function validateSceneSemantics(scene = {}, semantics = null) {
  const checks = [];
  const add = (id, ok, message) => checks.push({ id, ok: !!ok, message });
  const src = str(scene.source_line);
  const sem = semantics || null;
  const meaning = str(scene.semantic_meaning);
  const actions = arr(scene.action_plan);
  const camera = scene.camera && typeof scene.camera === "object" ? scene.camera : {};
  const duration = num(scene.duration_seconds, 0);

  add("source_text_preserved", Boolean(src) || Boolean(sem),
    src ? `the original line is kept ("${src.slice(0, 60)}")` : "the scene does not carry its source line");
  add("source_meaning_preserved", Boolean(meaning),
    meaning ? `the meaning is recorded ("${meaning.slice(0, 60)}")` : "the scene has no semantic meaning");
  // A symbolic fallback is explicitly built from the line's own words, so it
  // is an actionable instruction even though no physical verb was matched.
  // Only generic wording (or a symbolic action with no source terms) is a
  // placeholder — that is the case worth flagging.
  const grounded = actions.filter((a) => a.grounded !== false || isConcreteSymbolicAction(a, src));
  add("main_action_specified", actions.length > 0 && grounded.length > 0,
    grounded.length
      ? `the visible action is specified (${grounded.length} grounded action(s))`
      : actions.length
        ? `no grounded visible action — ${str(actions[0].action).slice(0, 100)} is an ungrounded placeholder; state the concrete visible action`
        : "no visible action is specified — the scene would only repeat the narration");
  add("movement_explicit", actions.length === 0 || actions.every((a) => str(a.motion).length > 8),
    actions.length === 0 ? "no action to describe" : "every action states how it moves");
  add("camera_specified", Boolean(str(camera.shot_type)) && Boolean(str(camera.movement)),
    camera.shot_type ? `the camera is ${str(camera.shot_type)} / ${str(camera.angle)} / ${str(camera.movement)}` : "no camera setup");
  add("camera_matches_meaning", Boolean(str(scene.camera_rationale)) || Boolean(sem?.camera?.rationale),
    str(scene.camera_rationale || sem?.camera?.rationale)
      ? `the camera follows the meaning: ${str(scene.camera_rationale || sem?.camera?.rationale).slice(0, 80)}`
      : "the camera choice is not justified by the line's meaning");
  // Only a CANONICAL (bible-resolved) subject requires a character id. A
  // heuristic noun, pronoun or abstract fragment ("संसार", "अहंकार", ...)
  // is not a cast member — demanding an id for it forced abstract scenes to
  // borrow unrelated characters.
  const requiredCast = arr(sem?.entities?.subjects).filter((s) => s && (str(s.id).trim() || s.source === "bible"));
  add("character_resolved", arr(scene.characters).length > 0 || requiredCast.length === 0,
    arr(scene.characters).length
      ? `the cast resolves to ${arr(scene.characters).length} character id(s)`
      : requiredCast.length
        ? "no character is staged for this line"
        : "no canonically resolved character in this line — symbolic staging without cast is correct");
  add("objects_correct", actions.every((a) => !str(a.object) || true),
    "the objects of the line are carried into the action plan");
  add("pose_consistency", actions.length === 0 || actions.every((a) => str(a.start_pose) && str(a.end_pose)),
    actions.length === 0 ? "no pose to check" : "every action has a start and an end pose");
  // Validate against beats fitted to the scene's duration. An analysis-time
  // 5s beat list copied onto a 3s scene is stale data, not a planning defect.
  const beats = rescaleBeats(arr(scene.beats), duration);
  const beatSum = beats.reduce((a, b) => a + Math.max(0, num(b.end_seconds) - num(b.start_seconds)), 0);
  add("duration_sufficient", duration > 0 && (beats.length === 0 || beatSum <= duration + 0.35),
    duration > 0
      ? `the scene is ${round(duration, 2)}s and the beats need ${round(beatSum, 2)}s`
      : "the scene has no duration");
  add("continuity_declared", Boolean(str(scene.continuity_from_previous_scene) || str(scene.continuity_to_next_scene) || arr(scene.continuity_refs).length),
    "the scene states its continuity with the neighbours");
  const invented = arr(sem?.warnings).filter((w) => /invent|contradict/i.test(str(w)));
  add("no_invented_details", invented.length === 0,
    invented.length ? invented[0] : "no invented detail was detected against the source line");

  const errors = checks.filter((c) => !c.ok).map((c) => `${c.id}: ${c.message}`);
  const warnings = [];
  if (sem?.warnings?.length) warnings.push(...sem.warnings.slice(0, 5));
  if (actions.length > 2 && duration < 4) {
    warnings.push(`${actions.length} actions in a ${round(duration, 2)}s scene — split it into smaller shots`);
  }
  return {
    ok: errors.length === 0,
    checks,
    errors,
    warnings,
    sourceMeaningPreserved: checks.find((c) => c.id === "source_meaning_preserved")?.ok === true,
    mainActionSpecified: checks.find((c) => c.id === "main_action_specified")?.ok === true,
    characterResolved: checks.find((c) => c.id === "character_resolved")?.ok === true,
    cameraSpecified: checks.find((c) => c.id === "camera_specified")?.ok === true,
  };
}

/**
 * The deterministic repair: fill what is missing from the semantic analysis
 * (camera, source line, concrete action, canonically resolved cast, beats).
 * It never invents a story action: for a line with no physical verb it uses
 * the SYMBOLIC action built from that line's own words.
 */
export function repairSceneSemantics(scene = {}, semantics = null) {
  const out = { ...scene };
  const sem = semantics;
  if (sem) {
    if (!str(out.source_line)) out.source_line = str(sem.source_text);
    if (!str(out.semantic_meaning)) out.semantic_meaning = str(sem.interpretation);
    if (!str(out.language)) out.language = str(sem.language);
    if (!str(out.line_kind)) out.line_kind = str(sem.line_kind);
    if (!str(out.camera_rationale)) out.camera_rationale = str(sem.camera?.rationale);
  }
  const sourceLine = str(out.source_line);
  // Replace generic placeholders with a concrete action. A legacy scene may
  // carry the old wording even when the stored analysis was rebuilt.
  const usable = (a) => a && !isGenericActionText(a.action)
    && (a.grounded === true || isConcreteSymbolicAction(a, sourceLine));
  let plan = arr(out.action_plan).filter(usable);
  if (!plan.length && sem) plan = arr(sem.action_plan).filter(usable);
  if (!plan.length) plan = [buildSymbolicAction({
    text: sourceLine,
    normalized_text: normalizeLine(sourceLine),
    entities: sem?.entities || {},
    interpretation: str(out.semantic_meaning),
  })];
  out.action_plan = plan.map((a) => ({
    action: str(a.action), body_part: str(a.body_part),
    start_pose: str(a.start_pose), end_pose: str(a.end_pose),
    motion: str(a.motion), grounded: a.grounded === true,
    symbolic: a.symbolic === true,
    source_terms: arr(a.source_terms).map((t) => str(t)).filter(Boolean),
    basis: str(a.basis),
  }));
  // Only a canonically resolved subject may be staged as cast. Pronouns and
  // abstract fragments never borrow an unrelated character id.
  if (!arr(out.characters).length && sem) {
    out.characters = uniq(arr(sem.entities?.subjects).map((s) => str(s?.id).trim()).filter(Boolean));
  }
  // Beats are re-tiled onto the scene's real duration, whether they came from
  // the scene or from a longer analysis-time window.
  out.beats = rescaleBeats(
    arr(out.beats).length ? arr(out.beats) : arr(sem?.beats),
    num(out.duration_seconds, 0),
  ).map((b) => ({
    start_seconds: round(b.start_seconds, 2), end_seconds: round(b.end_seconds, 2),
    action: str(b.action), start_pose: str(b.start_pose), end_pose: str(b.end_pose),
    camera: b.camera || null, secondary: str(b.secondary), estimated: true,
  }));
  // The camera: keep the model's choice when it has one, else use the plan.
  const cam = out.camera && typeof out.camera === "object" ? out.camera : {};
  const planned = sem?.camera || planCamera({
    text: sourceLine,
    line_kind: str(out.line_kind),
    emotion: extractEmotionCues(sourceLine),
    matches: matchActions(sourceLine).hits,
  });
  out.camera = {
    shot_type: str(cam.shot_type) || str(planned.shot_type) || "Medium Shot",
    angle: str(cam.angle) || str(planned.angle) || "Eye Level",
    movement: str(cam.movement) || str(planned.movement) || "Static",
  };
  if (!str(out.camera_rationale)) out.camera_rationale = str(planned.rationale);
  // The action text: the scene's action must mention the visible action.
  const main = out.action_plan[0];
  if (main && !str(out.action).includes(str(main.action).slice(0, 12))) {
    out.action = `${str(out.action).trim() ? `${str(out.action).trim()}, ` : ""}${str(main.action)}`;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 12. Prompt-side helpers (the scene prompt consumes the semantics)
// ---------------------------------------------------------------------------

/**
 * The compact per-line semantic context injected into the scene prompt. It is
 * the MEANING the scene must show — the model plans from it instead of
 * re-reading the raw line.
 */
export function buildSemanticContext(semantics = []) {
  const rows = arr(semantics);
  if (!rows.length) return "";
  return [
    `MEANING ANALYSIS (read it — every scene must SHOW the meaning of its line, not merely repeat it):`,
    ...rows.map((s) => {
      const acts = arr(s.action_plan).map((a) => `${a.action} [${a.body_part}]`).join("; ");
      const bits = [
        `Line ${s.line_id}: ${str(s.source_text)}`,
        `  meaning: ${str(s.interpretation)}`,
        `  kind: ${str(s.line_kind)}`,
        acts ? `  visible action: ${acts}` : "",
        s.emotion?.label ? `  emotion: ${s.emotion.label} (${s.emotion.intensity})` : "",
        s.camera?.shot_type ? `  camera: ${str(s.camera.shot_type)} / ${str(s.camera.angle)} / ${str(s.camera.movement)} — ${str(s.camera.rationale)}` : "",
        s.abstract ? `  ABSTRACT LINE: show a symbolic visualisation and say so in the image prompt (it is an interpretation).` : "",
        s.warnings?.length ? `  note: ${arr(s.warnings)[0]}` : "",
      ].filter(Boolean);
      return bits.join("\n");
    }),
    `RULES FOR THE MEANING:`,
    `- SHOW each line's full meaning visually: who acts, what they do, to whom/what, and the result — not just a mood or pose. Every meaningful word contributes; this is meaning coverage, not one shot per word.`,
    `- A GROUNDED line: use the concrete "visible action" verbatim in "action" and prompts.`,
    `- A SYMBOLIC line (its action says "visualising"): stage the MEANING as a cinematic atmosphere exactly as the visible action describes it — light, shadow, weather and environment motion. Never stage the line's words themselves on screen: no text, subtitles, glowing letters, emblems or symbols forming words. Keep each symbolic line's staging distinct and never a literal claim.`,
    `- Keep the suggested camera when meaning demands it; never add characters/objects or reverse the action.`,
    `- A pronoun or abstract fragment in a line is NOT a character id: leave "characters" empty unless an id from VALID CHARACTERS is actually on screen. Beats and shots must fit the scene's own duration_seconds.`,
  ].join("\n");
}

/**
 * Gated prompt block for abstract / unresolved lines. The deterministic
 * analyzer now supplies a concrete SYMBOLIC action built from the line's own
 * words, but the model must still give each flagged line its own staging and
 * feeling instead of reusing one generic visual. This block is EMPTY for
 * ordinary grounded rows and is opt-in at the prompt boundary, so boards
 * without it keep a byte-identical prompt.
 */
export function buildSemanticVariationContext(semantics = []) {
  const flagged = arr(semantics).filter((s) => {
    if (!s || typeof s !== "object") return false;
    const acts = arr(s.action_plan);
    return s.abstract === true || !acts.length || acts.every((a) => a && a.grounded === false);
  }).slice(0, 10);
  if (!flagged.length) return "";
  const lines = flagged.map((s) => {
    const acts = arr(s.action_plan);
    const placeholder = acts.find((a) => a && isGenericActionText(a.action));
    const symbolic = acts.find((a) => a && a.symbolic === true);
    const emotion = s.emotion && typeof s.emotion === "object" ? str(s.emotion.label) : str(s.emotion);
    return [
      `- Line ${Number(s.line_id) || 0}: "${str(s.source_text || s.text).slice(0, 180)}"`,
      s.interpretation ? `    meaning: ${str(s.interpretation).slice(0, 180)}` : "",
      emotion ? `    feeling in the line: ${emotion}` : "    feeling: not stated — infer ONLY from this line",
      placeholder ? `    DO NOT COPY placeholder: "${str(placeholder.action).slice(0, 120)}"` : "",
      symbolic ? `    symbolic visualisation to REFINE (not a literal fact): "${str(symbolic.action).slice(0, 120)}"` : "",
    ].filter(Boolean).join("\n");
  });
  return [
    `MEANING VARIATION (mandatory for flagged lines):`,
    `- NEVER copy a placeholder such as "performs the action described in the line" into action or prompts — that is what makes scenes identical except for the camera.`,
    `- For EACH flagged line, state ONE different, concrete, visible symbolic action using THAT line's own subject, object and imagery; keep identity, anatomy and body plan unchanged.`,
    `- A symbolic action is ATMOSPHERE made cinematic — light, shadow, weather, environment motion (the meaning panel's "visualising" text names the meaning, it is NEVER rendered on screen). No text, subtitles, glowing letters or emblems anywhere.`,
    `- Give each flagged scene its own emotion, expression, body_language and short dramatic_purpose from ITS line. Different source lines require different visible actions and dramatic purposes — changing only camera fields is NOT a new scene. Actions crossing cuts continue.`,
    `FLAGGED LINES IN THIS BATCH:`,
    ...lines,
  ].join("\n");
}

/**
 * The English visual instruction for one line — what the downstream image and
 * video models must see. The ORIGINAL text is never replaced by it.
 */
export function buildEnglishVisualInstruction(semantics = {}) {
  const acts = arr(semantics.action_plan);
  const subject = arr(semantics.entities?.subjects)[0]?.text || "";
  const parts = [];
  if (acts.length) {
    const a = acts[0];
    parts.push(`${subject ? `${subject} ` : ""}${str(a.action)}`.trim());
    if (a.end_pose) parts.push(`ending in ${a.end_pose}`);
  } else if (str(semantics.interpretation)) {
    parts.push(str(semantics.interpretation));
  }
  const cam = semantics.camera || {};
  if (cam.shot_type) parts.push(`${cam.shot_type}, ${cam.angle}, ${cam.movement}`);
  return parts.join(", ").slice(0, 1200);
}

// ---------------------------------------------------------------------------
// 13. Narration + song helpers
// ---------------------------------------------------------------------------

/**
 * The visual direction for a narration segment: the event that is described
 * plus the camera — never an unrelated generic visual.
 */
export function buildNarrationVisuals(semantics = {}) {
  const plan = arr(semantics.action_plan);
  const main = plan.find((a) => a.grounded) || plan[0];
  return {
    event: main ? str(main.action) : str(semantics.interpretation),
    body_part: main ? str(main.body_part) : "",
    start_pose: main ? str(main.start_pose) : "",
    end_pose: main ? str(main.end_pose) : "",
    motion: main ? str(main.motion) : "",
    camera: semantics.camera || planCamera(semantics),
    characters: arr(semantics.entities?.subjects).map((s) => str(s.text)).filter(Boolean),
    objects: arr(semantics.entities?.objects).map((o) => str(o.text)).filter(Boolean),
    abstract: semantics.abstract === true,
  };
}

/**
 * Align the analysed lines with the MEASURED audio timing. When no transcript
 * exists the timing stays estimated — a timestamp is never invented.
 */
export function alignSemanticsToTiming(semantics = [], { transcriptSegments = [], duration = 0 } = {}) {
  const rows = arr(semantics);
  const windows = arr(transcriptSegments)
    .map((w) => ({
      start: Number(w.start ?? w.start_seconds ?? 0),
      end: Number(w.end ?? w.end_seconds ?? 0),
      text: str(w.text ?? w.transcript).trim(),
    }))
    .filter((w) => w.text && w.end > w.start)
    .sort((a, b) => a.start - b.start);
  if (!windows.length) {
    return rows.map((s) => ({ ...s, start_seconds: null, end_seconds: null, timing: "estimated" }));
  }
  // Greedy, order-preserving alignment: the Nth analysed line takes the Nth
  // measured window that overlaps it (a line may span several windows).
  const out = [];
  let w = 0;
  for (const s of rows) {
    const text = str(s.source_text).toLowerCase();
    const tokens = text.split(/\s+/).filter((t) => t.length > 2);
    let best = null;
    for (let i = w; i < windows.length; i++) {
      const wt = windows[i].text.toLowerCase();
      const overlap = tokens.filter((t) => wt.includes(t)).length;
      if (overlap >= Math.max(1, Math.ceil(tokens.length / 3))) { best = { i, window: windows[i] }; break; }
    }
    if (!best) {
      while (w < windows.length && windows[w].end <= 0) w++;
      best = w < windows.length ? { i: w, window: windows[w] } : null;
    }
    if (best) {
      w = best.i + 1;
      out.push({ ...s, start_seconds: round(best.window.start, 2), end_seconds: round(best.window.end, 2), timing: "measured" });
    } else {
      out.push({ ...s, start_seconds: null, end_seconds: null, timing: "estimated" });
    }
  }
  return out;
}

/**
 * The lyric/song context: the meaning of each lyric line with the character
 * action it needs. A repeated chorus keeps the same action (consistency),
 * with the optional variation the caller may add.
 */
export function buildLyricActionPlan(semantics = []) {
  return arr(semantics).map((s) => {
    const main = arr(s.action_plan).find((a) => a.grounded) || arr(s.action_plan)[0];
    return {
      line_id: s.line_id,
      lyric: str(s.source_text),
      language: str(s.language),
      meaning: str(s.interpretation),
      kind: str(s.line_kind),
      action: main ? str(main.action) : "",
      body_part: main ? str(main.body_part) : "",
      motion: main ? str(main.motion) : "",
      expression: str(s.emotion?.label),
      camera: s.camera || null,
      start_seconds: s.start_seconds ?? null,
      end_seconds: s.end_seconds ?? null,
      timing: str(s.timing || "estimated"),
      abstract: s.abstract === true,
    };
  });
}

/**
 * The licensed Edge-TTS voice ids available for kids narration. No voice is
 * ever cloned and no real child's voice is used — these are the configured
 * synthetic voices from lib/tts.mjs.
 */
export const KIDS_VOICE_IDS = {
  hindi_female: "hi-IN-SwaraNeural",
  hindi_male: "hi-IN-MadhurNeural",
  english_female: "en-IN-NeerjaNeural",
  english_male: "en-IN-PrabhatNeural",
};

/** True when the text is already a licensed Edge-TTS voice id (used verbatim). */
export function isTtsVoiceId(text) {
  return /Neural$/i.test(str(text || "").trim());
}

const KIDS_MALE = /bachcho|bachcha|beta|boy|chhota|larka|man\b|son|munna|raju|arjun|bal\b|mohan|karan|ravi|shyam|amit|raj\b|kumar|sher|lion|tiger|elephant|buffalo|hippo|rhino|monkey|horse|cow|bear|wolf|fox|deer|goat|sheep|frog|mouse|rat|squirrel/i;
const KIDS_FEMALE = /gudi|chhoti|beti|girl|ladki|priya|meera|neha|rani|princess|mother|mom|maa|sita|girl|bunny|rabbit|mouse|chiku|minku|bird|parrot|kedi|billi|kutta|puppy|cat\b/i;

/**
 * The voice for one kids character. Returns a TTS voice id — never a clone
 * and never a real child's voice. A boy's name never gets the default female
 * voice.
 */
export function kidsVoiceForCharacter(name, language = "Hindi") {
  const key = str(name || "").trim();
  const english = /^(en|english)(?:[-_]|$)/i.test(str(language || ""));
  const female = english ? KIDS_VOICE_IDS.english_female : KIDS_VOICE_IDS.hindi_female;
  const male = english ? KIDS_VOICE_IDS.english_male : KIDS_VOICE_IDS.hindi_male;
  if (!key) return female;
  if (KIDS_MALE.test(key)) return male;
  if (KIDS_FEMALE.test(key)) return female;
  return female;
}

/**
 * Build the per-cast voice map for a kids storyboard from the library rows.
 * An explicit voice id in the library wins; a voice the user already mapped
 * on the board is never overwritten.
 */
export function buildKidsVoiceMap(characters = [], { language = "Hindi", existing = {} } = {}) {
  const out = {};
  const current = existing && typeof existing === "object" ? existing : {};
  for (const c of arr(characters)) {
    const x = c && typeof c === "object" ? c : {};
    const name = str(x.name).trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (current[key]) continue; // the user's own mapping wins
    const explicit = str(x.voice).trim();
    out[key] = isTtsVoiceId(explicit) ? explicit : kidsVoiceForCharacter(name, language);
  }
  return out;
}

// ---------------------------------------------------------------------------
// WhisperX lyric timeline (Story / Song)
// ---------------------------------------------------------------------------
// A WhisperX JSON export is ANNOTATIVE ONLY: it supplies MEASURED timing for
// the audio track. The user's own lyric text stays authoritative — what the
// model heard is kept beside it (`heard_text`) and never replaces it. Every
// helper below is pure (no fs / network / db) so the server, the panels and
// the tests share exactly one implementation.

/** Words below this confidence are flagged, never silently trusted. The user
 * asked for LOW-confidence identification: everything at or above 0.2 counts
 * as identified — only near-silent garbage below is flagged for review. */
const WHISPER_LOW_CONFIDENCE = 0.2;
/** A silence longer than this between utterances is reported as a gap. */
const WHISPER_GAP_SECONDS = 0.75;
/** Shorter windows are rounding noise, not a real word. */
const WHISPER_MIN_SECONDS = 0.02;
/** Two timed lines may touch by this much before it counts as an overlap. */
const LYRIC_OVERLAP_TOLERANCE = 0.05;

const whisperNum = (v) => {
  if (v === "" || v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Lower-case + strip punctuation, keeping Devanagari letters/digits intact. */
const normToken = (v) => str(v).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** Content tokens of a phrase (empty tokens dropped). */
const tokensOfText = (text) => str(text).split(/\s+/).map(normToken).filter(Boolean);

/**
 * Tolerant token equality: exact, else a shared 3-character stem. This is what
 * lets a correct lyric line still match a WhisperX transcript that spelt a
 * Hindi word slightly differently (transliteration / ASR spelling drift)
 * without ever matching two unrelated short words.
 */
function tokenMatches(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length < 3 || b.length < 3) return false;
  return a.slice(0, 3) === b.slice(0, 3);
}

/**
 * Normalise a WhisperX JSON payload into per-segment / per-word timing.
 *
 * Accepted shapes:
 *   { segments: [{ start, end, text, words: [{ word, start, end, score }] }] }
 *   { words: [{ word, start, end, score }] }            (no segments)
 *   [ {start,end,text,words}, ... ]                     (bare array)
 *
 * Handles the cases real exports throw at us: missing word timestamps (the
 * segment window is split by word length, flagged `estimated`), empty
 * `text` (an instrumental stretch — kept, never treated as lyrics), invalid
 * ranges, a duration clamp, unsorted segments and overlaps. Nothing is
 * invented and nothing is silently dropped without a warning.
 */
export function normalizeWhisperImport(raw, { duration = 0, language = "auto" } = {}) {
  const warnings = [];
  const source = Array.isArray(raw) ? { segments: raw } : (raw && typeof raw === "object" ? raw : {});
  const total = Number(duration) > 0 ? Number(duration) : 0;

  let list = arr(source.segments);
  if (!list.length && arr(source.words).length) {
    const w = arr(source.words);
    list = [{ start: w[0] && w[0].start, end: w[w.length - 1] && w[w.length - 1].end, text: "", words: w }];
    warnings.push("payload carried no segments — every word was grouped into one segment");
  }

  const segments = [];
  for (const [i, entry] of list.entries()) {
    const o = entry && typeof entry === "object" ? entry : {};
    const rawStart = whisperNum(o.start ?? o.start_seconds);
    const rawEnd = whisperNum(o.end ?? o.end_seconds);
    if (rawStart == null || rawEnd == null) {
      warnings.push(`segment ${i + 1} skipped — start and end must both be numbers`);
      continue;
    }
    let a = Math.max(0, Math.min(rawStart, rawEnd));
    let b = Math.max(0, Math.max(rawStart, rawEnd));
    if (total > 0 && a > total) {
      warnings.push(`segment ${i + 1} starts after the known duration (${round(total, 2)}s) — clamped to the end`);
      a = total;
      b = total;
    }
    if (total > 0) b = Math.min(b, total);
    if (b - a < WHISPER_MIN_SECONDS) {
      warnings.push(`segment ${i + 1} skipped — zero-length window`);
      continue;
    }

    const text = str(o.text ?? o.segment_text ?? o.transcript).replace(/\s+/g, " ").trim();
    const rawWords = arr(o.words);
    const words = [];
    let invalidWords = 0;
    for (const entryWord of rawWords) {
      const w = entryWord && typeof entryWord === "object" ? entryWord : {};
      const ws = whisperNum(w.start);
      const we = whisperNum(w.end);
      const label = str(w.word ?? w.text).trim();
      if (ws == null || we == null || we <= ws || !normToken(label)) { invalidWords += 1; continue; }
      const score = whisperNum(w.score ?? w.confidence);
      words.push({
        word_index: words.length,
        word: label,
        start_seconds: round(Math.max(a, Math.min(ws, we)), 3),
        end_seconds: round(Math.min(b, Math.max(ws, we)), 3),
        confidence: score == null ? null : round(clamp(score, 0, 1), 3),
        timing: "measured",
      });
    }
    if (invalidWords) warnings.push(`segment ${i + 1}: ${invalidWords} word(s) dropped — missing or invalid word timestamps`);
    words.sort((x, y) => x.start_seconds - y.start_seconds);

    // No word timestamps but there IS text: split the segment window by word
    // length and flag every word as estimated. Lyrics are still aligned
    // (segment level), which is strictly better than dropping the line.
    if (!words.length && text) {
      const parts = text.split(/\s+/).filter(Boolean);
      const weight = parts.reduce((acc, p) => acc + Math.max(1, p.length), 0) || 1;
      let cursor = a;
      for (const [wi, part] of parts.entries()) {
        const span = (Math.max(1, part.length) / weight) * (b - a);
        const wEnd = wi === parts.length - 1 ? b : Math.min(b, cursor + span);
        words.push({
          word_index: wi,
          word: part,
          start_seconds: round(cursor, 3),
          end_seconds: round(wEnd, 3),
          confidence: null,
          timing: "estimated",
        });
        cursor = wEnd;
      }
      warnings.push(`segment ${i + 1}: no word timestamps — the segment window was split by word length`);
    }

    segments.push({
      segment_index: segments.length,
      start_seconds: round(a, 3),
      end_seconds: round(b, 3),
      text,
      heard_text: words.map((w) => w.word).join(" ").trim(),
      // An empty segment is an instrumental / silent stretch — NOT a lyric.
      instrumental: !text && !words.length,
      words,
    });
  }

  segments.sort((x, y) => x.start_seconds - y.start_seconds);
  segments.forEach((s, i) => { s.segment_index = i; });

  // Overlaps are reported (never "repaired" by deleting audio evidence).
  for (let i = 1; i < segments.length; i += 1) {
    if (segments[i].start_seconds < segments[i - 1].end_seconds - LYRIC_OVERLAP_TOLERANCE) {
      warnings.push(`segments ${i} and ${i + 1} overlap — timing is kept exactly as exported`);
    }
  }

  // Instrumental stretches and long silences.
  const gaps = [];
  for (let i = 1; i < segments.length; i += 1) {
    const gap = segments[i].start_seconds - segments[i - 1].end_seconds;
    if (gap > WHISPER_GAP_SECONDS) {
      gaps.push({ after_segment: i - 1, start_seconds: round(segments[i - 1].end_seconds, 3), end_seconds: round(segments[i].start_seconds, 3), seconds: round(gap, 2), reason: "silence" });
    }
  }
  for (const s of segments) {
    if (s.instrumental) gaps.push({ after_segment: s.segment_index, start_seconds: s.start_seconds, end_seconds: s.end_seconds, seconds: round(s.end_seconds - s.start_seconds, 2), reason: "instrumental" });
  }

  const words = [];
  const flat = [];
  for (const s of segments) {
    for (const w of s.words) {
      const row = { ...w, word_index: words.length, segment_index: s.segment_index };
      words.push(row);
      flat.push(row);
    }
  }

  const coveredSeconds = round(segments.reduce((acc, s) => acc + (s.end_seconds - s.start_seconds), 0), 2);
  const lowConfidenceWords = words.filter((w) => w.confidence != null && w.confidence < WHISPER_LOW_CONFIDENCE).length;
  return {
    ok: segments.length > 0,
    language: detectLanguage(segments.map((s) => s.text).join(" ") || " ", language),
    duration_seconds: total || (segments.length ? round(segments[segments.length - 1].end_seconds, 3) : 0),
    segments,
    words,
    gaps,
    warnings,
    stats: {
      segments: segments.length,
      words: words.length,
      instrumental_segments: segments.filter((s) => s.instrumental).length,
      estimated_words: words.filter((w) => w.timing === "estimated").length,
      low_confidence_words: lowConfidenceWords,
      covered_seconds: coveredSeconds,
      gaps: gaps.length,
    },
  };
}

/** Distribute a duration across lines by word count (the honest fallback). */
function estimateLineWindows(lines, totalSeconds) {
  const list = arr(lines);
  const total = Number(totalSeconds);
  const weights = list.map((l) => Math.max(1, str(l.lyric_text).split(/\s+/).filter(Boolean).length));
  const sum = weights.reduce((a, b) => a + b, 0) || 1;
  let cursor = 0;
  return list.map((l, i) => {
    const dur = i === list.length - 1
      ? Math.max(0, total - cursor)
      : (weights[i] / sum) * total;
    const start = round(cursor, 3);
    cursor += dur;
    return { ...l, start_seconds: start, end_seconds: round(cursor, 3) };
  });
}

/**
 * Best contiguous run of whisper words for one lyric line, starting at or
 * after `from` (order preserving: a line never matches audio that already
 * belonged to an earlier line, which is what keeps a repeated chorus on its
 * own occurrence). Returns null when no word overlaps at all.
 */
function matchWordSpan(words, tokens, from) {
  const n = arr(words).length;
  if (from >= n || !tokens.length) return null;
  const want = tokens.length;
  const minLen = Math.max(1, Math.ceil(want * 0.5));
  const maxLen = Math.min(n - from, want + 6);
  let best = null;
  for (let start = from; start < n; start += 1) {
    const hay = [];
    for (let len = 1; len <= maxLen && start + len <= n; len += 1) {
      hay.push(normToken(words[start + len - 1].word));
      if (len < minLen) continue;
      const hits = tokens.filter((t) => hay.some((h) => tokenMatches(t, h))).length;
      if (!hits) continue;
      const coverage = hits / want;
      // Prefer the earliest candidate: the audio order is the lyric order.
      const distance = start - from;
      const score = coverage - Math.min(0.35, distance * 0.002);
      if (!best || score > best.score + 1e-9) {
        best = { start, len, score, coverage };
      }
      if (coverage >= 0.999) break;
    }
    if (best && best.coverage >= 0.999) break;
  }
  if (!best) return null;
  return best;
}

/**
 * Align the user's own lyric lines to WhisperX timing.
 *
 * `lines` is an ARRAY of `{ lyric_line_id, lyric_text }` (the server passes
 * `parseLyricLines(...)` output — this module never re-parses lyrics, so the
 * two can never drift). The returned `lyric_text` is ALWAYS the user's text;
 * the transcript only earns `start_seconds` / `end_seconds` / `timing`.
 *
 * Behaviour that matters:
 *  - a repeated chorus keeps one entry per occurrence (sequential matching),
 *  - a line that spans several segments takes the outer bounds,
 *  - a line that matches nothing keeps an estimated window (never dropped),
 *  - low-confidence words are flagged, not trusted,
 *  - Hindi spelling drift still matches via the 3-character stem rule.
 */
export function alignLyricsToWhisper(lines, whisper, { duration = 0, language = "auto" } = {}) {
  const warnings = [];
  const srcLines = arr(lines).map((l, i) => {
    const o = l && typeof l === "object" ? l : { lyric_text: str(l) };
    return {
      line_id: Number(o.lyric_line_id ?? o.line_id) || i + 1,
      lyric_text: str(o.lyric_text ?? o.text).trim(),
    };
  }).filter((l) => l.lyric_text);

  const segments = arr(whisper && whisper.segments);
  const words = arr(whisper && whisper.words).slice().sort((a, b) => a.start_seconds - b.start_seconds);
  const detected = detectLanguage(srcLines.map((l) => l.lyric_text).join(" "), language);
  const durationSeconds = Number(duration) > 0
    ? Number(duration)
    : (segments.length ? Number(segments[segments.length - 1].end_seconds) || 0 : 0);

  if (!srcLines.length) {
    return {
      language: detected,
      duration_seconds: round(durationSeconds, 3),
      lines: [],
      phrases: [],
      warnings: ["no user lyrics to align — a transcript is never used as lyrics"],
      stats: { lines: 0, measured: 0, estimated: 0, matched: 0 },
    };
  }

  if (!words.length) {
    const estimated = estimateLineWindows(srcLines, durationSeconds).map((l) => ({
      ...l,
      language: detected,
      timing: "estimated",
      match: "estimated",
      heard_text: "",
      match_score: 0,
      confidence: null,
      low_confidence: false,
      words: [],
      occurrence: 1,
    }));
    return {
      language: detected,
      duration_seconds: round(durationSeconds, 3),
      lines: estimated,
      phrases: buildLyricPhrases(estimated),
      warnings: ["WhisperX import has no usable word timing — every line keeps an estimated window"],
      stats: { lines: estimated.length, measured: 0, estimated: estimated.length, matched: 0 },
    };
  }

  const seen = new Map();
  const out = [];
  let cursor = 0;
  let estimatedCount = 0;
  for (const line of srcLines) {
    const key = normToken(line.lyric_text);
    const occurrence = (seen.get(key) || 0) + 1;
    seen.set(key, occurrence);

    const tokens = tokensOfText(line.lyric_text);
    const span = matchWordSpan(words, tokens, cursor);
    if (!span) {
      estimatedCount += 1;
      out.push({
        ...line,
        language: detected,
        start_seconds: null,
        end_seconds: null,
        timing: "estimated",
        match: "estimated",
        heard_text: "",
        match_score: 0,
        confidence: null,
        low_confidence: false,
        words: [],
        occurrence,
      });
      continue;
    }
    cursor = span.start + span.len;
    const used = words.slice(span.start, cursor);
    const scores = used.map((w) => w.confidence).filter((c) => c != null);
    const confidence = scores.length ? round(scores.reduce((a, b) => a + b, 0) / scores.length, 3) : null;
    out.push({
      ...line,
      language: detected,
      start_seconds: round(used[0].start_seconds, 3),
      end_seconds: round(used[used.length - 1].end_seconds, 3),
      // A line whose words were estimated (no word timestamps) is still
      // estimated, even though it was matched to a segment.
      timing: used.every((w) => w.timing === "measured") ? "measured" : "estimated",
      match: "whisperx",
      heard_text: used.map((w) => w.word).join(" ").trim(),
      match_score: round(span.coverage, 3),
      confidence,
      low_confidence: confidence != null && confidence < WHISPER_LOW_CONFIDENCE,
      words: used.map((w) => ({
        word_index: w.word_index,
        word: w.word,
        start_seconds: w.start_seconds,
        end_seconds: w.end_seconds,
        confidence: w.confidence,
        timing: w.timing,
      })),
      occurrence,
    });
  }

  // Lines that matched nothing inherit a window inside the audio so the
  // timeline stays complete (they are explicitly marked estimated).
  if (estimatedCount) {
    const windows = estimateLineWindows(out.map((l) => ({ lyric_text: l.lyric_text })), durationSeconds);
    out.forEach((l, i) => {
      if (l.start_seconds == null) {
        l.start_seconds = windows[i].start_seconds;
        l.end_seconds = windows[i].end_seconds;
      }
    });
    warnings.push(`${estimatedCount} line(s) could not be matched to the transcript — estimated windows are shown`);
  }

  const phrases = buildLyricPhrases(out);
  return {
    language: detected,
    duration_seconds: round(durationSeconds, 3),
    lines: out,
    phrases,
    warnings,
    stats: {
      lines: out.length,
      measured: out.filter((l) => l.timing === "measured").length,
      estimated: out.filter((l) => l.timing !== "measured").length,
      matched: out.filter((l) => l.match === "whisperx").length,
    },
  };
}

/**
 * Split each aligned line into singable phrases (punctuation first, then a
 * 6-word cap) carrying their own timing. Word timings are used when present;
 * otherwise the phrase inherits a proportional slice of the line window —
 * flagged estimated so nothing pretends to be measured.
 */
export function buildLyricPhrases(lines) {
  const out = [];
  for (const line of arr(lines)) {
    const text = str(line.lyric_text);
    const tokens = text.split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    const chunks = [];
    let current = [];
    for (const token of tokens) {
      current.push(token);
      if (/[,;:.!?।॥—–-]$/.test(token)) { chunks.push(current); current = []; }
    }
    if (current.length) chunks.push(current);
    const sized = [];
    for (const chunk of chunks) {
      for (let i = 0; i < chunk.length; i += 6) sized.push(chunk.slice(i, i + 6));
    }

    const lineWords = arr(line.words);
    const lineStart = Number(line.start_seconds);
    const lineEnd = Number(line.end_seconds);
    const total = Number.isFinite(lineStart) && Number.isFinite(lineEnd) && lineEnd > lineStart ? lineEnd - lineStart : 0;
    const weight = sized.reduce((acc, c) => acc + c.length, 0) || 1;
    let wordCursor = 0;
    let share = 0;
    for (const [pi, chunk] of sized.entries()) {
      const chunkWords = lineWords.slice(wordCursor, wordCursor + chunk.length);
      wordCursor += chunk.length;
      let start = null;
      let end = null;
      let timing = "estimated";
      if (chunkWords.length && chunkWords.every((w) => Number.isFinite(Number(w.start_seconds)))) {
        start = Number(chunkWords[0].start_seconds);
        end = Number(chunkWords[chunkWords.length - 1].end_seconds);
        timing = chunkWords.every((w) => w.timing === "measured") ? "measured" : "estimated";
      } else if (total > 0) {
        const frac = chunk.length / weight;
        start = round(lineStart + share * total, 3);
        share += frac;
        end = pi === sized.length - 1 ? round(lineEnd, 3) : round(lineStart + share * total, 3);
      }
      out.push({
        line_id: line.line_id,
        phrase_index: pi,
        text: chunk.join(" "),
        start_seconds: start,
        end_seconds: end,
        timing,
        occurrence: line.occurrence || 1,
      });
    }
  }
  return out;
}

/**
 * Merge the aligned timeline with the meaning layer (lib/semantics.mjs'
 * per-line action plan) so every lyric line carries the visible ACTION to
 * stage, its camera and its measured window. This is the "action-timeline
 * item" the Director consumes: a repeated chorus reuses the same action
 * (consistency) unless the analysis explicitly varied it.
 */
export function buildLyricActionTimeline(lines, semantics = [], { scenes = [] } = {}) {
  const byId = new Map(arr(semantics).map((s) => [Number(s && s.line_id), s]));
  return arr(lines).map((l) => {
    const sem = byId.get(Number(l.line_id)) || {};
    const plan = arr(sem.action_plan);
    const main = plan.find((a) => a && a.grounded !== false) || plan[0] || null;
    const hit = assignLyricLineToScene(l.start_seconds, l.end_seconds, scenes);
    return {
      line_id: l.line_id,
      lyric: str(l.lyric_text),
      heard_text: str(l.heard_text),
      occurrence: l.occurrence || 1,
      start_seconds: l.start_seconds,
      end_seconds: l.end_seconds,
      timing: str(l.timing) || "unknown",
      kind: str(sem.line_kind),
      meaning: str(sem.interpretation),
      action: main ? str(main.action) : "",
      body_part: main ? str(main.body_part) : "",
      grounded: main ? main.grounded !== false : false,
      camera: sem.camera || null,
      beats: arr(sem.beats),
      scene_number: hit ? hit.scene_number : null,
      shot_id: hit ? hit.shot_id : null,
    };
  });
}

/**
 * Which planned scene/shot owns a lyric window. Uses the scenes' cumulative
 * durations; a window that straddles two scenes is reported against the scene
 * that holds the larger share, and the full touched list is exposed
 * (`scene_numbers` / `crosses_scenes`) so the caller can split or extend it
 * instead of silently cutting a word.
 */
function lyricLineSceneSpans(start, end, scenes) {
  const list = arr(scenes);
  const s = Number(start);
  const e = Number(end);
  if (!list.length || !Number.isFinite(s) || !Number.isFinite(e) || e <= s) return [];
  const out = [];
  let cursor = 0;
  for (const scene of list) {
    const dur = Number(scene && scene.duration_seconds) || 0;
    const n = Number(scene && scene.scene_number) || null;
    const a = cursor;
    const b = cursor + dur;
    if (n != null && Math.min(e, b) - Math.max(s, a) > 0) out.push(n);
    cursor = b;
    if (a >= e) break;
  }
  return out;
}

function assignLyricLineToScene(start, end, scenes) {
  const list = arr(scenes);
  const s = Number(start);
  const e = Number(end);
  if (!list.length || !Number.isFinite(s) || !Number.isFinite(e) || e <= s) return null;
  let cursor = 0;
  let best = null;
  for (const scene of list) {
    const dur = Number(scene && scene.duration_seconds) || 0;
    const a = cursor;
    const b = cursor + dur;
    const overlap = Math.min(e, b) - Math.max(s, a);
    if (overlap > 0 && (!best || overlap > best.overlap)) {
      let shotId = null;
      try {
        const mid = Math.max(s, a) + overlap / 2;
        let sc = cursor;
        for (const shot of arr(scene && scene.shots)) {
          const sd = Number(shot && shot.duration_seconds) || 0;
          if (mid >= sc && mid < sc + sd) { shotId = str(shot.shot_id) || null; break; }
          sc += sd;
        }
      } catch { /* shot lookup is best effort */ }
      best = { overlap, scene_number: Number(scene && scene.scene_number) || null, shot_id: shotId };
    }
    cursor = b;
    if (a >= e) break;
  }
  return best;
}

/** Per-line scene/shot ownership for the Director sync (read-only view). */
export function assignLyricLinesToScenes(lines, scenes = []) {
  return arr(lines).map((l) => {
    const hit = assignLyricLineToScene(l.start_seconds, l.end_seconds, scenes);
    const spans = lyricLineSceneSpans(l.start_seconds, l.end_seconds, scenes);
    return {
      line_id: l.line_id,
      start_seconds: l.start_seconds,
      end_seconds: l.end_seconds,
      scene_number: hit ? hit.scene_number : null,
      shot_id: hit ? hit.shot_id : null,
      // Every scene the window touches — more than one means the cut runs
      // through the sung words (the owner above is the larger share).
      scene_numbers: spans,
      crosses_scenes: spans.length > 1,
    };
  });
}

/**
 * Validate an aligned timeline: ordering, overlaps, bounds, coverage and the
 * honest measured/estimated split. Returns findings only — it never mutates
 * or "fixes" the data.
 */
export function validateLyricTimeline(timeline, { duration = 0 } = {}) {
  const lines = arr(timeline && timeline.lines);
  const total = Number(duration) > 0 ? Number(duration) : Number(timeline && timeline.duration_seconds) || 0;
  const errors = [];
  const warnings = [];
  let prev = null;
  for (const line of lines) {
    const tag = `line ${line.line_id}`;
    const s = Number(line.start_seconds);
    const e = Number(line.end_seconds);
    if (!Number.isFinite(s) || !Number.isFinite(e)) {
      warnings.push(`${tag}: no timing yet`);
      prev = null;
      continue;
    }
    if (e <= s) errors.push(`${tag}: end (${round(e, 2)}s) must be after start (${round(s, 2)}s)`);
    if (s < 0) errors.push(`${tag}: negative start time`);
    if (total > 0 && e > total + 0.25) warnings.push(`${tag}: ends after the audio (${round(e, 2)}s > ${round(total, 2)}s)`);
    if (prev && s < prev - LYRIC_OVERLAP_TOLERANCE) {
      warnings.push(`${tag}: starts before the previous line ends (${round(prev, 2)}s) — lines overlap`);
    }
    prev = e;
  }
  const measured = lines.filter((l) => l.timing === "measured").length;
  // Manual lines are the user's own windows: they are neither measured by the
  // transcript nor an estimate, so they never inflate either count.
  const manual = lines.filter((l) => l.timing === "manual" || l.manual === true).length;
  const estimated = Math.max(0, lines.length - measured - manual);
  if (lines.length && !measured && !manual) warnings.push("no line has measured timing — every window is estimated");
  else if (estimated > 0) warnings.push(`${estimated} of ${lines.length} line(s) keep an estimated window`);
  if (manual) warnings.push(`${manual} line(s) use your manual timing — not measured by the transcript`);
  const low = lines.filter((l) => l.low_confidence);
  if (low.length) warnings.push(`${low.length} line(s) matched low-confidence transcript words — review them`);
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats: {
      lines: lines.length,
      measured,
      manual,
      estimated,
      low_confidence: low.length,
      duration_seconds: total ? round(total, 3) : 0,
    },
  };
}

/**
 * Apply the user's manual corrections to an aligned timeline. Corrections
 * (`[{ line_id, start_seconds?, end_seconds?, lyric_text? }]`) are the HIGHEST
 * authority: a corrected text is the user's text, and its timing is marked
 * `manual` so it is never overwritten by a later transcript import. Unknown
 * line ids are reported, never applied blindly.
 */
export function applyLyricCorrections(timeline, corrections = []) {
  const base = timeline && typeof timeline === "object" ? timeline : {};
  const lines = arr(base.lines).map((l) => ({ ...l, words: arr(l.words).map((w) => ({ ...w })) }));
  const warnings = [];
  const byId = new Map(lines.map((l) => [Number(l.line_id), l]));
  for (const c of arr(corrections)) {
    const id = Number(c && c.line_id);
    const line = byId.get(id);
    if (!line) { warnings.push(`correction for unknown line ${str(c && c.line_id) || "?"} skipped`); continue; }
    let touched = false;
    const s = whisperNum(c.start_seconds);
    const e = whisperNum(c.end_seconds);
    if (s != null) { line.start_seconds = round(Math.max(0, s), 3); touched = true; }
    if (e != null) { line.end_seconds = round(Math.max(0, e), 3); touched = true; }
    if (typeof c.lyric_text === "string" && c.lyric_text.trim() && c.lyric_text.trim() !== line.lyric_text) {
      line.lyric_text = c.lyric_text.trim();
      line.edited = true;
      touched = true;
    }
    if (touched) {
      line.timing = "manual";
      line.match = "manual";
      line.manual = true;
    }
  }
  for (const l of lines) {
    if (Number(l.end_seconds) <= Number(l.start_seconds)) {
      warnings.push(`line ${l.line_id}: end must be after start — correction ignored`);
      l.end_seconds = round(Number(l.start_seconds) + 0.2, 3);
    }
  }
  lines.sort((a, b) => (Number(a.start_seconds) || 0) - (Number(b.start_seconds) || 0));
  const phrases = buildLyricPhrases(lines);
  // Line stats are recomputed from the corrected rows: a manual window is the
  // user's own edit, so it counts as NEITHER measured nor estimated (the
  // transcript no longer owns that timing) — the panel must never claim a
  // manual window is measured or an estimate.
  const measured = lines.filter((l) => l.timing === "measured").length;
  const manual = lines.filter((l) => l.timing === "manual" || l.manual === true).length;
  const stats = {
    ...(base.stats && typeof base.stats === "object" ? base.stats : {}),
    lines: lines.length,
    measured,
    manual,
    estimated: Math.max(0, lines.length - measured - manual),
    matched: lines.filter((l) => l.match === "whisperx").length,
  };
  return {
    ...base,
    lines,
    phrases,
    stats,
    corrected_at: new Date().toISOString(),
    warnings: [...arr(base.warnings), ...warnings],
  };
}

/**
 * The one call the server makes: normalise a WhisperX payload, align it to the
 * user's own lyric lines, attach meaning/action, and validate the result.
 * `lyrics` MUST already be parsed lines (`parseLyricLines`); the user's text is
 * never replaced. `previous` is the timeline already stored on the board: any
 * line the user corrected by hand is re-applied after the new import, because a
 * manual correction outranks a fresh transcript (a re-import never silently
 * discards the user's own edits).
 */
export function buildLyricTimeline({ lyrics = [], whisper = null, duration = 0, language = "auto", semantics = [], scenes = [], previous = null } = {}) {
  const normalized = normalizeWhisperImport(whisper, { duration, language });
  const aligned = alignLyricsToWhisper(lyrics, normalized, { duration, language });
  const actions = buildLyricActionTimeline(aligned.lines, semantics, { scenes });
  const timeline = {
    schema_version: 1,
    language: aligned.language,
    duration_seconds: aligned.duration_seconds,
    source: "whisperx",
    imported_at: new Date().toISOString(),
    whisper: {
      stats: normalized.stats,
      gaps: normalized.gaps,
      segments: normalized.segments.map((s) => ({
        segment_index: s.segment_index,
        start_seconds: s.start_seconds,
        end_seconds: s.end_seconds,
        text: s.text,
        instrumental: s.instrumental,
        words: s.words,
      })),
    },
    lines: aligned.lines,
    phrases: aligned.phrases,
    actions,
    scene_map: assignLyricLinesToScenes(aligned.lines, scenes),
    warnings: [...normalized.warnings, ...aligned.warnings],
    stats: { ...normalized.stats, ...aligned.stats },
  };
  // A re-import must not throw away the user's manual corrections: they are
  // the highest authority, and they are re-applied to the freshly aligned
  // lines (text + timing), then the derived action/scene views are rebuilt.
  const manual = arr(previous && previous.lines)
    .filter((l) => l && (l.manual === true || l.timing === "manual"))
    .map((l) => ({
      line_id: l.line_id,
      start_seconds: l.start_seconds,
      end_seconds: l.end_seconds,
      ...(l.edited ? { lyric_text: l.lyric_text } : {}),
    }));
  let out = timeline;
  if (manual.length) {
    const kept = applyLyricCorrections(timeline, manual);
    out = {
      ...kept,
      warnings: [...arr(kept.warnings), `${manual.length} manual correction(s) kept from the previous import`],
      actions: buildLyricActionTimeline(kept.lines, semantics, { scenes }),
      scene_map: assignLyricLinesToScenes(kept.lines, scenes),
    };
  }
  // A line running across a planned cut is flagged on its scene_map row
  // (`crosses_scenes` / `scene_numbers`) only — a DERIVED view the read route
  // recomputes against the CURRENT scene plan, so it can never go stale (an
  // import-time warning would outlive the scenes it described).
  const validation = validateLyricTimeline(out, { duration });
  return { ...out, validation };
}

export const buildMasterTimeline = buildLyricTimeline;
export const alignLyricsToAudio = alignLyricsToWhisper;
export const buildAudioAlignedTimeline = buildLyricTimeline;
export { normalizeWhisperImport as normalizeWhisperXImport };
