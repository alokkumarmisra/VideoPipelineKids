// Kinoflow dynamic reference image engine — ported to ESM (.mjs).
//
// Pure module: no fs / network / db. Inspects an arbitrary Flux 2 Klein
// ComfyUI workflow graph at runtime to locate anchor nodes (CFGGuider,
// CLIPTextEncode positive/negative, VAELoader, EmptyFlux2LatentImage,
// Flux2Scheduler, RandomNoise, SaveImage) by class_type instead of hardcoded
// "75:*" IDs, then compiles per-scene ReferenceLatent conditioning chains for
// N dynamic references (0, 1, 2, 5, unlimited) with collision-free node IDs.
//
// Every compiled scene is verified for:
//   • Core Flux 2 Klein schema alignment (all 12 required node types)
//   • Node link integrity (every [nodeId, slot] input resolves)
//   • Exact reference node count (LoadImage / Scale / VAEEncode /
//     ReferenceLatent all match the assigned reference count)
//   • Conditioning chain continuity (CFGGuider.positive -> ... -> CLIPTextEncode)
//   • Scene isolation & zero leakage (only the scene's assigned reference
//     filenames appear as LoadImage inputs; nothing else leaks in)
//
// Cross-scene: compileAllScenes rebuilds every scene from a clean base
// template and guarantees no reference leaks between scenes.

/** @typedef {import("./comfy.mjs").ComfyWorkflowGraph} */
// Self-contained types so this module never depends on comfy.mjs (which exits
// without COMFY_BASE).

/** @typedef {string} NodeId */
/** @typedef {[string, number]} NodeLink */

/**
 * @typedef {Object} ComfyWorkflowNode
 * @property {Record<string, unknown>} inputs
 * @property {string} class_type
 * @property {{ title?: string }=} _meta
 */

/** @typedef {Record<NodeId, ComfyWorkflowNode>} ComfyWorkflowGraph */

/**
 * @typedef {Object} ReferenceAsset
 * @property {string} id
 * @property {string} name
 * @property {'character'|'location'|'prop'|'style'} category
 * @property {string} filename
 * @property {string} description
 * @property {string[]} tags
 * @property {string=} previewUrl
 * @property {string=} upscaleMethod
 * @property {number=} megapixels
 * @property {boolean=} uploadedToComfy
 */

/**
 * @typedef {Object} SceneItem
 * @property {string} id
 * @property {number} sceneNumber
 * @property {string} title
 * @property {string} prompt
 * @property {string} negativePrompt
 * @property {string[]} referenceAssetIds
 * @property {string} assignmentRationale
 * @property {number} width
 * @property {number} height
 * @property {number} steps
 * @property {number} cfg
 * @property {number} seed
 * @property {string} filenamePrefix
 * @property {string=} lastComfyPromptId
 * @property {Array<{filename:string,subfolder:string,type:string,url?:string}>=} lastOutputImages
 */

/**
 * @typedef {Object} ReferenceChainNodeIds
 * @property {string} assetId
 * @property {string} assetName
 * @property {string} filename
 * @property {string} loadImageId
 * @property {string} scaleId
 * @property {string} vaeEncodeId
 * @property {string} referenceLatentId
 * @property {string} upstreamConditioningId
 */

/**
 * @typedef {Object} VerificationCheck
 * @property {string} name
 * @property {boolean} passed
 * @property {string} detail
 */

/**
 * @typedef {Object} WorkflowVerificationReport
 * @property {boolean} valid
 * @property {number} referenceCount
 * @property {number} loadImageCount
 * @property {number} scaleNodeCount
 * @property {number} vaeEncodeCount
 * @property {number} referenceLatentCount
 * @property {string[]} brokenLinks
 * @property {string[]} leakedFilenames
 * @property {VerificationCheck[]} checks
 */

/**
 * @typedef {Object} CrossSceneIsolationReport
 * @property {boolean} isolated
 * @property {number} sceneCount
 * @property {number} zeroRefScenes
 * @property {number} singleRefScenes
 * @property {number} multiRefScenes
 * @property {number} fivePlusRefScenes
 * @property {Array<{sceneId:string,sceneNumber:number,unexpectedFilenames:string[]}>} leaksDetected
 */

