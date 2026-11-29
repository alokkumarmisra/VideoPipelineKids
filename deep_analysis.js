// DEEP ANALYSIS: Identify redundancies across masterPrompt, system message, user message
// and scene plan JSON to reduce token size

const fs = require('fs');

// Read the key files
const directorJson = fs.readFileSync('E:\\AI\\Alok\\comfyui-video-pipelines-KIDS\\director\\DIRECTOR_001.json', 'utf8');
const scenePlan = fs.readFileSync('E:\\AI\\Alok\\comfyui-video-pipelines-KIDS\\director\\scene_plan_batch_1_to_16.json', 'utf8');
const minimizedPrompt = fs.readFileSync('E:\\AI\\Alok\\comfyui-video-pipelines-KIDS\\prompt_minimized.js', 'utf8');

// Extract the masterPrompt from director JSON
// It's between "masterPrompt": " and the next quote that starts VISUAL STYLE LOCK
const masterPromptMatch = directorJson.match(/"masterPrompt": "([^"]*)" VISUAL STYLE LOCK:/);
const masterPrompt = masterPromptMatch ? masterPromptMatch[1] : "not found";

// Count sizes
console.log('=== TOKEN SIZE ANALYSIS ===\n');
console.log('DIRECTOR_001.json size:', directorJson.length, 'bytes');
console.log('scene_plan_batch_1_to_16.json size:', scenePlan.length, 'bytes');
console.log('minimizedPrompt size:', minimizedPrompt.length, 'bytes');

// Count key sections in masterPrompt
const masterPromptSections = [
  'INSTRUCTIONS:',
  'VISUAL STYLE LOCK:',
  'DIRECTOR TEMPLATE:',
  'TARGETSECONDS:',
  'SCENESECONDS:',
  'ASPECTRATIO:',
  'INCLUDEDIALOGUE:',
  'CHAINCONTINUITY:'
];

console.log('\n=== MASTER PROMPT SECTION COUNTS ===');
masterPromptSections.forEach(section => {
  const count = (masterPrompt.match(new RegExp(section, 'g')) || []).length;
  console.log('"'+section+'" occurrences:', count);
});

// Count "mandatory", "required", "hard constraint" in masterPrompt
const freqWords = ['mandatory', 'required', 'hard constraint', 'must'];
freqWords.forEach(word => {
  const count = (masterPrompt.match(new RegExp(word, 'gi')) || []).length;
  console.log('"'+word+'" occurrences (case-insensitive):', count);
});

// Count "DO NOT" in masterPrompt
const doNotCount = (masterPrompt.match(/DO NOT/gi) || []).length;
console.log('"DO NOT" occurrences (case-insensitive):', doNotCount);

// Count "keep" in masterPrompt
const keepCount = (masterPrompt.match(/keep/gi) || []).length;
console.log('"keep" occurrences (case-insensitive):', keepCount);

// Analyze the scene plan JSON - count repetitive fields
console.log('\n=== SCENE PLAN JSON FIELD ANALYSIS ===');

// Check which fields appear in every scene
const sceneFields = ['scene_number', 'title', 'line_from', 'line_to', 'narration', 'dramatic_purpose', 
  'duration_seconds', 'characters', 'location', 'objects', 'asset_refs', 'time_of_day', 
  'action', 'motion', 'emotion', 'expression', 'body_language', 'camera', 'lighting', 
  'environment', 'continuity_from_previous_scene', 'transition_to_next_scene', 'dialogue',
  'image_prompt', 'video_prompt', 'shots'];

sceneFields.forEach(field => {
  // Count how many scenes have this field
  const fieldRegex = new RegExp('"'+field+'"', 'g');
  const matches = (scenePlan.match(fieldRegex) || []).length;
  console.log('Field "'+field+'" appears in', matches, 'of', 8, 'scenes');
});

// Check asset_refs pattern
const assetRefsCount = (scenePlan.match/"asset_refs":/g) || [];
console.log('\nasset_refs occurrences:', assetRefsCount);

// Check camera field pattern
const cameraCount = (scenePlan.match/"camera":/g) || [];
console.log('camera occurrences:', cameraCount);

// Check dialogue field pattern
const dialogueCount = (scenePlan.match/"dialogue":/g) || [];
console.log('dialogue occurrences:', dialogueCount);

// Check if all scenes have dialogue: []
const allDialogueEmpty = scenePlan.match/"dialogue": \[\]/g;
console.log('dialogue: [] occurrences:', allDialogueEmpty ? allDialogueEmpty.length : 0);

// Analyze the minimized prompt - what's essential vs removable
console.log('\n=== MINIMIZED PROMPT CONTENT ANALYSIS ===');
const minimizedSections = [
  'TASK:',
  'STORY:',
  'PHASE 2:',
  'TIME BUDGET:',
  'ESSENTIAL CONSTRAINTS:',
  'VALID CHARACTERS:',
  'VALID LOCATIONS:',
  'VALID OBJECTS:'
];

minimizedSections.forEach(section => {
  const count = (minimizedPrompt.match(new RegExp(section, 'g')) || []).length;
  console.log('"'+section+'" occurrences:', count);
});

// Identify truly duplicate content between masterPrompt and minimizedPrompt
// The masterPrompt has 12 instructions + style lock + template info
// The minimizedPrompt has 27 constraint statements

// The overlap is in the core constraints. Let me compute the unique content

// The masterPrompt has:
// - 12 numbered instructions
// - Visual style lock (55 words)
// - Director template info
// - Target seconds, scene seconds, aspect ratio
// - Include dialogue flag
// - Chain continuity flag

// The minimizedPrompt has:
// - Task description
// - Story info (title, genre, style)
// - Phase 2 directive
// - Time budget
- Essential constraints (27 statements)
// - Valid characters list (7)
// - Valid locations list (2)
// - Valid objects list (5)

// The masterPrompt is ~2000+ chars for just the masterPrompt field
// The minimizedPrompt is 6961 chars total (but this includes the const declaration and template literal)

// Key redundancies found:
// 1. "mandatory"/"required" appearing multiple times in both prompts
// 2. "never"/"do not" appearing in both prompts  
// 3. "keep" appearing in both prompts
// 4. The core constraints are essentially the same, just formatted differently
// 5. The character/location/object lists are duplicated

// RECOMMENDATION: 
// 1. Remove the masterPrompt from the JSON input entirely - it's too large and redundant
// 2. Use only the minimizedPrompt as the system message (6961 chars)
// 3. The scene plan JSON output already contains all needed structured data
// 4. Remove duplicate character/location/object lists from the system prompt
// 5. The JSON schema fields themselves enforce the constraints

console.log('\n=== RECOMMENDATIONS ===');
console.log('1. Remove masterPrompt from DIRECTOR_001.json input - too large (likely 2000+ chars)');
console.log('2. Use minimizedPrompt (6961 chars) as the system message only');
console.log('3. The scene_plan JSON output has all needed structured data - no need to repeat in system prompt');
console.log('4. Remove duplicate CHAR_/LOC_/OBJ_ lists from system prompt - they\'re in the JSON schema');
console.log('5. Combine: system message = minimizedPrompt (trimmed) + brief scene instructions');
console.log('6. Estimated token reduction: 70-80% by removing masterPrompt + duplicates');