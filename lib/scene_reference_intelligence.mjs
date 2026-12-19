// Scene-level Reference Intelligence (pure: no fs / network / db).
//
// The AI Director plans scenes with a cast / location / object list, and the
// planner is told to attach only the approved assets that are VISIBLE in a
// frame — but models over-attach: a close-up of Shiva's third eye came out
// with Trishul, Vasuki and the Crescent Moon bound as pixel references, which
// diluted the face and pulled props into a shot that never shows them.
//
// This module is the per-scene relevance layer that sits between the planner's
// binding and ComfyUI:
//
//   Scene Analysis → Asset Matching → Reference Relevance Audit
//                  → Approved References → ComfyUI Workflow Builder
//
// Rules (from the Director contract):
//   • The IMAGE prompt (plus the structured direction fields) is the only
//     authority for what a frame shows. The video/motion prompt is never read,
//     so motion text can never introduce a reference on its own.
//   • A reference is REQUIRED only when the scene content actually depicts
//     (or explicitly needs) that element. Anything the scene does not depict
//     is REJECTED; weakly related assets are OPTIONAL and are NOT sent to
//     ComfyUI unless the user approves them.
//   • Character identity is preserved: when a character is depicted, at least
//     one character reference stays REQUIRED even if scoring is unsure.
//   • Selection never edits the scene's action, camera or prompt text.
//   • Every scene is audited independently — no state leaks between scenes.
//   • The user's manual decisions (`scene.reference_overrides`) always win
//     over the automatic status and are stored for reproducibility.

import { assetVersionId } from "./asset_service.mjs";

export const REFERENCE_CATEGORIES = Object.freeze({
  CHARACTER_IDENTITY: "character_identity",
  FACIAL_FEATURES: "facial_features",
  COSTUME_ORNAMENTS: "costume_ornaments",
  WEAPONS_PROPS: "weapons_props",
  ANIMALS_CREATURES: "animals_creatures",
  LOCATIONS_ENVIRONMENTS: "locations_environments",
  VISUAL_STYLE: "visual_style",
});

export const CATEGORY_LABELS = Object.freeze({
  character_identity: "Character Identity",
  facial_features: "Facial Features",
  costume_ornaments: "Costume & Ornaments",
  weapons_props: "Weapons & Props",
  animals_creatures: "Animals & Creatures",
  locations_environments: "Locations & Environments",
  visual_style: "Visual Style Reference",
});

export const REFERENCE_STATUS = Object.freeze({
  REQUIRED: "REQUIRED",
  OPTIONAL: "OPTIONAL",
  REJECTED: "REJECTED",
});

// Status thresholds for the 0–100 relevance score.
export const RELEVANCE = Object.freeze({ REQUIRED: 40, OPTIONAL: 15 });

// ---------------------------------------------------------------------------
// Keyword lexicons (matched on WORD BOUNDARIES — "ash" must not hit "flash").
// ---------------------------------------------------------------------------

const CHARACTER_WORDS = [
  "shiva", "mahadev", "bholenath", "nataraj", "nataraja", "parvati", "ganesh", "ganesha",
  "kartikeya", "ganpati", "devi", "vishnu", "brahma", "krishna", "rama", "hanuman", "durga",
  "kali", "lakshmi", "saraswati", "yogi", "deity", "god", "goddess", "sage", "rishi",
  "devotee", "child", "boy", "girl", "man", "woman", "king", "queen", "demon", "asura",
  // Devanagari
  "शिव", "महादेव", "भोलेनाथ", "नटराज", "पार्वती", "गणेश", "कार्तिकेय", "भगवान", "भगवती",
  "देवी", "देवता", "योगी", "ऋषि", "बालक", "बालिका", "राजा", "रानी", "असुर", "दानव",
];

const FACE_WORDS = [
  "face", "faces", "facial", "eye", "eyes", "third eye", "third-eye", "gaze", "portrait",
  "expression", "forehead", "brow", "smile", "close-up", "close up", "extreme close-up",
  // Devanagari
  "आंख", "आंखें", "आँख", "आँखें", "नेत्र", "तीसरी आंख", "तीसरा नेत्र", "चेहरा", "मुख",
  "माथा", "ललाट", "भाव", "मुस्कान",
];