/**
 * @typedef {Object} WorkflowAnchors
 * @property {string} cfgGuiderId
 * @property {string} positivePromptId
 * @property {string} negativePromptId
 * @property {string} vaeLoaderId
 * @property {string|null} widthNodeId
 * @property {string|null} heightNodeId
 * @property {string|null} schedulerId
 * @property {string|null} noiseNodeId
 * @property {string|null} saveImageId
 * @property {string[]} templateReferenceNodeIds
 * @property {string} defaultUpscaleMethod
 * @property {number} defaultMegapixels
 * @property {number} defaultResolutionSteps
 */

/**
 * @typedef {Object} CompiledSceneResult
 * @property {string} sceneId
 * @property {number} sceneNumber
 * @property {string} sceneTitle
 * @property {number} referenceCount
 * @property {ComfyWorkflowGraph} workflow
 * @property {string} positivePromptNodeId
 * @property {string} negativePromptNodeId
 * @property {string} cfgGuiderNodeId
 * @property {string} vaeLoaderNodeId
 * @property {ReferenceChainNodeIds[]} referenceChain
 * @property {WorkflowVerificationReport} verification
 */

function isNodeLink(value) {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === "string" &&
    typeof value[1] === "number"
  );
}

/** Deep-clone a workflow graph (JSON round-trip — template immutability). */
export function deepCloneWorkflow(workflow) {
  return JSON.parse(JSON.stringify(workflow));
}

/**
 * Inspects a Flux 2 Klein ComfyUI API workflow graph and locates the canonical
 * anchor nodes dynamically without hardcoding reference counts or "75:*" IDs.
 *
 * Walks backward from the CFGGuider's positive conditioning through any
 * existing ReferenceLatent chain (ReferenceLatent -> VAEEncode ->
 * ImageScaleToTotalPixels -> LoadImage) to find the root CLIPTextEncode and
 * collect every template reference node ID for clean removal per scene.
 *
 * Also picks up default upscale_method / megapixels / resolution_steps from
 * the first ImageScaleToTotalPixels node in the chain.
 *
 * @param {ComfyWorkflowGraph} workflow
 * @returns {WorkflowAnchors}
 * @throws {Error} if the graph is incompatible (missing CFGGuider, VAELoader,
 *   positive CLIPTextEncode root, etc.)
 */
