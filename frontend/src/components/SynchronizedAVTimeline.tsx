// Sanskriti KIDS — Synchronized Audio-Visual Timeline tab.
//
// Ported from the Sanskriti AI Studio `master-av-timeline-view.tsx` (logic is
// the SAME): the original uploaded audio is the single authoritative clock;
// all synchronized tracks share frame, sample and millisecond positions;
// segments are drag-editable with split / merge / delete, validation, approval
// gates and the production handoff package exports. No image, video or
// lip-sync output is generated here — and the track plan contains NO lip-sync
// track at all (the Kids module adds nothing lip-sync related).
//
// Execution steps (same flow as the other Director tabs):
//   1) Upload the master audio + run the WhisperX analysis (the step the
//      removed Audio Analysis tab owned — the timeline needs an analyzed
//      master audio before it can generate).
//   2) Generate the synchronized timeline from the analyzed audio.
//   3) Edit / validate / approve (freeze the handoff package) — approval also
//      hands the approved timing to the storyboard so Generate Scenes plans
//      ON the approved windows.

import {
  useCallback, useEffect, useMemo, useRef, useState,
  type CSSProperties, type PointerEvent as ReactPointerEvent,
} from "react";
import {
  approveAVTimelineApi, avExportUrl, deleteAVEvents, directorLyricTimeline, generateAVTimeline,
  getAVTimeline, mergeAVEvents, saveOriginalLyrics, setAVGate, splitAVEvent, updateAVEvent,
  updateAVTrack, validateAVTimelineApi, replaceAVTimeline,
  type AVTimeline, type AVTimelineEvent, type AVTimelineTrack,
  type AVValidationIssue, type AVExportFormat, type LyricTimelineLine,
} from "../api";
import { IconMusic, Spinner } from "./Icons";
import LyricDiscrepancyAudit from "./LyricDiscrepancyAudit";

type AVExportEntry = { format: AVExportFormat; label: string };

const EXPORT_FORMATS: AVExportEntry[] = [
  { format: "json", label: "JSON package" },
  { format: "csv", label: "Event CSV" },
  { format: "srt", label: "SRT" },
  { format: "vtt", label: "VTT" },
  { format: "ass", label: "ASS" },
  { format: "report", label: "Text report" },
];

type DragMode = "move" | "resize-start" | "resize-end";

interface DragState {
  eventId: string;
  mode: DragMode;
  startX: number;
  originalStart: number;
  originalEnd: number;
  current: { startSec: number; endSec: number };
  moved: boolean;
}

const ROW_HEIGHT = 34;
const LABEL_WIDTH = 214;
const RULER_HEIGHT = 42;

// The synchronized plan WITHOUT the lip-sync track (18 tracks).
const AV_TRACK_COUNT = 18;
const clampRange = (
  startSec: number,
  endSec: number,
  durationSec: number,
  frameRate: number,
): { startSec: number; endSec: number } => {
  const minimum = 1 / Math.max(1, frameRate || 30);
  const length = Math.max(minimum, endSec - startSec);
  const start = Math.max(0, Math.min(Math.max(0, durationSec - length), startSec));
  return {
    startSec: Number(start.toFixed(3)),
    endSec: Number(Math.min(durationSec, start + length).toFixed(3)),
  };
};

/** Wall-clock MM:SS — the movies here are at most ~20 minutes, so no hours. */
export const formatFrameTimecode = (sec: number, _frameRate: number): string => {
  const totalSeconds = Math.max(0, Math.floor(sec));
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
};

/** Per-track segment numbering: Seg 1..N within each row (server rule). */
export function buildAVSegmentIndex(timeline: AVTimeline | null): Map<string, number> {
  const byTrack = new Map<string, AVTimelineEvent[]>();
  for (const event of timeline?.events ?? []) {
    const list = byTrack.get(event.trackId) ?? [];
    list.push(event);
    byTrack.set(event.trackId, list);
  }
  const index = new Map<string, number>();
  for (const list of byTrack.values()) {
    list.sort((a, b) => (a.startSec !== b.startSec ? a.startSec - b.startSec : a.id.localeCompare(b.id)));
    list.forEach((event, position) => index.set(event.id, position + 1));
  }
  return index;
}

export const formatAVSegmentNumber = (segmentNumber?: number): string =>
  segmentNumber && segmentNumber > 0 ? `Seg ${segmentNumber}` : "—";

export type SynchronizedAVTimelineProps = {
  boardId: string;
  /** Step 1 — audio upload + WhisperX analysis state (owned by the parent). */
  audioUploaded: boolean;
  audioDuration: number;
  audioBusy: boolean;
  audioProgressPct: number;
  onUploadAudio: (file: File) => void | Promise<void>;
  onAnalyzeAudio: () => void;
  /** Invoked after a successful approval so the parent advances the flow. */
  onApproved?: () => void;
  onNotify: (message: string) => void;
};