// No name is spoken, but the frame stages a person (pronouns / posture).
const CHARACTER_IMPLIED_WORDS = [
  "meditation", "meditates", "sits", "seated", "walks", "dances", "smiles",
  "crying", "his", "her", "he", "she", "him",
  // Devanagari
  "ध्यान", "बैठे", "खड़े", "नाच", "मुस्कुरा", "उनके", "उनकी", "उन्होंने", "वे",
];

// Discrete, countable things: when the frame names ONE asset of such a
// category, the other assets of that category are simply not in the frame.
const DISCRETE_CATEGORIES = ["weapons_props", "animals_creatures"];
// Categories that can anchor WHO is in the frame.
const IDENTITY_CATEGORIES = ["character_identity", "facial_features", "animals_creatures"];
// Below this many words the frame text is too sparse to judge relevance.
const MIN_WORDS_TO_JUDGE = 4;

const COSTUME_WORDS = [
  "tiger skin", "vyaghracharm", "vyaghra", "bhasma", "vibhuti", "sacred ash", "ash",
  "rudraksha", "mala", "garland", "necklace", "jewellery", "jewelry", "ornament", "ornaments",
  "tilak", "tripundra", "Tripundra", "crown", "mukut", "robe", "garment", "cloth", "dhoti",
  "attire", "dress", "armlet", "bracelet", "earring", "sacred thread",
  // Devanagari
  "भस्म", "व्याघ्रचर्म", "रुद्राक्ष", "माला", "आभूषण", "तिलक", "त्रिपुंड्र", "मुकुट", "वस्त्र",
];

const WEAPON_WORDS = [
  "trishul", "trident", "damru", "damaru", "drum", "weapon", "weapons", "astra", "sword",
  "bow", "arrow", "arrows", "chakra", "gada", "mace", "axe", "parashu", "staff", "spear",
  "shield", "bell", "lantern", "pitcher", "pot", "vessel", "lota", "kalash", "bel patra",
  "belpatra", "bael leaf", "offering", "offerings", "book", "scroll",
  // Devanagari
  "त्रिशूल", "डमरू", "अस्त्र", "शस्त्र", "तलवार", "धनुष", "बाण", "चक्र", "गदा", "घंटी", "लोटा",
  "कलश", "बेलपत्र",
];

const CREATURE_WORDS = [
  "nandi", "bull", "vasuki", "serpent", "snake", "nag", "naga", "cobra", "creature",
  "animal", "animals", "lion", "tiger", "elephant", "deer", "monkey", "peacock", "bird",
  "garuda", "mouse", "horse", "dog", "rabbit", "fish", "turtle", "swan", "dragon",
  // Devanagari
  "नंदी", "वृषभ", "वासुकि", "सर्प", "नाग", "साँप", "सांप", "मोर", "हाथी", "शेर", "बाघ",
  "हिरण", "बंदर", "चिड़िया", "गाय", "घोड़ा", "कुत्ता", "बिल्ली",
];

const LOCATION_WORDS = [
  "kailash", "mountain", "mountains", "peak", "peaks", "summit", "temple", "forest",
  "river", "ocean", "sea", "palace", "cave", "village", "valley", "cliff", "glacier",
  "snow", "swarga", "heaven", "prithvi", "earth", "cosmic", "universe", "galaxy", "sky",
  "clouds", "stars", "setting", "background", "backdrop", "banks", "shore", "garden",
  "himalaya", "himalayas", "sumeru", "mandir", "shrine", "ashram",
  // Devanagari
  "कैलाश", "पर्वत", "शिखर", "चोटी", "मंदिर", "वन", "जंगल", "नदी", "समुद्र", "महल", "गुफा",
  "गाँव", "गांव", "हिमालय", "स्वर्ग", "पृथ्वी", "आकाश", "ब्रह्मांड", "तारे", "बादल", "बर्फ",
];