export function inspectWorkflowAnchors(workflow) {
  const entries = Object.entries(workflow);

  const cfgEntry =
    entries.find(([id, node]) => id === "75:63" && node.class_type === "CFGGuider") ??
    entries.find(([, node]) => node.class_type === "CFGGuider");

  if (!cfgEntry) {
    throw new Error("Incompatible ComfyUI workflow: missing CFGGuider node.");
  }

  const [cfgGuiderId, cfgNode] = cfgEntry;

  const negativeLink = cfgNode.inputs.negative;
  if (!isNodeLink(negativeLink) || !workflow[negativeLink[0]]) {
    throw new Error(
      "Incompatible ComfyUI workflow: CFGGuider missing negative conditioning link.",
    );
  }
  const negativePromptId = negativeLink[0];

  const positiveLink = cfgNode.inputs.positive;
  if (!isNodeLink(positiveLink) || !workflow[positiveLink[0]]) {
    throw new Error(
      "Incompatible ComfyUI workflow: CFGGuider missing positive conditioning link.",
    );
  }

  // Walk backwards through any existing ReferenceLatent chain to find the root
  // CLIPTextEncode positive node, collecting template reference node IDs.
  const templateReferenceNodeIds = [];
  const visited = new Set();
  let cursorId = positiveLink[0];
  let defaultUpscaleMethod = "lanczos";
  let defaultMegapixels = 1;
  let defaultResolutionSteps = 1;

  while (cursorId && workflow[cursorId] && !visited.has(cursorId)) {
    visited.add(cursorId);
    const current = workflow[cursorId];
    if (current.class_type === "ReferenceLatent") {
      templateReferenceNodeIds.push(cursorId);

      // Collect upstream latent -> VAEEncode -> ImageScaleToTotalPixels -> LoadImage
      const latentLink = current.inputs.latent;
      if (isNodeLink(latentLink) && workflow[latentLink[0]]) {
        const encodeId = latentLink[0];
        const encodeNode = workflow[encodeId];
        if (encodeNode.class_type === "VAEEncode") {
          templateReferenceNodeIds.push(encodeId);
          const pixelsLink = encodeNode.inputs.pixels;
          if (isNodeLink(pixelsLink) && workflow[pixelsLink[0]]) {
            const scaleOrLoadId = pixelsLink[0];
            const scaleOrLoadNode = workflow[scaleOrLoadId];
            if (scaleOrLoadNode.class_type === "ImageScaleToTotalPixels") {
              templateReferenceNodeIds.push(scaleOrLoadId);
              if (typeof scaleOrLoadNode.inputs.upscale_method === "string") {
                defaultUpscaleMethod = scaleOrLoadNode.inputs.upscale_method;
              }
              if (typeof scaleOrLoadNode.inputs.megapixels === "number") {
                defaultMegapixels = scaleOrLoadNode.inputs.megapixels;
              }
              if (typeof scaleOrLoadNode.inputs.resolution_steps === "number") {
                defaultResolutionSteps = scaleOrLoadNode.inputs.resolution_steps;
              }
              const imgLink = scaleOrLoadNode.inputs.image;
              if (isNodeLink(imgLink) && workflow[imgLink[0]]) {
                const loadNode = workflow[imgLink[0]];
                if (loadNode.class_type === "LoadImage") {
                  templateReferenceNodeIds.push(imgLink[0]);
                }
              }
            } else if (scaleOrLoadNode.class_type === "LoadImage") {
              templateReferenceNodeIds.push(scaleOrLoadId);
            }
          }
        }
      }

      const nextCond = current.inputs.conditioning;
      if (!isNodeLink(nextCond) || !workflow[nextCond[0]]) {
        throw new Error(
          `Invalid ReferenceLatent node "${cursorId}": missing upstream conditioning link.`,
        );
      }
      cursorId = nextCond[0];
    } else {
      break;
    }
  }

  const positivePromptNode = workflow[cursorId];
  if (!positivePromptNode || positivePromptNode.class_type !== "CLIPTextEncode") {
    throw new Error(
      `Incompatible ComfyUI workflow: expected positive CLIPTextEncode root, found "${
        positivePromptNode?.class_type ?? "missing"
      }".`,
    );
  }
  const positivePromptId = cursorId;

  // Also track any orphan LoadImage / ImageScaleToTotalPixels / VAEEncode /
  // ReferenceLatent nodes from a prior template reference chain for clean
  // removal per scene.
  for (const [nodeId, node] of entries) {
    if (
      (node.class_type === "ReferenceLatent" ||
        node.class_type === "LoadImage" ||
        node.class_type === "ImageScaleToTotalPixels" ||
        node.class_type === "VAEEncode") &&
      !templateReferenceNodeIds.includes(nodeId)
    ) {
      templateReferenceNodeIds.push(nodeId);
    }
  }

  const vaeLoaderEntry =
    entries.find(([id, node]) => id === "75:72" && node.class_type === "VAELoader") ??
    entries.find(([, node]) => node.class_type === "VAELoader");
  if (!vaeLoaderEntry) {
    throw new Error("Incompatible ComfyUI workflow: missing VAELoader node.");
  }
  const vaeLoaderId = vaeLoaderEntry[0];

  const emptyLatent = entries.find(([, n]) => n.class_type === "EmptyFlux2LatentImage")?.[1];
  const widthNodeId =
    emptyLatent && isNodeLink(emptyLatent.inputs.width)
      ? emptyLatent.inputs.width[0]
      : workflow["75:68"]
        ? "75:68"
        : null;
  const heightNodeId =
    emptyLatent && isNodeLink(emptyLatent.inputs.height)
      ? emptyLatent.inputs.height[0]
      : workflow["75:69"]
        ? "75:69"
        : null;

  const schedulerId =
    entries.find(([, node]) => node.class_type === "Flux2Scheduler")?.[0] ?? null;
  const noiseNodeId =
    entries.find(([, node]) => node.class_type === "RandomNoise")?.[0] ?? null;
  const saveImageId =
    entries.find(([, node]) => node.class_type === "SaveImage")?.[0] ?? null;

  return {
    cfgGuiderId,
    positivePromptId,
    negativePromptId,
    vaeLoaderId,
    widthNodeId,
    heightNodeId,
    schedulerId,
    noiseNodeId,
    saveImageId,
    templateReferenceNodeIds,
    defaultUpscaleMethod,
    defaultMegapixels,
    defaultResolutionSteps,
  };
}