function SynchronizedAVTimeline({
  boardId, audioUploaded, audioDuration, audioBusy, audioProgressPct,
  onUploadAudio, onAnalyzeAudio, onApproved, onNotify,
}: SynchronizedAVTimelineProps) {
  const [timeline, setTimeline] = useState<AVTimeline | null>(null);
  const [hasAudio, setHasAudio] = useState(audioUploaded);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [audioFileName, setAudioFileName] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const undoStack = useRef<AVTimeline[]>([]);
  const redoStack = useRef<AVTimeline[]>([]);
  const flashTimer = useRef<number | null>(null);

  const [busy, setBusy] = useState<string | null>(null);
  const [zoom, setZoom] = useState(18); // replaced by a Fit pass once the timeline loads
  const autoFitDoneRef = useRef(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [multiSelected, setMultiSelected] = useState<string[]>([]);
  const [preview, setPreview] = useState<{ id: string; startSec: number; endSec: number } | null>(null);
  const [flashedEventId, setFlashedEventId] = useState<string | null>(null);
  const [historyTick, setHistoryTick] = useState(0);
  const [ackIds, setAckIds] = useState<string[]>([]);
  const [draftLabel, setDraftLabel] = useState("");
  const [draftDescription, setDraftDescription] = useState("");
  const [draftStart, setDraftStart] = useState("0");
  const [draftEnd, setDraftEnd] = useState("0");
  const [currentTime, setCurrentTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [genMessage, setGenMessage] = useState<string | null>(null);

  // ----- Time-Aligned Lyrics & Discrepancy Audit -----------------------------
  // The aligned lyric lines come from the board's lyric timeline (the SAME
  // WhisperX analysis the synchronized timeline is built from): lyric_text is
  // the authoritative text, heard_text is what ASR heard. The pure comparison
  // engine lives in lib/lyric_discrepancy.mjs.
  const [auditLines, setAuditLines] = useState<LyricTimelineLine[]>([]);
  const [auditSource, setAuditSource] = useState<string | null>(null);
  const [originalLyrics, setOriginalLyrics] = useState("");
  const [auditBusy, setAuditBusy] = useState(false);
  const [auditOpen, setAuditOpen] = useState(true);

  const refreshAudit = useCallback(async () => {
    if (!boardId) return;
    try {
      const lt = await directorLyricTimeline(boardId);
      setAuditLines(lt.timeline?.lines ?? []);
      setAuditSource(lt.timeline?.source ?? null);
      // The board's SAVED authoritative lyrics win; otherwise the aligned
      // lines' own lyric_text is the starting draft (same fallback the
      // Director page uses).
      setOriginalLyrics(
        String(lt.original_lyrics || "")
          || (lt.timeline?.lines ?? []).map((l) => l.lyric_text).filter(Boolean).join("\n"),
      );
    } catch { /* the audit is optional — the timeline must load without it */ }
  }, [boardId]);

  const handleSaveLyrics = useCallback(async (lyrics: string) => {
    if (!boardId) return;
    setAuditBusy(true);
    try {
      const saved = await saveOriginalLyrics(boardId, lyrics);
      setOriginalLyrics(saved.originalLyrics ?? lyrics);
      // The saved text is the authoritative source for the NEXT analysis;
      // re-read so any stored comparison refreshes.
      await refreshAudit();
      onNotify("Original lyrics saved — they are the authoritative source for the next analysis.");
    } catch (e) {
      onNotify(e instanceof Error ? e.message : "Saving the original lyrics failed.");
    } finally {
      setAuditBusy(false);
    }
  }, [boardId, refreshAudit, onNotify]);

  // ----- load ---------------------------------------------------------------
  const refresh = useCallback(async () => {
    if (!boardId) return;
    setLoading(true);
    try {
      const res = await getAVTimeline(boardId);
      setTimeline(res.timeline);
      setHasAudio(res.has_audio || audioUploaded);
      setAudioUrl(res.audio_url);
      setAudioFileName(res.audio_file_name);
    } catch (e) {
      onNotify(e instanceof Error ? e.message : "Synchronized timeline could not be loaded.");
    } finally {
      setLoading(false);
      setLoaded(true);
    }
    void refreshAudit();
  }, [boardId, audioUploaded, onNotify, refreshAudit]);

  useEffect(() => {
    setLoaded(false);
    setTimeline(null);
    autoFitDoneRef.current = false;
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boardId]);

  // Audio upload finished in the parent — re-read (the parent measured the
  // duration; the server route is the truth for the URL).
  useEffect(() => {
    if (audioUploaded && !audioUrl) void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioUploaded]);

  // ----- derived ------------------------------------------------------------
  const clock = timeline?.clock ?? null;
  const frameRate = clock?.frameRate || 30;
  const totalDuration = clock?.audioDurationSec || audioDuration || 1;
  const contentWidth = Math.max(320, Math.ceil(totalDuration * zoom));

  // Zoom that fits the whole timeline into the visible editor width (the Fit
  // button). The minimum is deliberately low: a several-minute song must be
  // able to fit in view, so the fit is never clamped away.
  const fitZoom = useCallback(() => {
    const el = scrollRef.current;
    const usable = Math.max(120, (el?.clientWidth || 1200) - LABEL_WIDTH - 24);
    return Math.max(0.5, Math.min(160, usable / Math.max(0.5, totalDuration)));
  }, [totalDuration]);

  // Default the view to Fit: the first time the editor becomes MEASURABLE,
  // size the zoom so the full duration is visible. The Director keeps this
  // panel mounted-but-hidden (`hidden={tab !== "av"}`), so the scroll area can
  // have clientWidth 0 when the timeline first arrives — a ResizeObserver
  // catches the moment the tab is actually shown. Once per board: later
  // refreshes (e.g. audio re-read) never override the user's zoom.
  useEffect(() => {
    const el = scrollRef.current;
    if (!timeline || !el || autoFitDoneRef.current) return;
    const fit = () => {
      if (autoFitDoneRef.current || el.clientWidth <= 0) return;
      autoFitDoneRef.current = true;
      setZoom(fitZoom());
    };
    fit(); // already visible (mount, generate, …) — the observer would never fire
    if (autoFitDoneRef.current) return;
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [timeline, fitZoom]);
  const sortedTracks = useMemo<AVTimelineTrack[]>(
    () => (timeline ? [...timeline.tracks].sort((a, b) => a.index - b.index) : []),
    [timeline],
  );
  const eventsByTrack = useMemo(() => {
    const map = new Map<string, AVTimelineEvent[]>();
    for (const event of timeline?.events ?? []) {
      const list = map.get(event.trackId) ?? [];
      list.push(event);
      map.set(event.trackId, list);
    }
    for (const list of map.values()) list.sort((a, b) => a.startSec - b.startSec);
    return map;
  }, [timeline]);
  const segmentIndex = useMemo(() => buildAVSegmentIndex(timeline), [timeline]);
  const validation = timeline?.validation ?? null;
  const errorEventIds = useMemo(
    () => new Set(
      (validation?.errors ?? [])
        .map((issue) => issue.eventId)
        .filter((id): id is string => Boolean(id)),
    ),
    [validation],
  );
  const warningIds = useMemo(() => validation?.warnings.map((w) => w.id) ?? [], [validation]);
  const warningIdKey = warningIds.join("|");
  const selectedEvent = useMemo(
    () => timeline?.events.find((e) => e.id === selectedId) ?? null,
    [timeline, selectedId],
  );
  const selectedTrack = useMemo(
    () => sortedTracks.find((t) => t.id === selectedEvent?.trackId) ?? null,
    [sortedTracks, selectedEvent?.trackId],
  );
  const selectionLocked = useMemo(
    () => multiSelected.some((id) => {
      const event = timeline?.events.find((e) => e.id === id);
      return Boolean(
        event?.locked || sortedTracks.find((t) => t.id === event?.trackId)?.locked,
      );
    }),
    [multiSelected, timeline, sortedTracks],
  );

  useEffect(() => {
    const serverAcks = timeline?.approval.acknowledgedWarningIds ?? [];
    const currentWarningIds = warningIdKey ? warningIdKey.split("|") : [];
    setAckIds((prev) =>
      Array.from(new Set([...prev, ...serverAcks])).filter((id) => currentWarningIds.includes(id)),
    );
  }, [timeline?.id, timeline?.approval.acknowledgedWarningIds, warningIdKey]);

  useEffect(() => () => {
    if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
  }, []);

  useEffect(() => {
    if (!selectedEvent) {
      setDraftLabel("");
      setDraftDescription("");
      setDraftStart("0");
      setDraftEnd("0");
      return;
    }
    setDraftLabel(selectedEvent.label);
    setDraftDescription(selectedEvent.description);
    setDraftStart(String(selectedEvent.startSec));
    setDraftEnd(String(selectedEvent.endSec));
  }, [selectedEvent?.id, selectedEvent?.startSec, selectedEvent?.endSec, selectedEvent?.label, selectedEvent?.description]);

  // ----- change plumbing (ported runChange / undo / redo) --------------------
  const pushHistory = (snapshot: AVTimeline) => {
    undoStack.current.push(snapshot);
    if (undoStack.current.length > 40) undoStack.current.shift();
    redoStack.current = [];
    setHistoryTick((v) => v + 1);
  };

  const applyTimeline = (next: AVTimeline | null | undefined) => {
    if (next) setTimeline(next);
  };

  const runChange = async (
    key: string,
    fn: () => Promise<AVTimeline>,
    successText: string,
    withHistory = true,
  ) => {
    if (!timeline) return null;
    const before = withHistory ? structuredClone(timeline) : null;
    setBusy(key);
    try {
      const next = await fn();
      if (before) pushHistory(before);
      applyTimeline(next);
      onNotify(successText);
      return next;
    } catch (err) {
      onNotify(err instanceof Error ? err.message : `${key} failed.`);
      return null;
    } finally {
      setBusy(null);
    }
  };

  const handleGenerate = async (unlock = false) => {
    setBusy("generate");
    setGenMessage("Reading the master audio clock and analyzed lyrics…");
    try {
      const res = await generateAVTimeline(boardId, unlock ? { unlock: true } : {});
      undoStack.current = [];
      redoStack.current = [];
      applyTimeline(res.timeline);
      setAckIds([]);
      onNotify(`Synchronized timeline ready — ${res.events} events across ${res.tracks} tracks.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Timeline generation failed.");
    } finally {
      setBusy(null);
      setGenMessage(null);
    }
  };

  const editEvent = async (eventId: string, patch: Parameters<typeof updateAVEvent>[2]) =>
    runChange(
      `edit-${eventId}`,
      async () => (await updateAVEvent(boardId, eventId, patch)).timeline,
      "Event updated and timeline revalidated.",
    );

  const handleUndo = async () => {
    const snapshot = undoStack.current.pop();
    if (!snapshot || !timeline) return;
    redoStack.current.push(structuredClone(timeline));
    setBusy("undo");
    try {
      const next = (await replaceAVTimeline(boardId, snapshot)).timeline;
      applyTimeline(next);
      setHistoryTick((v) => v + 1);
      onNotify("Undid timeline edit.");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Undo failed.");
    } finally {
      setBusy(null);
    }
  };

  const handleRedo = async () => {
    const snapshot = redoStack.current.pop();
    if (!snapshot || !timeline) return;
    undoStack.current.push(structuredClone(timeline));
    setBusy("redo");
    try {
      const next = (await replaceAVTimeline(boardId, snapshot)).timeline;
      applyTimeline(next);
      setHistoryTick((v) => v + 1);
      onNotify("Redid timeline edit.");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Redo failed.");
    } finally {
      setBusy(null);
    }
  };

  const handleTrackFlag = async (trackId: string, patch: { visible?: boolean; locked?: boolean }) => {
    const wasApproved = timeline?.approval.status === "approved";
    return runChange(
      `track-${trackId}`,
      async () => (await updateAVTrack(boardId, trackId, patch)).timeline,
      wasApproved
        ? "Track flags changed — approved package archived and approval reset."
        : "Track flags updated.",
    );
  };

  const handleGate = async (gateId: string, approved: boolean) => {
    const wasApproved = timeline?.approval.status === "approved";
    return runChange(
      `gate-${gateId}`,
      async () => (await setAVGate(boardId, gateId, approved)).timeline,
      wasApproved
        ? "Approval gate changed — approved package archived and approval reset."
        : approved
          ? "Approval gate checked."
          : "Approval gate unchecked.",
      false,
    );
  };

  const handleApprove = async () => {
    if (!timeline) return;
    const approvedGateIds = timeline.approval.gates.filter((g) => g.approved).map((g) => g.id);
    setBusy("approve");
    try {
      const res = await approveAVTimelineApi(boardId, { approvedGateIds, acknowledgedWarningIds: ackIds });
      applyTimeline(res.timeline);
      onNotify(`Master timeline approved — immutable v${res.timeline.version} handoff package frozen.`);
      onApproved?.();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Approval failed.");
    } finally {
      setBusy(null);
    }
  };

  const handleValidate = async () =>
    runChange(
      "validate",
      async () => (await validateAVTimelineApi(boardId)).timeline,
      "Master timeline validation refreshed.",
      false,
    );

  const handleSplit = async () => {
    if (!selectedEvent) return;
    const inside =
      currentTime > selectedEvent.startSec + 1 / frameRate &&
      currentTime < selectedEvent.endSec - 1 / frameRate;
    const splitSec = inside ? currentTime : (selectedEvent.startSec + selectedEvent.endSec) / 2;
    await runChange(
      "split",
      async () => (await splitAVEvent(boardId, selectedEvent.id, splitSec)).timeline,
      `Event split at ${formatFrameTimecode(splitSec, frameRate)}.`,
    );
    setSelectedId(null);
  };

  const handleMerge = async () => {
    if (multiSelected.length < 2 || selectionLocked) return;
    await runChange(
      "merge",
      async () => (await mergeAVEvents(boardId, multiSelected)).timeline,
      `${multiSelected.length} events merged.`,
    );
    setMultiSelected([]);
    setSelectedId(null);
  };

  const handleDelete = async () => {
    const ids = multiSelected.length > 1 ? [...multiSelected] : selectedEvent ? [selectedEvent.id] : [];
    if (!ids.length) return;
    const wasApproved = timeline?.approval.status === "approved";
    const result = await runChange(
      "delete",
      async () => (await deleteAVEvents(boardId, ids)).timeline,
      wasApproved
        ? `${ids.length} segment${ids.length > 1 ? "s" : ""} deleted — approved package archived and approval reset.`
        : `${ids.length} segment${ids.length > 1 ? "s" : ""} deleted and timeline revalidated.`,
    );
    if (result) {
      setSelectedId(null);
      setMultiSelected([]);
    }
  };

  // ----- audio --------------------------------------------------------------
  const seek = useCallback((sec: number) => {
    const a = audioRef.current;
    if (!a) return;
    try {
      a.currentTime = Math.max(0, Math.min(sec, Math.max(0, totalDuration)));
      setCurrentTime(a.currentTime);
    } catch { /* not loaded yet */ }
  }, [totalDuration]);

  const togglePlay = useCallback(() => {
    const a = audioRef.current;
    if (!a || !audioUrl) return;
    if (a.paused) void a.play().catch(() => setPlaying(false));
    else a.pause();
  }, [audioUrl]);

  const onTimeUpdate = useCallback(() => {
    const a = audioRef.current;
    if (a) setCurrentTime(a.currentTime);
  }, []);

  // ----- issue focus / selection / drag -------------------------------------
  const focusIssue = (issue: AVValidationIssue) => {
    if (!issue.eventId) return;
    const event = timeline?.events.find((e) => e.id === issue.eventId);
    if (!event) return;
    setSelectedId(event.id);
    setMultiSelected([]);
    seek(event.startSec);
    setFlashedEventId(event.id);
    if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => {
      setFlashedEventId(null);
      flashTimer.current = null;
    }, 1800);
    if (scrollRef.current) {
      scrollRef.current.scrollLeft = Math.max(0, event.startSec * zoom - 120);
    }
  };

  const issueSegment = (issue: AVValidationIssue) => ({
    segmentNumber: issue.segmentNumber ?? (issue.eventId ? segmentIndex.get(issue.eventId) : undefined),
    track: issue.trackId ? sortedTracks.find((t) => t.id === issue.trackId) ?? null : null,
  });

  const selectEvent = (event: AVTimelineEvent, additive: boolean) => {
    if (additive) {
      setMultiSelected((prev) =>
        prev.includes(event.id) ? prev.filter((id) => id !== event.id) : [...prev, event.id],
      );
    } else {
      setMultiSelected([]);
    }
    setSelectedId(event.id);
  };

  const startDrag = (
    e: ReactPointerEvent<HTMLElement>,
    event: AVTimelineEvent,
    mode: DragMode,
  ) => {
    const trackLocked = sortedTracks.find((t) => t.id === event.trackId)?.locked;
    if (busy || event.locked || trackLocked) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      eventId: event.id,
      mode,
      startX: e.clientX,
      originalStart: event.startSec,
      originalEnd: event.endSec,
      current: { startSec: event.startSec, endSec: event.endSec },
      moved: false,
    };
    // The click handler performs the additive toggle; doing it here as well
    // would toggle Ctrl/Cmd+click selections twice.
    setSelectedId(event.id);
    if (!e.ctrlKey && !e.metaKey) setMultiSelected([]);
  };

  const moveDrag = (e: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const deltaSec = (e.clientX - drag.startX) / Math.max(1, zoom);
    if (Math.abs(e.clientX - drag.startX) > 2) drag.moved = true;
    let next: { startSec: number; endSec: number };
    if (drag.mode === "move") {
      next = { startSec: drag.originalStart + deltaSec, endSec: drag.originalEnd + deltaSec };
    } else if (drag.mode === "resize-start") {
      next = { startSec: drag.originalStart + deltaSec, endSec: drag.originalEnd };
    } else {
      next = { startSec: drag.originalStart, endSec: drag.originalEnd + deltaSec };
    }
    drag.current = clampRange(next.startSec, next.endSec, totalDuration, frameRate);
    setPreview({ id: drag.eventId, ...drag.current });
  };

  const endDrag = async (e: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    dragRef.current = null;
    setPreview(null);
    if (!drag.moved) return;
    await editEvent(drag.eventId, drag.current);
  };

  // ----- ruler --------------------------------------------------------------
  const tickInterval = zoom >= 30 ? 1 : zoom >= 14 ? 2 : zoom >= 7 ? 5 : zoom >= 3 ? 10 : zoom >= 1 ? 20 : 30;
  const ticks: number[] = [];
  for (let t = 0; t <= totalDuration + 0.001; t += tickInterval) ticks.push(Number(t.toFixed(3)));
  const gridStyle: CSSProperties = {
    backgroundImage: `repeating-linear-gradient(to right, rgba(255,255,255,0.055) 0, rgba(255,255,255,0.055) 1px, transparent 1px, transparent ${tickInterval * zoom}px)`,
  };

  const canGenerate = hasAudio && audioDuration > 0;
  const canUndo = undoStack.current.length > 0;
  const canRedo = redoStack.current.length > 0;
  void historyTick;

  const approved = timeline?.approval.status === "approved";

  // ----- step 1: no analyzed audio yet --------------------------------------
  if (!hasAudio) {
    return (
      <section className="card avt-shell" aria-label="Synchronized Audio Visual Timeline">
        <div className="card-body">
          <div className="row" style={{ marginBottom: 8, gap: 8, alignItems: "center" }}>
            <button
              className="ghost"
              disabled={audioBusy}
              onClick={() => {
                const input = document.createElement("input");
                input.type = "file";
                input.accept = ".wav,audio/wav,audio/mpeg,audio/mp3,audio/mp4,.mp3,.m4a";
                input.onchange = (e) => {
                  const file = (e.target as HTMLInputElement).files?.[0];
                  if (file) void onUploadAudio(file);
                };
                input.click();
              }}
            >
              {audioBusy ? "Uploading…" : "📁 Upload Audio"}
            </button>
            <span className="hint">
              WAV/MP3/M4A. The original uploaded audio is the ONLY authoritative clock.
            </span>
          </div>
          <p className="hint" style={{ margin: 0 }}>
            Step 1 — upload and analyze the master audio to unlock the synchronized audio-visual
            timeline (no lip-sync track: instrumental passages stay visually told).
          </p>
          {audioBusy && (
            <div className="avt-progress" style={{ marginTop: 10 }}>
              <div className="avt-progress-bar"><span style={{ width: `${Math.max(4, Math.min(99, audioProgressPct))}%` }} /></div>
              <span className="hint">Analyzing audio — {Math.max(4, Math.min(99, audioProgressPct))}%</span>
            </div>
          )}
        </div>
      </section>
    );
  }

  // ----- main view ----------------------------------------------------------
  return (
    <section className="card daw-shell avt-shell" aria-label="Synchronized Audio Visual Timeline">
      <header className="daw-head">
        <div className="daw-title-row">
          <h3><IconMusic size={14} /> Synchronized Audio-Visual Timeline</h3>
          <span className={`pill ${approved ? "done" : "pending"}`}>
            {approved ? "Approved · handoff package frozen" : "Pending approval"}
          </span>
          {loading && <Spinner size={12} />}
        </div>
        <p className="daw-sub">
          Single authoritative audio clock ({totalDuration.toFixed(1)}s @ {frameRate} fps)
          {" "}· {timeline ? timeline.events.length.toLocaleString() : "—"} synchronized events across {AV_TRACK_COUNT} tracks
          {timeline ? ` · v${timeline.version}` : ""}
        </p>
      </header>

      <div className="daw-toolbar">
        <div className="daw-tool-group">
          <button className="daw-btn daw-play" onClick={togglePlay} disabled={!audioUrl}
            title={playing ? "Pause the original audio" : "Play the original audio"} aria-label={playing ? "Pause" : "Play"}>
            {playing ? "❚❚" : "▶"}
          </button>
          <span className="daw-time" title="Current position on the authoritative audio clock">
            {formatFrameTimecode(currentTime, frameRate)}
          </span>
          <span className="daw-duration">/ {formatFrameTimecode(totalDuration, frameRate)}</span>
        </div>
        <div className="daw-tool-group daw-tool-right">
          <button className="daw-btn" onClick={handleUndo} disabled={!canUndo || busy != null} title="Undo last timeline edit">↶</button>
          <button className="daw-btn" onClick={handleRedo} disabled={!canRedo || busy != null} title="Redo timeline edit">↷</button>
          <button className="daw-btn" onClick={() => setZoom((z) => Math.max(0.5, Math.round((z - 4) * 10) / 10))} title="Zoom out">−</button>
          <button className="daw-btn" onClick={() => setZoom((z) => Math.min(160, Math.round((z + 4) * 10) / 10))} title="Zoom in">+</button>
          <button className="daw-btn daw-fit" onClick={() => setZoom(fitZoom())} title="Fit the whole timeline in view">Fit</button>
          <button className="daw-btn" onClick={() => void handleValidate()} disabled={!timeline || busy != null} title="Refresh the validation report">
            {busy === "validate" ? <Spinner size={11} /> : "🛡 Validate"}
          </button>
          <button className="daw-btn" onClick={() => void onAnalyzeAudio()} disabled={audioBusy} title="Re-run the WhisperX analysis on the uploaded audio">
            {audioBusy ? <Spinner size={11} /> : "🎧"} Analyze audio
          </button>
          <button
            className="daw-btn primary"
            onClick={() => void handleGenerate(false)}
            disabled={!canGenerate || busy != null}
            title={approved ? "Approved — send unlock to regenerate" : "Generate the synchronized timeline from the analyzed master audio"}
          >
            {busy === "generate" ? <Spinner size={11} /> : "✨"}
            {timeline ? "Regenerate Timeline" : "Generate Timeline"}
          </button>
        </div>
      </div>

      {audioUrl && (
        <audio
          ref={audioRef}
          preload="metadata"
          src={audioUrl}
          onTimeUpdate={onTimeUpdate}
          onSeeked={onTimeUpdate}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => { setPlaying(false); setCurrentTime(totalDuration); }}
        />
      )}

      {genMessage && busy === "generate" && (
        <div className="avt-progress" style={{ margin: "8px 0" }}>
          <div className="avt-progress-bar indeterminate"><span /></div>
          <span className="hint">{genMessage} The AI Director refines the plan in validated batches — this can take a minute.</span>
        </div>
      )}

      {!timeline ? (
        <div className="avt-empty">
          <IconMusic size={22} />
          <p>No synchronized timeline generated yet.</p>
          <p className="hint">
            {canGenerate
              ? "Generate the track plan from the analyzed master audio (Step 2)."
              : "Upload and analyze the master audio first."}
          </p>
          <button className="primary" onClick={() => void handleGenerate(false)} disabled={!canGenerate || busy != null}>
            {busy === "generate" ? <Spinner size={12} /> : "✨ Generate Master Timeline"}
          </button>
        </div>
      ) : (
        <>
          {/* Status + stats */}
          <div className="avt-stats">
            {[
              ["Status", (timeline.status || "").replace(/_/g, " ")],
              ["Version", `v${timeline.version}`],
              ["Events", String(timeline.events.length)],
              ["Tracks", String(timeline.tracks.length)],
              ["Master clock", `${totalDuration.toFixed(2)}s · ${frameRate}fps`],
              ["BPM / beats", `${clock?.bpm ?? 0} · ${clock?.totalBeats ?? 0}`],
            ].map(([label, value]) => (
              <div key={label} className="avt-stat">
                <span className="avt-stat-label">{label}</span>
                <span className="avt-stat-value">{value}</span>
              </div>
            ))}
          </div>

          <div className="avt-meta-line">
            <span>Engine: <b>{timeline.generation.engineMode}</b></span>
            <span>Model: <b>{timeline.generation.modelUsed}</b></span>
            <span>Sample rate: <b>{clock?.sampleRateHz ?? 0} Hz</b></span>
            <span>Approval: <b className={approved ? "avt-ok" : "avt-warn"}>{timeline.approval.status}</b></span>
            {timeline.approval.downstreamOutdated && <span className="avt-warn">Downstream stages outdated</span>}
            {audioFileName && <span>Audio: <b>{audioFileName}</b></span>}
          </div>

          {/* Timeline editor */}
          <div className="avt-editor">
            <div className="avt-editor-head">
              <span>Playhead {formatFrameTimecode(currentTime, frameRate)}</span>
              <span className="hint">
                Segments numbered 1–N per track · red = validation error · drag to move · drag edges to
                resize · Ctrl/Cmd+click to multi-select · select to delete
              </span>
            </div>
            <div ref={scrollRef} className="avt-scroll">
              <div style={{ width: LABEL_WIDTH + contentWidth, position: "relative" }}>
                {/* Ruler */}
                <div className="avt-ruler-row" style={{ height: RULER_HEIGHT }}>
                  <div className="avt-corner" style={{ width: LABEL_WIDTH }}>Track / events</div>
                  <div
                    className="avt-ruler"
                    style={{ width: contentWidth, ...gridStyle }}
                    onClick={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      seek(Number(((e.clientX - rect.left) / Math.max(1, zoom)).toFixed(3)));
                    }}
                  >
                    {ticks.map((tick) => (
                      <div
                        key={tick}
                        className="avt-tick"
                        style={{ left: tick * zoom }}
                      >
                        {formatFrameTimecode(tick, frameRate)}
                      </div>
                    ))}
                  </div>
                </div>

                {/* Tracks */}
                {sortedTracks.map((track) => {
                  const events = eventsByTrack.get(track.id) ?? [];
                  return (
                    <div key={track.id} className="avt-track-row" style={{ height: ROW_HEIGHT }}>
                      <div
                        className="avt-track-label"
                        style={{ width: LABEL_WIDTH, opacity: track.visible ? 1 : 0.45 }}
                        onClick={() => void handleTrackFlag(track.id, { visible: !track.visible })}
                        title="Click to show/hide track"
                      >
                        <span className="avt-track-color" style={{ backgroundColor: track.color }} />
                        <span className={`avt-track-name${track.visible ? "" : " off"}`}>
                          {String(track.index).padStart(2, "0")}. {track.name}
                        </span>
                        <span className="avt-track-count">{events.length}</span>
                        <button
                          type="button"
                          className="avt-track-lock"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleTrackFlag(track.id, { locked: !track.locked });
                          }}
                          title={track.locked ? "Unlock track events" : "Lock track events"}
                        >
                          {track.locked ? "LOCK" : "unlock"}
                        </button>
                      </div>
                      <div
                        className={`avt-lane${track.visible ? "" : " dim"}`}
                        style={{ width: contentWidth, ...gridStyle }}
                        onClick={() => { setSelectedId(null); setMultiSelected([]); }}
                      >
                        {events.map((event) => {
                          const shown = preview?.id === event.id ? preview : event;
                          const left = shown.startSec * zoom;
                          const width = Math.max(3, (shown.endSec - shown.startSec) * zoom);
                          const isSelected = selectedId === event.id || multiSelected.includes(event.id);
                          const segmentLabel = formatAVSegmentNumber(segmentIndex.get(event.id));
                          const hasError = errorEventIds.has(event.id);
                          return (
                            <div
                              key={event.id}
                              className={`avt-event${flashedEventId === event.id ? " flash" : isSelected ? " selected" : hasError ? " error" : ""}`}
                              onPointerDown={(e) => startDrag(e, event, "move")}
                              onPointerMove={moveDrag}
                              onPointerUp={(e) => void endDrag(e)}
                              onClick={(e) => { e.stopPropagation(); selectEvent(event, e.ctrlKey || e.metaKey); }}
                              title={`${hasError ? "ERROR — " : ""}${segmentLabel} · ${event.label}\n${formatFrameTimecode(shown.startSec, frameRate)} → ${formatFrameTimecode(shown.endSec, frameRate)}\n${event.description}`}
                              style={{
                                left,
                                width,
                                backgroundColor: hasError ? "#C62828" : `${track.color}33`,
                                borderColor: hasError ? "#FF8A80" : track.color,
                                cursor: event.locked || track.locked ? "not-allowed" : "grab",
                              }}
                            >
                              {width > 18 && <span className="avt-event-seg">{segmentLabel}</span>}
                              {width > 42 && <span className="avt-event-label">{event.label}</span>}
                              {width > 9 && (
                                <span
                                  className="avt-resize avt-resize-start"
                                  onPointerDown={(e) => startDrag(e, event, "resize-start")}
                                  onPointerMove={moveDrag}
                                  onPointerUp={(e) => void endDrag(e)}
                                />
                              )}
                              {width > 9 && (
                                <span
                                  className="avt-resize avt-resize-end"
                                  onPointerDown={(e) => startDrag(e, event, "resize-end")}
                                  onPointerMove={moveDrag}
                                  onPointerUp={(e) => void endDrag(e)}
                                />
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}

                {/* Playhead overlay */}
                <div
                  className="avt-playhead"
                  style={{
                    left: LABEL_WIDTH + currentTime * zoom,
                    height: RULER_HEIGHT + sortedTracks.length * ROW_HEIGHT,
                  }}
                >
                  <span className="avt-playhead-cap" />
                </div>
              </div>
            </div>
          </div>

          {/* Event inspector + editing */}
          <div className="avt-grid-2">
            <div className="avt-panel">
              <div className="avt-panel-head">
                <strong>Event Inspector</strong>
                {multiSelected.length > 1 && <span className="hint">{multiSelected.length} events selected</span>}
                {selectedEvent && (
                  <span className="hint">
                    {formatAVSegmentNumber(segmentIndex.get(selectedEvent.id))} of{" "}
                    {eventsByTrack.get(selectedEvent.trackId)?.length ?? 0} on this track
                    {selectedTrack ? ` · ${selectedTrack.index} ${selectedTrack.name}` : ""}
                  </span>
                )}
              </div>
              {!selectedEvent ? (
                <p className="hint">Select an event on any track to inspect and edit its timing and instructions.</p>
              ) : (
                <>
                  <div className="avt-form-row">
                    <label>
                      <span>Label</span>
                      <input value={draftLabel} onChange={(e) => setDraftLabel(e.target.value)} />
                    </label>
                    <label>
                      <span>Event type</span>
                      <input value={selectedEvent.eventType} readOnly />
                    </label>
                  </div>
                  <label className="avt-form-block">
                    <span>Production instruction / description</span>
                    <textarea value={draftDescription} onChange={(e) => setDraftDescription(e.target.value)} rows={3} />
                  </label>
                  <div className="avt-form-row avt-form-row-4">
                    <label>
                      <span>Start sec</span>
                      <input type="number" step="0.001" value={draftStart} onChange={(e) => setDraftStart(e.target.value)} />
                    </label>
                    <label>
                      <span>End sec</span>
                      <input type="number" step="0.001" value={draftEnd} onChange={(e) => setDraftEnd(e.target.value)} />
                    </label>
                    <div className="avt-stat">
                      <span className="avt-stat-label">Frame range</span>
                      <span className="avt-stat-value">{selectedEvent.startFrame}–{selectedEvent.endFrame}</span>
                    </div>
                    <div className="avt-stat">
                      <span className="avt-stat-label">Confidence</span>
                      <span className="avt-stat-value">
                        {selectedEvent.confidence.toFixed(2)}{selectedEvent.estimated ? " · estimated" : ""}
                      </span>
                    </div>
                  </div>
                  <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                    <button
                      className="ghost"
                      disabled={busy != null || selectedEvent.locked || Boolean(selectedTrack?.locked)}
                      onClick={() => void editEvent(selectedEvent.id, {
                        label: draftLabel,
                        description: draftDescription,
                        startSec: Number(draftStart),
                        endSec: Number(draftEnd),
                      })}
                    >
                      Save event
                    </button>
                    <button
                      className="ghost"
                      disabled={busy != null || selectedEvent.locked || Boolean(selectedTrack?.locked)}
                      onClick={() => void handleSplit()}
                      title="Split at the playhead (or the event midpoint when the playhead is outside)"
                    >
                      ✂ Split at playhead
                    </button>
                    <button
                      className="ghost"
                      disabled={busy != null || multiSelected.length < 2 || selectionLocked}
                      onClick={() => void handleMerge()}
                    >
                      ⇔ Merge selected
                    </button>
                    <button
                      className="ghost avt-danger"
                      disabled={
                        busy != null ||
                        (multiSelected.length > 1
                          ? selectionLocked
                          : !selectedEvent || selectedEvent.locked || Boolean(selectedTrack?.locked))
                      }
                      onClick={() => void handleDelete()}
                      title="Delete this segment (or all selected segments) and revalidate the timeline"
                    >
                      🗑 {multiSelected.length > 1 ? `Delete ${multiSelected.length} segments` : "Delete segment"}
                    </button>
                    <button className="ghost" onClick={() => seek(selectedEvent.startSec)}>⏱ Seek</button>
                  </div>
                  <details className="avt-details">
                    <summary>Full event payload</summary>
                    <pre>{JSON.stringify(selectedEvent.payload, null, 2)}</pre>
                  </details>
                </>
              )}
            </div>

            <div className="avt-panel">
              <div className="avt-panel-head">
                <strong>Validation Panel</strong>
              </div>
              <p className="hint">Click any issue to highlight and jump to its segment.</p>
              <div className="avt-issue-pills">
                <span className="avt-pill err">{validation?.errors.length ?? 0} errors</span>
                <span className="avt-pill warn">{validation?.warnings.length ?? 0} warnings</span>
                <span className="avt-pill ok">{validation?.info.length ?? 0} info</span>
                <span className="avt-pill">{validation?.checkedCount ?? 0} checked</span>
              </div>
              <div className="avt-issue-list">
                {(validation?.errors ?? []).concat(validation?.warnings ?? [], validation?.info ?? []).slice(0, 20).map((issue) => {
                  const { segmentNumber, track } = issueSegment(issue);
                  const canFocus = Boolean(issue.eventId && timeline.events.some((e) => e.id === issue.eventId));
                  return (
                    <div
                      key={issue.id}
                      role={canFocus ? "button" : undefined}
                      tabIndex={canFocus ? 0 : undefined}
                      onClick={canFocus ? () => focusIssue(issue) : undefined}
                      onKeyDown={
                        canFocus
                          ? (e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                focusIssue(issue);
                              }
                            }
                          : undefined
                      }
                      title={canFocus ? "Click to highlight and navigate to this segment" : undefined}
                      className={`avt-issue${canFocus ? " focusable" : ""}`}
                    >
                      <div className="avt-issue-row">
                        <div className="avt-issue-main">
                          {segmentNumber && (
                            <button
                              type="button"
                              className={`avt-seg-chip ${issue.severity === "error" ? "err" : "warn"}`}
                              onClick={(e) => { e.stopPropagation(); focusIssue(issue); }}
                              title="Select and seek to this segment"
                            >
                              {formatAVSegmentNumber(segmentNumber)}
                              {track ? ` · ${track.index} ${track.name}` : ""}
                            </button>
                          )}
                          <div className="avt-issue-message">{issue.message}</div>
                          {issue.suggestion && <div className="hint">{issue.suggestion}</div>}
                        </div>
                        {issue.severity === "warning" && (
                          <input
                            type="checkbox"
                            checked={ackIds.includes(issue.id)}
                            onChange={(e) =>
                              setAckIds((prev) =>
                                e.target.checked ? [...prev, issue.id] : prev.filter((id) => id !== issue.id),
                              )
                            }
                            title="Acknowledge warning for approval"
                            onClick={(e) => e.stopPropagation()}
                          />
                        )}
                      </div>
                    </div>
                  );
                })}
                {!validation && <p className="hint">No validation report yet.</p>}
              </div>
              {warningIds.length > 0 && (
                <button type="button" className="ghost avt-ack-all" onClick={() => setAckIds(warningIds)}>
                  Acknowledge all warnings
                </button>
              )}
            </div>
          </div>

          {/* Approval + export */}
          <div className="avt-grid-2">
            <div className="avt-panel">
              <div className="avt-panel-head"><strong>Approval Gate</strong></div>
              <div className="avt-gates">
                {timeline.approval.gates.map((gate) => (
                  <label key={gate.id} className="avt-gate">
                    <input
                      type="checkbox"
                      checked={gate.approved}
                      disabled={busy != null}
                      onChange={(e) => void handleGate(gate.id, e.target.checked)}
                    />
                    {gate.label}
                  </label>
                ))}
              </div>
              <div className="row" style={{ gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <button
                  className="primary"
                  disabled={busy != null || approved}
                  onClick={() => void handleApprove()}
                  title="Freeze the immutable handoff package — approval also hands the approved timing to the storyboard"
                >
                  {busy === "approve" ? <Spinner size={12} /> : "🛡"}
                  {approved ? "Approved & Frozen" : "Approve & Freeze Package"}
                </button>
                <span className="hint">
                  {approved
                    ? `Approved at ${timeline.approval.approvedAt ?? ""}`
                    : "All gates and warnings must be cleared before approval."}
                </span>
              </div>
            </div>

            <div className="avt-panel">
              <div className="avt-panel-head"><strong>Production Handoff Package</strong></div>
              <p className="hint">
                Exports the versioned Sections A–F contract: project metadata, audio analysis, story
                intelligence, production direction, generation requirements and validation.
              </p>
              <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                {EXPORT_FORMATS.map((item) => (
                  <a
                    key={item.format}
                    className="ghost avt-export-link"
                    href={avExportUrl(boardId, item.format)}
                    download
                  >
                    ⬇ {item.label}
                  </a>
                ))}
              </div>
              <div className="hint" style={{ wordBreak: "break-all" }}>
                Stable JSON name: production_{timeline.productionId}_master_av_timeline_v1.json
              </div>
              {timeline.versions.length > 0 && (
                <div className="hint">
                  Frozen versions: {timeline.versions.map((v) => `v${v.version}`).join(", ")}
                </div>
              )}
            </div>
          </div>

          {/* Time-Aligned Lyrics & Discrepancy Audit — the aligned lyric lines of the
              SAME WhisperX analysis; ASR deviations are flagged, originals preserved. */}
          {(audioUrl || auditLines.length > 0) && (
            <div className="avt-audit-collapse">
              <button
                type="button"
                className="ghost avt-audit-collapse-btn"
                onClick={() => setAuditOpen((v) => !v)}
                aria-expanded={auditOpen}
              >
                {auditOpen ? "▾" : "▸"} Time-Aligned Lyrics &amp; Discrepancy Audit
              </button>
              {auditOpen && (
                <LyricDiscrepancyAudit
                  lines={auditLines}
                  duration={totalDuration}
                  onSeek={seek}
                  originalLyrics={originalLyrics}
                  onSaveLyrics={handleSaveLyrics}
                  busy={auditBusy}
                  sourceMethod={auditSource}
                />
              )}
            </div>
          )}

          {approved && (
            <p className="hint" style={{ marginTop: 8 }}>
              The approved timing now drives the storyboard — open <b>Generate Scenes</b> to plan ON
              these approved windows.
            </p>
          )}
        </>
      )}
    </section>
  );
}

export default SynchronizedAVTimeline;