const STYLE_WORDS = [
  "lighting", "diffuse", "glow", "aura", "divine light", "celestial light", "golden hour",
  "moonlight", "sunlight", "sunset", "sunrise", "dawn", "dusk", "mist", "fog", "atmosphere",
  "ambient", "color", "colour", "palette", "texture", "cinematic", "painterly",
  // Devanagari
  "प्रकाश", "आभा", "रोशनी", "कोहरा", "सुबह", "शाम",
];

const CLOSEUP_WORDS = ["close-up", "close up", "extreme close-up", "macro", "portrait", "eyes are shown", "eye level, static", "क्लोज-अप", "क्लोज अप", "निकट दृश्य"];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const list = (x) => (Array.isArray(x) ? x : x ? [x] : []);
const str = (v) => String(v ?? "").trim();
const lower = (v) => str(v).toLowerCase();

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Word-boundary keyword match: "ash" no longer matches "flash". */
export function hasWord(text, keyword) {
  const k = lower(keyword);
  if (!k) return false;
  // Allow an optional trailing "s"/"es" so "eye" also hits "eyes", "peak" → "peaks".
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(k)}(?:e?s)?(?=$|[^\\p{L}\\p{N}])`, "u").test(lower(text));
}

const hasAny = (text, words) => words.some((w) => hasWord(text, w));

/** Name → match words: "Lord Shiva" → ["shiva"] (title words carry no identity),
 * "Mount Kailash" → ["kailash"], "Nandi Vahana" → ["nandi", "vahana"]. */
const TITLE_WORDS = new Set(["lord", "god", "goddess", "shri", "sri", "maa", "mata", "mother", "bhagwan", "devi", "dev", "the", "a", "an", "of", "sacred", "holy", "divine", "mount", "mt",
  // Devanagari
  "भगवान", "भगवती", "मां", "माता", "श्री", "देवी", "पवित्र"]);

// Bilingual name bridge. Asset names are often English ("Trishul") while the
// frame text is Hindi ("त्रिशूल"), or the reverse. Each pair makes the two
// spellings count as the SAME name for "the frame names this asset".
const NAME_ALIAS_PAIRS = [
  ["शिव", "shiva"], ["महादेव", "mahadev"], ["भोलेनाथ", "bholenath"], ["नटराज", "nataraj"],
  ["पार्वती", "parvati"], ["गणेश", "ganesha"], ["कार्तिकेय", "kartikeya"], ["विष्णु", "vishnu"],
  ["ब्रह्मा", "brahma"], ["कृष्ण", "krishna"], ["राम", "rama"], ["हनुमान", "hanuman"],
  ["दुर्गा", "durga"], ["काली", "kali"], ["लक्ष्मी", "lakshmi"], ["सरस्वती", "saraswati"],
  ["कैलाश", "kailash"], ["त्रिशूल", "trishul"], ["डमरू", "damru"], ["नंदी", "nandi"],
  ["वासुकि", "vasuki"], ["सर्प", "serpent"], ["नाग", "nag"], ["गंगा", "ganga"],
  ["चंद्रमा", "moon"], ["अर्धचंद्र", "crescent"], ["भस्म", "ash"], ["मंदिर", "temple"],
  ["वन", "forest"], ["नदी", "river"], ["समुद्र", "ocean"], ["महल", "palace"], ["गुफा", "cave"],
  ["रुद्राक्ष", "rudraksha"], ["माला", "garland"], ["मुकुट", "crown"], ["तलवार", "sword"],
  ["धनुष", "bow"], ["बाण", "arrow"], ["चक्र", "chakra"], ["गदा", "gada"], ["हाथी", "elephant"],
  ["शेर", "lion"], ["बाघ", "tiger"], ["मोर", "peacock"], ["घोड़ा", "horse"], ["हिरण", "deer"],
];
const NAME_ALIASES = new Map();
for (const [a, b] of NAME_ALIAS_PAIRS) {
  if (!NAME_ALIASES.has(a)) NAME_ALIASES.set(a, new Set());
  if (!NAME_ALIASES.has(b)) NAME_ALIASES.set(b, new Set());
  NAME_ALIASES.get(a).add(b);
  NAME_ALIASES.get(b).add(a);
}
function nameWords(name) {
  const words = lower(name).split(/[^\p{L}\p{N}]+/u).filter((w) => w && !TITLE_WORDS.has(w));
  return words.length ? words : lower(name).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** Is this name word (or its spelling in the other script) in the text? */
function nameWordInText(text, word) {
  if (hasWord(text, word)) return true;
  for (const alias of NAME_ALIASES.get(word) || []) if (hasWord(text, alias)) return true;
  return false;
}

/** Does the scene text name this asset (any distinctive word of its name)? */
function sceneNamesAsset(sceneText, asset) {
  const words = nameWords(asset.name);
  if (words.some((w) => w.length >= 3 && nameWordInText(sceneText, w))) return true;
  // The asset's blueprint id ("nandi_vahana") is a last-resort alias.
  const bpWords = nameWords(String(asset.blueprint_id || "").replace(/_/g, " "));
  return bpWords.some((w) => w.length >= 4 && nameWordInText(sceneText, w));
}

// ---------------------------------------------------------------------------
// Asset → category
// ---------------------------------------------------------------------------

/** Classify an approved master asset into a reference category. The category
 * comes from what the ASSET is (its type + its own name/prompt), never from
 * the scene being analysed. */
export function classifyAsset(asset) {
  const type = str(asset?.type);
  const own = `${str(asset?.name)} ${str(asset?.prompt || asset?.description)}`;
  if (type === "character") {
    // A dedicated face/eye reference sheet (rare) is its own category.
    if (hasAny(str(asset?.name), ["face", "third eye", "eyes", "close-up", "portrait", "head"])) return "facial_features";
    return "character_identity";
  }
  if (type === "creature") return "animals_creatures";
  if (type === "location") return "locations_environments";
  if (type === "object") {
    if (hasAny(own, COSTUME_WORDS)) return "costume_ornaments";
    return "weapons_props";
  }
  return "visual_style";
}

const CONTRIBUTION = Object.freeze({
  character_identity: "Preserves the character's identity, face and build in this frame",
  facial_features: "Anchors the facial features, expression and eye detail for a close shot",
  costume_ornaments: "Keeps costume, sacred ash and ornament details consistent",
  weapons_props: "Renders the weapon or prop accurately where the frame shows it",
  animals_creatures: "Depicts the creature or animal accurately in the frame",
  locations_environments: "Establishes the setting and environmental context",
  visual_style: "Keeps lighting, colour and atmosphere consistent",
});

// ---------------------------------------------------------------------------
// Scene analysis — what does this frame actually show?
// ---------------------------------------------------------------------------

/**
 * Read ONLY image-side fields. The motion / video prompt is deliberately not
 * read: motion text must never introduce a reference asset on its own.
 */
export function analyzeSceneContent(scene) {
  const s = scene && typeof scene === "object" ? scene : {};
  const camera = s.camera && typeof s.camera === "object"
    ? [s.camera.shot_type, s.camera.angle, s.camera.movement].map(str).filter(Boolean).join(", ")
    : str(s.camera);
  const parts = {
    imagePrompt: str(s.image_prompt ?? s.image ?? s.image_reference),
    action: str(s.action),
    emotion: str(s.emotion),
    expression: str(s.expression),
    bodyLanguage: str(s.body_language),
    setting: str(s.setting ?? s.environment),
    lighting: str(s.lighting),
    camera,
  };
  const allText = Object.values(parts).filter(Boolean).join(". ");

  const isCloseUp = hasAny(allText, CLOSEUP_WORDS);
  const flags = {
    depictsCharacter: hasAny(allText, CHARACTER_WORDS) || hasAny(allText, CHARACTER_IMPLIED_WORDS),
    depictsFace: hasAny(allText, FACE_WORDS) || isCloseUp,
    depictsCostume: hasAny(allText, COSTUME_WORDS),
    depictsWeapon: hasAny(allText, WEAPON_WORDS),
    depictsAnimal: hasAny(allText, CREATURE_WORDS),
    depictsLocation: hasAny(allText, LOCATION_WORDS),
    depictsStyle: hasAny(allText, STYLE_WORDS),
  };
  return {
    ...parts,
    allText,
    wordCount: allText.split(/\s+/).filter(Boolean).length,
    isCloseUp,
    ...flags,
    depictsAnything: Object.values(flags).some(Boolean),
  };
}

// ---------------------------------------------------------------------------
// Relevance scoring
// ---------------------------------------------------------------------------

/** 0–100: how directly the scene content depicts an asset of `category`. */
export function scoreReferenceRelevance({ category, content, sceneText, asset }) {
  const text = `${sceneText} ${content.allText}`;
  let score = 0;

  // 1. The scene NAMES this asset — the strongest, most direct signal.
  const named = sceneNamesAsset(text, asset);
  if (named) score += 50;

  // 2. The scene depicts the asset's CATEGORY.
  const categoryDepicted = {
    character_identity: content.depictsCharacter || content.depictsFace,
    facial_features: content.depictsFace,
    costume_ornaments: content.depictsCostume,
    weapons_props: content.depictsWeapon,
    animals_creatures: content.depictsAnimal,
    locations_environments: content.depictsLocation,
    visual_style: content.depictsStyle,
  }[category];
  if (categoryDepicted) score += 30;

  // 3. A character frame implies its own body/costume — but never its props.
  if (category === "costume_ornaments" && (content.depictsCharacter || content.depictsFace)) score += 10;

  // 4. Close-up: the frame is a face. Props, creatures and locations are not
  //    in it — the Director's rule for the "third eye" shot: no Trishul, no
  //    Vasuki, no Crescent Moon. A prop the shot is explicitly ABOUT ("close-up
  //    of his hand gripping the Trishul") keeps a reduced penalty, because
  //    naming it is the user's explicit statement that it is visible.
  if (content.isCloseUp) {
    if (category === "weapons_props") score -= named ? 22 : 45;
    if (category === "animals_creatures") score -= named ? 22 : 45;
    if (category === "costume_ornaments") score -= named ? 10 : 20;
    // A setting is never the subject of a face close-up: even a named one is
    // only a soft backdrop, so it stays available but is not required.
    if (category === "locations_environments") score -= 45;
  }
  return Math.max(0, Math.min(100, score));
}

// ---------------------------------------------------------------------------
// Reference selection + audit
// ---------------------------------------------------------------------------

function statusFor(score, category, content, asset) {
  if (score >= RELEVANCE.REQUIRED) {
    // Named in the frame OR (category depicted and not weakened by a close-up).
    return { status: "REQUIRED", reason: `${asset.name} is named or clearly depicted in this frame` };
  }
  if (score >= RELEVANCE.OPTIONAL) {
    const why = content.isCloseUp && ["weapons_props", "animals_creatures", "costume_ornaments", "locations_environments"].includes(category)
      ? `This is a close-up shot — ${asset.name} is not shown in frame, so it is not required`
      : `${asset.name} relates to the scene's world but the frame does not clearly show it`;
    return { status: "OPTIONAL", reason: why };
  }
  return { status: "REJECTED", reason: `Nothing in this frame shows ${asset.name}` };
}