/**
 * Allocates deterministic, collision-free ComfyUI node IDs matching the
 * "75:<number>" subgraph convention of flux-t2i.json. For reference index 0,
 * preserves backward-compatible IDs ("75:75", "75:76", "75:77", "75:78")
 * whenever available.
 *
 * @param {ComfyWorkflowGraph} graph
 * @param {number} refIndex
 * @param {string} prefix
 * @returns {{ loadImageId:string, scaleId:string, vaeEncodeId:string, referenceLatentId:string }}
 */
function allocateReferenceNodeIds(graph, refIndex, prefix) {
  const preferredFirst = ["75:75", "75:76", "75:77", "75:78"];
  if (refIndex === 0 && preferredFirst.every((id) => !(id in graph))) {
    return {
      loadImageId: "75:75",
      scaleId: "75:76",
      vaeEncodeId: "75:77",
      referenceLatentId: "75:78",
    };
  }

  let cursor = 100 + refIndex * 10;
  const nextFreeId = () => {
    while (`${prefix}${cursor}` in graph) {
      cursor += 1;
    }
    const allocated = `${prefix}${cursor}`;
    cursor += 1;
    return allocated;
  };

  const loadImageId = nextFreeId();
  const used = new Set([loadImageId]);
  const nextUnique = () => {
    while (`${prefix}${cursor}` in graph || used.has(`${prefix}${cursor}`)) {
      cursor += 1;
    }
    const id = `${prefix}${cursor}`;
    used.add(id);
    cursor += 1;
    return id;
  };

  return {
    loadImageId,
    scaleId: nextUnique(),
    vaeEncodeId: nextUnique(),
    referenceLatentId: nextUnique(),
  };
}

/** Derive the node-ID prefix from the positive prompt node id ("75:74" -> "75:"). */
function resolvePrefixFromPositiveId(positivePromptId) {
  const colonIdx = positivePromptId.indexOf(":");
  if (colonIdx > 0) {
    return positivePromptId.slice(0, colonIdx + 1);
  }
  return "ref:";
}

/**
 * Compiles a single scene into a completely isolated, schema-strict Flux 2
 * Klein ComfyUI workflow.
 *
 *   • 0 references: strips template LoadImage/Scale/VAEEncode/ReferenceLatent
 *     nodes and wires CLIPTextEncode directly to CFGGuider.
 *   • 1 reference: preserves backward-compatible 75:75..75:78 node IDs and
 *     wires LoadImage -> Scale -> VAEEncode -> ReferenceLatent -> CFGGuider.
 *   • N references (2, 3, 5, unlimited): dynamically creates N
 *     LoadImage + ImageScaleToTotalPixels + VAEEncode + ReferenceLatent blocks
 *     chained sequentially in conditioning order from CLIPTextEncode to
 *     CFGGuider.
 *
 * @param {ComfyWorkflowGraph} baseWorkflow
 * @param {SceneItem} scene
 * @param {ReferenceAsset[]} assetCatalog
 * @returns {CompiledSceneResult}
 */
