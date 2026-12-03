import { useState, useRef, useCallback, useEffect, type ReactNode } from "react";
import { IconUpload, IconPlus, IconTrash, IconSparkles, IconEye, Spinner, IconImage } from "./Icons";
import Collapse from "./Collapse";

interface ReferenceImage {
  id: string;        // "Image1", "Image2", etc.
  name: string;      // original filename
  preview: string;   // data URL for preview
  dataUrl: string;   // base64 data URL to send to ComfyUI
  removed: boolean;
}

interface GenerateRefRequest {
  scenario: string;
  prompt: string;
  referenceImages: string[]; // data URLs
  imageMode?: "flux" | "flux_text_image" | "flux_reference_image";
}

/**
 * Standalone Reference Images page â€” independent of any project/scenario.
 * Allows uploading multiple reference images, assigning them IDs,
 * providing a prompt, and generating a test image via the Flux 2 Klein
 * ComfyUI workflow (same graph the app uses for keyframe generation).
 */
export default function ReferenceImagesPage() {
  const [images, setImages] = useState<ReferenceImage[]>([]);
  const [prompt, setPrompt] = useState("");
  const [generating, setGenerating] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [generatedUrl, setGeneratedUrl] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  // Load icon names from localStorage so the grid persists across view swaps
  const savedNamesKey = "ss-refimg-names";
  const savedSelectedKey = "ss-refimg-selected";

  useEffect(() => {
    try {
      const saved = localStorage.getItem(savedNamesKey);
      if (saved) {
        const parsed = JSON.parse(saved);
        // Rehydrate: rebuild image objects with stored names but fresh data URLs
        const rebuilt = parsed.map((p: { name: string; dataUrl: string }) => ({
          id: getNextId(),
          name: p.name,
          preview: p.dataUrl,
          dataUrl: p.dataUrl,
          removed: false,
        }));
        setImages(rebuilt);
      }
    } catch { /* ignore corrupt localStorage */ }
  }, []);

  useEffect(() => {
    try {
      const selected = localStorage.getItem(savedSelectedKey);
      if (selected) {
        const ids = JSON.parse(selected);
        setSelectedIds(ids.filter((id: string) => images.some((img) => img.id === id)));
      }
    } catch { /* ignore */ }
  }, [images]);

  useEffect(() => {
    // persist names + data URLs so the grid survives view switches
    try {
      const names = images.map((img) => ({ name: img.name, dataUrl: img.dataUrl }));
      localStorage.setItem(savedNamesKey, JSON.stringify(names));
    } catch { /* ignore */ }
  }, [images]);

  // Compute next reference ID
  const nextId = useRef(1);
  const getNextId = useCallback(() => {
    const id = `Image${nextId.current}`;
    nextId.current++;
    return id;
  }, []);

  // Upload handler: accept multiple files via file input + paste/ drag
  const handleFileSelect = useCallback(async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const allowedTypes = ["image/png", "image/jpeg", "image/webp"];
    const valid = Array.from(files).filter((f) => allowedTypes.includes(f.type));
    if (valid.length === 0) {
      setError("Please select PNG, JPG, or WEBP files.");
      return;
    }
    // Read each file as data URL concurrently, then add them all to state
    const readFiles = async () => {
      const results = await Promise.all(valid.map(async (f) => {
        const reader = new FileReader();
        const id = getNextId();
        const name = f.name.replace(/[^a-zA-Z0-9._-]/g, "_") || `Image_${Date.now()}`;
        const dataUrl = await new Promise<string>((resolve) => {
          reader.onloadend = () => resolve(reader.result as string);
          reader.readAsDataURL(f);
        });
        return {
          id,
          name,
          preview: dataUrl,
          dataUrl,
          removed: false,
        };
      }));
      setImages((prev) => [...prev, ...results]);
    };
    readFiles();
  }, [getNextId]);

  // Remove image
  const handleRemove = useCallback((id: string) => {
    setImages((prev) => prev.filter((img) => img.id !== id));
    // Also clean selected ids
    setSelectedIds((prev) => prev.filter((id) => id !== id));
    // Update localStorage names
    try {
      const remaining = images.filter((img) => img.id !== id);
      localStorage.setItem(savedNamesKey, JSON.stringify(remaining.map((img) => ({ name: img.name, dataUrl: img.dataUrl }))));
    } catch { /* ignore */ }
  }, [images]);

  // Toggle selection
  const handleToggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      if (prev.includes(id)) return prev.filter((i) => i !== id);
      return [...prev, id];
    });
  }, []);

  // Generate test image
  const handleGenerate = useCallback(async () => {
    if (generating) return;
    if (selectedIds.length === 0) {
      setError("Please select at least one reference image.");
      return;
    }
    if (!prompt.trim()) {
      setError("Please enter a prompt.");
      return;
    }

    setGenerating(true);
    setStatus(null);
    setError(null);
    setGeneratedUrl(null);

    // Collect selected reference data URLs
    const selectedRefs = images
      .filter((img) => selectedIds.includes(img.id))
      .map((img) => img.dataUrl);

    try {
      const body: GenerateRefRequest = {
        scenario: "reference-test", // temporary scenario name for this test run
        prompt: prompt.trim(),
        referenceImages: selectedRefs,
        imageMode: "flux", // use Flux 2 Klein (t2i) workflow
      };

      // POST to the server to start the generation run
      const resp = await fetch("/api/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);

      setStatus(`Run started: ${data.id}. Generating...`);
      // We don't poll here â€” the SSE tail in RunPanel handles it,
      // but since this is a standalone page we'll poll briefly then show status.
      // For now, mark as queued and let the user check runs.
      setGeneratedUrl(null);
      setStatus(`Run ${data.id} queued. Check the Run panel / Home â†’ Progress Status for completion.`);
    } catch (e: any) {
      console.error("Generate reference error:", e);
      setError(e?.message || "Failed to start generation.");
      setGenerating(false);
    }
  }, [generating, selectedIds, prompt, images, setError, setStatus, setGenerating]);

  // Clear all
  const handleClearAll = useCallback(() => {
    setImages([]);
    setSelectedIds([]);
    try {
      localStorage.removeItem(savedNamesKey);
      localStorage.removeItem(savedSelectedKey);
    } catch { /* ignore */ }
  }, []);

  return (
    <section className="card" aria-label="Reference Images">
      <div className="card-head">
        <h2>
          <span className="head-icon hi-ref"><IconSparkles size={15} /></span>
          Reference Images Test
        </h2>
        <span className="spacer" />
      </div>

      <div className="row" style={{ alignItems: "center", marginBottom: "12px", flexWrap: "wrap", gap: "8px" }}>
        {/* File upload */}
        <label style={{ flex: 1, minWidth: 0 }}>
          <input
            type="file"
            multiple
            accept="image/png, image/jpeg, image/webp"
            onChange={(e) => {
              if (e.target.files) handleFileSelect(e.target.files);
            }}
            style={{
              border: "1px solid var(--border,#374151)",
              borderRadius: "8px",
              background: "var(--inset,#0b1220)",
              color: "var(--text,#f3f4f6)",
              padding: "6px 10px",
              cursor: "pointer",
              font: "inherit",
            }}/>
          Browse reference images
        </label>

        {/* Prompt input */}
        <input
          type="text"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="Enter generation prompt (e.g. a cute baby elephant wearing a hat)"
          style={{
            flex: 1,
            minWidth: 0,
            marginLeft: "8px",
            border: "1px solid var(--border,#374151)",
            borderRadius: "8px",
            background: "var(--inset,#0b1220)",
            color: "var(--text,#f3f4f6)",
            padding: "6px 10px",
            font: "inherit",
          }}
        />

        {/* Generate button */}
        <button
          onClick={handleGenerate}
          disabled={generating || selectedIds.length === 0 || !prompt.trim()}
          style={{
            marginLeft: "8px",
            border: "1px solid var(--accent,#ef4444)",
            borderRadius: "8px",
            background: generating ? "var(--accent,#ef4444)" : "var(--surface-2,#1f2937)",
            color: "#fff",
            padding: "6px 14px",
            font: "inherit",
            cursor: generating ? "not-allowed" : "pointer",
          }}
        >
          {generating ? (
            <Spinner size={13} />
          ) : (
            <IconSparkles size={13} />
          )}
          {generating ? "Generatingâ€¦" : "Generate Test Image"}
        </button>
      </div>

      {/* Status / error */}
      {error && (
        <div className="hint err-text" style={{ margin: "10px 0" }}>
          âš  {error}
        </div>
      )}

      {status && (
        <div className="hint" style={{ margin: "10px 0" }}>
          â„¹ {status}
        </div>
      )}

      {generatedUrl && (
        <div className="hint" style={{ margin: "10px 0" }}>
          âœ“ Generated image:{" "}
          <a
            href={generatedUrl}
            target="_blank"
            rel="noopener"
            style={{ color: "#a7f3d0", textDecoration: "underline" }}
          >
            View output
          </a>
        </div>
      )}

      {/* Selected reference summary */}
      {selectedIds.length > 0 && (
        <div className="hint inline" style={{ margin: "8px 0 12px" }}>
          Selected: {selectedIds.length} reference{"s".repeat(selectedIds.length > 1)}
        </div>
      )}

      {/* Image grid */}
      <div
        className="row"
        style={{
          display: "grid",
          gap: "10px",
          gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))",
          marginTop: "12px",
        }}
      >
        {images.map((img) => (
          <div
            key={img.id}
            style={{
              border: "1px solid var(--border,#374151)",
              borderRadius: "10px",
              background: "var(--inset,#0b1220)",
              overflow: "hidden",
              position: "relative",
            }}
          >
            <img
              src={img.preview}
              alt={img.name}
              style={{
                width: "100%",
                height: "140px",
                objectFit: "cover",
                display: "block",
              }}
            />
            <div
              style={{
                position: "absolute",
                bottom: 0,
                left: 0,
                right: 0,
                background: "rgba(0,0,0,0.7)",
                color: "#fff",
                padding: "4px 6px",
                fontSize: "11px",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {img.name}
            </div>
            <button
              className="icon-btn"
              style={{
                position: "absolute",
                top: 4,
                right: 4,
                width: "20px",
                height: "20px",
                border: "1px solid var(--line,#374151)",
                borderRadius: "10px",
                background: "transparent",
                color: "#fff",
                fontSize: "12px",
                lineHeight: "18px",
                textAlign: "center",
              }}
              onClick={() => handleRemove(img.id)}
              title="Remove"
              aria-label={`Remove ${img.name}`}
            >
              âœ•
            </button>
            {/* Selection checkbox overlay */}
            <div
              style={{
                position: "absolute",
                top: 4,
                left: 4,
                width: "18px",
                height: "18px",
                border: "2px solid",
                borderColor: selectedIds.includes(img.id) ? "var(--accent,#ef4444)" : "var(--line,#374151)",
                borderRadius: "4px",
                background: selectedIds.includes(img.id) ? "var(--accent,#ef4444)" : "transparent",
                color: selectedIds.includes(img.id) ? "#fff" : "inherit",
                fontSize: "11px",
                lineHeight: "16px",
                textAlign: "center",
              }}
              onClick={() => handleToggleSelect(img.id)}
              title="Select/deselect for generation"
            >
              {selectedIds.includes(img.id) ? "âœ“" : ""}
            </div>
          </div>
        ))}
        {images.length === 0 && (
          <div
            style={{
              gridColumn: "1/-1",
              aspectRatio: "16/9",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "var(--text-3)",
              fontStyle: "italic",
            }}
          >
            No images yet. Drag & drop or browse to add reference images.
          </div>
        )}
      </div>
    </section>
  );
}