/**
 * Select the relevant references for ONE scene.
 *
 * `scene`      — a Director board scene or a migrated project beat. Explicit
 *                `asset_refs` are the candidate list; the bible slots
 *                (`characters` / `location` / `objects`) are only consulted
 *                for a category whose asset_refs are empty.
 * `assets`     — the board's approved, versioned master assets.
 * `overrides`  — optional `{ approved: [assetId], removed: [assetId] }`
 *                (defaults to `scene.reference_overrides`). User decisions win.
 */
export function selectSceneReferences(scene, assets, overrides = null) {
  const s = scene && typeof scene === "object" ? scene : {};
  const content = analyzeSceneContent(s);
  const sceneText = [str(s.title), str(s.narration)].filter(Boolean).join(" ");

  const sceneKey = str(s.scene_id ?? s.shot_id ?? (s.scene_number != null ? `scene_${s.scene_number}` : ""));

  // An identity-free frame (the opening-symbolism guard) depicts no asset at
  // all: nothing is bound and nothing is even offered for review.
  if (s.identity_free === true) {
    return {
      scene_id: sceneKey, scene_number: s.scene_number ?? null, scene_title: str(s.title),
      image_prompt: content.imagePrompt, identity_free: true, analysis_confidence: "high",
      content: { isCloseUp: content.isCloseUp, depictsCharacter: false, depictsFace: false, depictsCostume: false, depictsWeapon: false, depictsAnimal: false, depictsLocation: false },
      references: [], required: [], optional: [], rejected: [], overrides: { approved: [], removed: [] },
      validation: { valid: true, issues: [] },
    };
  }

  const approved = (Array.isArray(assets) ? assets : [])
    .filter((a) => a && a.status === "approved" && str(a.reference));

  const byKey = new Map();
  for (const a of approved) {
    byKey.set(String(a.id), a);
    if (str(a.blueprint_id)) byKey.set(String(a.blueprint_id), a);
    byKey.set(String(a.reference_id || assetVersionId(a)), a);
    for (const v of Array.isArray(a.image_versions) ? a.image_versions : []) {
      if (str(v?.reference_id)) byKey.set(String(v.reference_id), a);
    }
  }

  const refs = s.asset_refs && typeof s.asset_refs === "object" ? s.asset_refs : {};
  const baseCandidates = [
    ...(list(refs.characters).length ? list(refs.characters) : list(s.characters)),
    ...(list(refs.locations).length ? list(refs.locations) : (str(s.location) ? [s.location] : [])),
    ...(list(refs.objects).length ? list(refs.objects) : list(s.objects)),
  ];

  const user = normalizeReferenceOverrides(overrides ?? s.reference_overrides);
  const seen = new Set();
  const rows = [];

  // Manual selection: a user-approved master joins the scene even when the
  // planner never bound it (the "Replace"/"Add" controls).
  const candidateIds = [
    ...baseCandidates,
    ...[...user.approved].filter((id) => !baseCandidates.some((raw) => {
      const key = str(typeof raw === "object" ? raw?.asset_id || raw?.id : raw);
      const asset = byKey.get(key);
      return asset && String(asset.id) === id;
    })),
  ];

  for (const raw of candidateIds) {
    const asset = byKey.get(str(typeof raw === "object" ? raw?.asset_id || raw?.id : raw));
    if (!asset || seen.has(String(asset.id))) continue;
    seen.add(String(asset.id));

    const category = classifyAsset(asset);
    const text = `${sceneText} ${content.allText}`;
    const named = sceneNamesAsset(text, asset);
    const score = scoreReferenceRelevance({ category, content, sceneText, asset });
    let { status, reason } = statusFor(score, category, content, asset);

    rows.push({
      asset_id: String(asset.id),
      reference_id: String(asset.reference_id || assetVersionId(asset)),
      asset_name: str(asset.name),
      category,
      category_label: CATEGORY_LABELS[category],
      type: str(asset.type),
      scene_id: sceneKey,
      version: Math.max(1, Number(asset.version) || 1),
      reference: String(asset.reference).replace(/\\/g, "/"),
      relevance_score: score,
      named_in_frame: named,
      status,
      reason,
      expected_contribution: CONTRIBUTION[category],
      user_decision: null,
    });
  }

  // Reject only on EVIDENCE, never on a failure to understand. When nothing
  // in the frame text could be recognised (a language the lexicon does not
  // cover, or a frame description too sparse to judge) there is no proof that
  // any planned binding is irrelevant — so the plan is kept as it stands and
  // the scene is flagged for manual review instead of silently losing its
  // character anchors.
  const understood = content.wordCount >= MIN_WORDS_TO_JUDGE
    && (content.depictsAnything || rows.some((r) => r.named_in_frame));
  if (!understood) {
    for (const row of rows) {
      if (row.status === "REQUIRED") continue;
      row.status = "REQUIRED";
      row.reason = "The frame text could not be analysed for relevance — the planned reference is kept";
    }
  }

  // Discrete categories: the frame names ONE prop/creature → the other props
  // / creatures of the same category are not in it.
  for (const category of DISCRETE_CATEGORIES) {
    const group = rows.filter((r) => r.category === category);
    const namedRows = group.filter((r) => r.named_in_frame);
    if (!namedRows.length) continue;
    const shown = namedRows.map((r) => r.asset_name).join(", ");
    for (const row of group) {
      if (row.named_in_frame || row.status === "REJECTED") continue;
      row.status = "REJECTED";
      row.reason = `This frame shows ${shown} — not ${row.asset_name}`;
    }
  }

  // The user's decision always wins over the automatic status.
  for (const row of rows) {
    const decided = user.approved.has(row.asset_id) ? "approved" : user.removed.has(row.asset_id) ? "removed" : null;
    if (!decided) continue;
    row.user_decision = decided;
    if (decided === "approved" && row.status !== "REQUIRED") {
      row.status = "REQUIRED";
      row.reason = "Approved manually — sent to image generation";
    } else if (decided === "removed") {
      row.status = "REJECTED";
      row.reason = "Removed manually — not sent to image generation";
    }
  }

  // Character identity is never lost: when the frame shows a character and no
  // identity anchor is required, the best-scoring character reference the user
  // has not removed becomes the anchor (one anchor — never the whole cast).
  if ((content.depictsCharacter || content.depictsFace)
    && !rows.some((r) => r.status === "REQUIRED" && IDENTITY_CATEGORIES.includes(r.category))) {
    const anchor = rows
      .filter((r) => r.category === "character_identity" && r.user_decision !== "removed")
      .sort((a, b) => b.relevance_score - a.relevance_score)[0];
    if (anchor) {
      anchor.status = "REQUIRED";
      anchor.reason = `A character is depicted in this frame — ${anchor.asset_name} keeps the character identity`;
    }
  }

  const order = { REQUIRED: 0, OPTIONAL: 1, REJECTED: 2 };
  rows.sort((a, b) => (order[a.status] - order[b.status]) || (b.relevance_score - a.relevance_score));

  const selection = {
    scene_id: sceneKey,
    scene_number: s.scene_number ?? null,
    scene_title: str(s.title),
    image_prompt: content.imagePrompt,
    content: {
      isCloseUp: content.isCloseUp,
      depictsCharacter: content.depictsCharacter,
      depictsFace: content.depictsFace,
      depictsCostume: content.depictsCostume,
      depictsWeapon: content.depictsWeapon,
      depictsAnimal: content.depictsAnimal,
      depictsLocation: content.depictsLocation,
    },
    references: rows,
    required: rows.filter((r) => r.status === "REQUIRED"),
    optional: rows.filter((r) => r.status === "OPTIONAL"),
    rejected: rows.filter((r) => r.status === "REJECTED"),
    overrides: { approved: [...user.approved], removed: [...user.removed] },
    // "high" = the frame text was analysed; "none" = it could not be read, so
    // the planned bindings were kept and the scene needs a human look.
    analysis_confidence: understood ? "high" : "none",
  };
  selection.validation = validateSceneReferences(selection);
  return selection;
}