export function compileSceneWorkflow(baseWorkflow, scene, assetCatalog) {
  const workflow = deepCloneWorkflow(baseWorkflow);
  const anchors = inspectWorkflowAnchors(workflow);

  // 1. Strip any existing template reference nodes to guarantee zero leakage.
  for (const templateRefNodeId of anchors.templateReferenceNodeIds) {
    delete workflow[templateRefNodeId];
  }

  // 2. Apply scene-specific prompt, negative prompt, dimensions, sampler, seed,
  //    and output prefix.
  workflow[anchors.positivePromptId].inputs.text = scene.prompt;
  workflow[anchors.negativePromptId].inputs.text = scene.negativePrompt ?? "";

  if (anchors.widthNodeId && workflow[anchors.widthNodeId]) {
    workflow[anchors.widthNodeId].inputs.value = scene.width;
  }
  if (anchors.heightNodeId && workflow[anchors.heightNodeId]) {
    workflow[anchors.heightNodeId].inputs.value = scene.height;
  }
  if (anchors.schedulerId && workflow[anchors.schedulerId]) {
    workflow[anchors.schedulerId].inputs.steps = scene.steps;
  }
  workflow[anchors.cfgGuiderId].inputs.cfg = scene.cfg;
  if (anchors.noiseNodeId && workflow[anchors.noiseNodeId]) {
    workflow[anchors.noiseNodeId].inputs.noise_seed = scene.seed;
  }
  if (anchors.saveImageId && workflow[anchors.saveImageId]) {
    workflow[anchors.saveImageId].inputs.filename_prefix =
      scene.filenamePrefix || `Flux2-Klein-Scene-${scene.sceneNumber}`;
  }

  // 3. Resolve unique assigned reference assets in scene order.
  const assetById = new Map(assetCatalog.map((asset) => [asset.id, asset]));
  const uniqueAssetIds = Array.from(new Set(scene.referenceAssetIds));
  const assignedAssets = [];

  for (const assetId of uniqueAssetIds) {
    const asset = assetById.get(assetId);
    if (!asset) {
      throw new Error(
        `Scene ${scene.sceneNumber} references unknown asset ID "${assetId}".`,
      );
    }
    assignedAssets.push(asset);
  }

  // 4. Dynamically generate LoadImage + Scale + VAEEncode + ReferenceLatent chain.
  const idPrefix = resolvePrefixFromPositiveId(anchors.positivePromptId);
  const referenceChain = [];
  /** @type {NodeLink} */
  let currentConditioning = [anchors.positivePromptId, 0];

  assignedAssets.forEach((asset, index) => {
    const { loadImageId, scaleId, vaeEncodeId, referenceLatentId } =
      allocateReferenceNodeIds(workflow, index, idPrefix);

    const loadNode = {
      inputs: { image: asset.filename },
      class_type: "LoadImage",
      _meta: { title: `Load Reference ${index + 1}: ${asset.name}` },
    };

    const scaleNode = {
      inputs: {
        image: [loadImageId, 0],
        upscale_method: asset.upscaleMethod ?? anchors.defaultUpscaleMethod,
        megapixels: asset.megapixels ?? anchors.defaultMegapixels,
        resolution_steps: anchors.defaultResolutionSteps,
      },
      class_type: "ImageScaleToTotalPixels",
      _meta: { title: `Scale Reference ${index + 1}: ${asset.name}` },
    };

    const encodeNode = {
      inputs: {
        pixels: [scaleId, 0],
        vae: [anchors.vaeLoaderId, 0],
      },
      class_type: "VAEEncode",
      _meta: { title: `Encode Reference ${index + 1}: ${asset.name}` },
    };

    const refLatentNode = {
      inputs: {
        conditioning: currentConditioning,
        latent: [vaeEncodeId, 0],
      },
      class_type: "ReferenceLatent",
      _meta: { title: `Reference Conditioning ${index + 1}: ${asset.name}` },
    };

    workflow[loadImageId] = loadNode;
    workflow[scaleId] = scaleNode;
    workflow[vaeEncodeId] = encodeNode;
    workflow[referenceLatentId] = refLatentNode;

    referenceChain.push({
      assetId: asset.id,
      assetName: asset.name,
      filename: asset.filename,
      loadImageId,
      scaleId,
      vaeEncodeId,
      referenceLatentId,
      upstreamConditioningId: currentConditioning[0],
    });

    currentConditioning = [referenceLatentId, 0];
  });

  // 5. Connect final conditioning (root CLIPTextEncode for 0 refs, or tail
  //    ReferenceLatent for 1..N refs) to CFGGuider.
  workflow[anchors.cfgGuiderId].inputs.positive = currentConditioning;

  const verification = verifyCompiledSceneWorkflow(
    workflow,
    scene,
    assignedAssets,
    assetCatalog,
    anchors,
  );

  return {
    sceneId: scene.id,
    sceneNumber: scene.sceneNumber,
    sceneTitle: scene.title,
    referenceCount: assignedAssets.length,
    workflow,
    positivePromptNodeId: anchors.positivePromptId,
    negativePromptNodeId: anchors.negativePromptId,
    cfgGuiderNodeId: anchors.cfgGuiderId,
    vaeLoaderNodeId: anchors.vaeLoaderId,
    referenceChain,
    verification,
  };
}