/** Normalise any stored shape into sets of asset ids. */
export function normalizeReferenceOverrides(raw) {
  const out = { approved: new Set(), removed: new Set() };
  const o = raw && typeof raw === "object" ? raw : {};
  for (const id of list(o.approved)) out.approved.add(str(id));
  for (const id of list(o.removed)) out.removed.add(str(id));
  // "removed" wins when an id is in both lists.
  for (const id of out.removed) out.approved.delete(id);
  return out;
}

// ---------------------------------------------------------------------------
// Relevance validation — audit findings, never silent edits
// ---------------------------------------------------------------------------

const ISSUE = Object.freeze({
  CLOSEUP_PROP: "CLOSEUP_IRRELEVANT_REFERENCE",
  NO_CHARACTER: "CHARACTER_REFERENCE_WITHOUT_CHARACTER",
  NO_LOCATION: "LOCATION_REFERENCE_WITHOUT_SETTING",
  TOO_MANY: "TOO_MANY_REQUIRED_REFERENCES",
  EMPTY_IDENTITY: "NO_CHARACTER_REFERENCE_FOR_CHARACTER_SCENE",
});

/** Report-only: the automatic pass already applies these rules; findings here
 * mean a manual override produced the situation (or the heuristic is unsure). */
export function validateSceneReferences(selection) {
  const issues = [];
  const { content, required } = selection;
  const sceneId = selection.scene_id || `scene ${selection.scene_number}`;

  for (const ref of required) {
    if (content.isCloseUp && ["weapons_props", "animals_creatures"].includes(ref.category)) {
      issues.push({ code: ISSUE.CLOSEUP_PROP, severity: "warning", asset_id: ref.asset_id, asset_name: ref.asset_name,
        message: `${sceneId} is a close-up but ${ref.asset_name} (${ref.category_label}) is a required reference — it is not visible in a face close-up.` });
    }
    if ((ref.category === "character_identity" || ref.category === "facial_features") && !content.depictsCharacter && !content.depictsFace) {
      issues.push({ code: ISSUE.NO_CHARACTER, severity: "warning", asset_id: ref.asset_id, asset_name: ref.asset_name,
        message: `${sceneId} does not depict a character, yet ${ref.asset_name} is a required reference.` });
    }
    if (ref.category === "locations_environments" && !content.depictsLocation) {
      issues.push({ code: ISSUE.NO_LOCATION, severity: "info", asset_id: ref.asset_id, asset_name: ref.asset_name,
        message: `${sceneId} has no setting text, yet ${ref.asset_name} is a required location reference.` });
    }
  }
  if (required.length > 4) {
    issues.push({ code: ISSUE.TOO_MANY, severity: "warning", asset_id: null, asset_name: null,
      message: `${sceneId} has ${required.length} required references — this can dilute character identity.` });
  }
  if ((content.depictsCharacter || content.depictsFace) && !required.some((r) => r.category === "character_identity" || r.category === "facial_features")) {
    issues.push({ code: ISSUE.EMPTY_IDENTITY, severity: "warning", asset_id: null, asset_name: null,
      message: `${sceneId} depicts a character but has no character reference — the character's identity will not be anchored.` });
  }
  return { valid: issues.every((i) => i.severity !== "warning"), issues };
}