/**
 * Verifies strict node schema alignment, link integrity, exact reference
 * counts, conditioning chain order, and zero reference leakage for a compiled
 * scene workflow.
 *
 * @param {ComfyWorkflowGraph} workflow
 * @param {SceneItem} scene
 * @param {ReferenceAsset[]} assignedAssets
 * @param {ReferenceAsset[]} allAssets
 * @param {WorkflowAnchors} anchors
 * @returns {WorkflowVerificationReport}
 */
export function verifyCompiledSceneWorkflow(
  workflow,
  scene,
  assignedAssets,
  allAssets,
  anchors,
) {
  const entries = Object.entries(workflow);
  const brokenLinks = [];

  for (const [nodeId, node] of entries) {
    for (const [inputKey, value] of Object.entries(node.inputs)) {
      if (isNodeLink(value)) {
        const targetId = value[0];
        if (!workflow[targetId]) {
          brokenLinks.push(
            `${nodeId}.inputs.${inputKey} -> missing node "${targetId}"`,
          );
        }
      }
    }
  }

  const loadNodes = entries.filter(([, n]) => n.class_type === "LoadImage");
  const scaleNodes = entries.filter(
    ([, n]) => n.class_type === "ImageScaleToTotalPixels",
  );
  const encodeNodes = entries.filter(([, n]) => n.class_type === "VAEEncode");
  const refLatentNodes = entries.filter(([, n]) => n.class_type === "ReferenceLatent");

  const expectedFilenames = assignedAssets.map((a) => a.filename);
  const expectedSet = new Set(expectedFilenames);
  const actualFilenames = loadNodes.map(([, n]) => String(n.inputs.image ?? ""));

  const otherAssetFilenames = new Set(
    allAssets.filter((a) => !expectedSet.has(a.filename)).map((a) => a.filename),
  );
  const leakedFilenames = actualFilenames.filter((fname) =>
    otherAssetFilenames.has(fname),
  );

  // Verify conditioning chain continuity from CFGGuider.inputs.positive ->
  // CLIPTextEncode, walking back through ReferenceLatent nodes.
  let chainValid = false;
  const walkedRefLatentIds = [];
  const cfgPos = workflow[anchors.cfgGuiderId]?.inputs.positive;
  if (isNodeLink(cfgPos)) {
    let cursor = cfgPos[0];
    const seen = new Set();
    while (cursor && workflow[cursor] && !seen.has(cursor)) {
      seen.add(cursor);
      const node = workflow[cursor];
      if (node.class_type === "ReferenceLatent") {
        walkedRefLatentIds.push(cursor);
        const prevCond = node.inputs.conditioning;
        if (!isNodeLink(prevCond)) break;
        cursor = prevCond[0];
      } else {
        if (cursor === anchors.positivePromptId) {
          chainValid = walkedRefLatentIds.length === assignedAssets.length;
        }
        break;
      }
    }
  }

  const requiredClassTypes = [
    "SaveImage",
    "KSamplerSelect",
    "Flux2Scheduler",
    "CFGGuider",
    "SamplerCustomAdvanced",
    "VAEDecode",
    "EmptyFlux2LatentImage",
    "CLIPTextEncode",
    "UNETLoader",
    "CLIPLoader",
    "VAELoader",
    "RandomNoise",
  ];
  const presentTypes = new Set(entries.map(([, n]) => n.class_type));
  const missingCoreTypes = requiredClassTypes.filter((t) => !presentTypes.has(t));

  const checks = [
    {
      name: "Core Flux 2 Klein Schema Alignment",
      passed: missingCoreTypes.length === 0,
      detail:
        missingCoreTypes.length === 0
          ? "All 12 core Flux 2 Klein node types present and schema-compliant."
          : `Missing node types: ${missingCoreTypes.join(", ")}`,
    },
    {
      name: "Node Link Integrity",
      passed: brokenLinks.length === 0,
      detail:
        brokenLinks.length === 0
          ? "Every input link [nodeId, slot] resolves cleanly."
          : `${brokenLinks.length} broken link(s): ${brokenLinks[0]}`,
    },
    {
      name: "Exact Reference Node Count",
      passed:
        loadNodes.length === assignedAssets.length &&
        scaleNodes.length === assignedAssets.length &&
        encodeNodes.length === assignedAssets.length &&
        refLatentNodes.length === assignedAssets.length,
      detail: `Expected ${assignedAssets.length} reference block(s); compiled ${loadNodes.length} LoadImage, ${scaleNodes.length} Scale, ${encodeNodes.length} VAEEncode, ${refLatentNodes.length} ReferenceLatent.`,
    },
    {
      name: "Conditioning Chain Continuity",
      passed: chainValid,
      detail:
        assignedAssets.length === 0
          ? `Zero-reference direct link: ${anchors.positivePromptId} -> ${anchors.cfgGuiderId}.positive`
          : `Continuous chain of ${walkedRefLatentIds.length} ReferenceLatent node(s) ending at ${anchors.cfgGuiderId}.positive`,
    },
    {
      name: "Scene Isolation & Zero Leakage",
      passed:
        leakedFilenames.length === 0 &&
        actualFilenames.length === expectedFilenames.length &&
        expectedFilenames.every((f) => actualFilenames.includes(f)),
      detail:
        leakedFilenames.length === 0
          ? `Scene ${scene.sceneNumber} contains exclusively its ${assignedAssets.length} assigned reference(s).`
          : `Leakage detected: ${leakedFilenames.join(", ")}`,
    },
  ];

  return {
    valid: checks.every((c) => c.passed),
    referenceCount: assignedAssets.length,
    loadImageCount: loadNodes.length,
    scaleNodeCount: scaleNodes.length,
    vaeEncodeCount: encodeNodes.length,
    referenceLatentCount: refLatentNodes.length,
    brokenLinks,
    leakedFilenames,
    checks,
  };
}

/**
 * Compiles all scenes independently from a clean base workflow and validates
 * cross-scene isolation. The base template is never mutated.
 *
 * @param {ComfyWorkflowGraph} baseWorkflow
 * @param {SceneItem[]} scenes
 * @param {ReferenceAsset[]} assetCatalog
 * @returns {{ compiledScenes: CompiledSceneResult[], isolationReport: CrossSceneIsolationReport }}
 */
export function compileAllScenes(baseWorkflow, scenes, assetCatalog) {
  const compiledScenes = scenes.map((scene) =>
    compileSceneWorkflow(baseWorkflow, scene, assetCatalog),
  );
  const assetById = new Map(assetCatalog.map((a) => [a.id, a]));

  const leaksDetected = [];
  for (let i = 0; i < scenes.length; i += 1) {
    const scene = scenes[i];
    const compiled = compiledScenes[i];
    const allowedFilenames = new Set(
      scene.referenceAssetIds
        .map((id) => assetById.get(id)?.filename)
        .filter((f) => f != null),
    );
    const loadFilenames = Object.values(compiled.workflow)
      .filter((n) => n.class_type === "LoadImage")
      .map((n) => String(n.inputs.image ?? ""));

    const unexpected = loadFilenames.filter((f) => !allowedFilenames.has(f));
    if (unexpected.length > 0 || !compiled.verification.valid) {
      leaksDetected.push({
        sceneId: scene.id,
        sceneNumber: scene.sceneNumber,
        unexpectedFilenames: unexpected,
      });
    }
  }

  const isolationReport = {
    isolated: leaksDetected.length === 0 &&
      compiledScenes.every((c) => c.verification.valid),
    sceneCount: compiledScenes.length,
    zeroRefScenes: compiledScenes.filter((c) => c.referenceCount === 0).length,
    singleRefScenes: compiledScenes.filter((c) => c.referenceCount === 1).length,
    multiRefScenes: compiledScenes.filter((c) => c.referenceCount >= 2).length,
    fivePlusRefScenes: compiledScenes.filter((c) => c.referenceCount >= 5).length,
    leaksDetected,
  };

  return { compiledScenes, isolationReport };
}

export default {
  deepCloneWorkflow,
  inspectWorkflowAnchors,
  allocateReferenceNodeIds,
  resolvePrefixFromPositiveId,
  compileSceneWorkflow,
  verifyCompiledSceneWorkflow,
  compileAllScenes,
};