// ---------------------------------------------------------------------------
// Generation hand-off — the only rows that reach ComfyUI
// ---------------------------------------------------------------------------

/** References that are actually sent to image generation: every REQUIRED row
 * in its stable order. OPTIONAL / REJECTED rows stay in the audit only. */
export function approvedReferencesForGeneration(selection) {
  if (!selection) return [];
  return (Array.isArray(selection.required) ? selection.required : []).map((r) => ({
    asset_id: r.asset_id,
    reference_id: r.reference_id,
    version: r.version,
    type: r.type,
    category: r.category,
    reference: r.reference,
  }));
}

/** Whole-board audit: every scene independently (no state is shared). */
export function auditSequenceReferences(sequence, assets, { overridesFor = null } = {}) {
  const audits = [];
  (Array.isArray(sequence) ? sequence : []).forEach((row, index) => {
    if (!row || typeof row !== "object" || row.identity_free === true) return;
    const overrides = typeof overridesFor === "function" ? overridesFor(row, index) : null;
    const selection = selectSceneReferences(row, assets, overrides);
    if (selection.scene_number == null) selection.scene_number = index + 1;
    audits.push(selection);
  });
  return {
    total_scenes: audits.length,
    scenes_with_warnings: audits.filter((a) => !a.validation.valid).length,
    reference_counts: audits.reduce((m, a) => { m[a.required.length] = (m[a.required.length] || 0) + 1; return m; }, {}),
    required_total: audits.reduce((n, a) => n + a.required.length, 0),
    rejected_total: audits.reduce((n, a) => n + a.rejected.length, 0),
    scenes: audits,
  };
}

export default {
  REFERENCE_CATEGORIES, CATEGORY_LABELS, REFERENCE_STATUS, RELEVANCE,
  hasWord, classifyAsset, analyzeSceneContent, scoreReferenceRelevance,
  selectSceneReferences, normalizeReferenceOverrides, validateSceneReferences,
  approvedReferencesForGeneration, auditSequenceReferences,
};
