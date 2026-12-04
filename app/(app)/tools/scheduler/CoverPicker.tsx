"use client";

/**
 * Video cover picker for the scheduler (#505), modelled on how TikTok,
 * Instagram and YouTube Studio do it:
 *   - the cover is always shown as a picture, never as a timestamp;
 *   - frames are chosen on a filmstrip in a dedicated editor with Cancel/Save;
 *   - uploading an image sits next to frame-picking as an equal choice;
 *   - per-platform previews show which cover each platform will really use
 *     (TikTok's API takes frames only) and roughly how it is cropped.
 *
 * Desktop shows YouTube-style tiles (Auto / frame / image) inline; mobile
 * shows one thumbnail that opens the same editor full screen.
 *
 * Frames are drawn from one hidden <video> per picker onto canvases. Drawing
 * a cross-origin video without CORS still displays (the canvas is only
 * "tainted" for reading back), so signed storage URLs work without any
 * bucket CORS change. Data stays as before: cover_timestamp_ms +
 * cover_image_path; this file is UI only.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Film, ImagePlus, Plus } from "lucide-react";
import { useCurrentUser } from "@/lib/auth-context";
import { useAuthModal } from "@/components/auth/AuthModalProvider";
import { COVER_IMAGE_MAX_BYTES } from "@/lib/youtube-thumbnail-pure";
import {
  coverSelection,
  filmstripTimes,
  fmtCoverTime,
  frameMsAtFraction,
  platformCoverSource,
  platformPreviewShape,
  type CoverFormat,
  type CoverPlatform,
} from "@/lib/cover-preview-pure";

export type CoverImage = { path: string; previewUrl: string };

/** Resolves a frame canvas, null when it couldn't be drawn, undefined while the video isn't loaded yet. */
type GetFrame = (ms: number) => Promise<HTMLCanvasElement | null | undefined>;

const PLATFORM_ORDER: CoverPlatform[] = ["tiktok", "instagram", "youtube"];
const PLATFORM_LABEL: Record<CoverPlatform, string> = {
  tiktok: "TikTok",
  instagram: "Instagram",
  youtube: "YouTube",
};
const FILMSTRIP_FRAMES = 8;

/** TikTok keeps the first frame on "Only me" posts whatever cover is sent (#511). */
const TIKTOK_SELF_ONLY_NOTE =
  "TikTok only uses your chosen cover on posts others can see. With \u201cOnly me\u201d it shows the first frame.";

// ─── Frame grabbing ─────────────────────────────────────────────────────────

function waitForEvent(v: HTMLVideoElement, event: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      v.removeEventListener(event, onEvent);
      v.removeEventListener("error", onError);
      resolve(ok);
    };
    const onEvent = () => finish(true);
    const onError = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    v.addEventListener(event, onEvent);
    v.addEventListener("error", onError);
  });
}

async function seekAndDraw(v: HTMLVideoElement, sec: number): Promise<HTMLCanvasElement | null> {
  if (v.readyState < 1 && !(await waitForEvent(v, "loadedmetadata", 15_000))) return null;
  const duration = Number.isFinite(v.duration) ? v.duration : 0;
  let t = Math.min(Math.max(0, sec), Math.max(0, duration - 0.05));
  // Setting currentTime to its current value fires no "seeked" event.
  if (Math.abs(v.currentTime - t) < 0.001) {
    if (v.readyState >= 2) return draw(v);
    t += 0.001;
  }
  const seeked = waitForEvent(v, "seeked", 10_000);
  v.currentTime = t;
  if (!(await seeked)) return null;
  return draw(v);
}

function draw(v: HTMLVideoElement): HTMLCanvasElement | null {
  const w = v.videoWidth;
  const h = v.videoHeight;
  if (!w || !h) return null;
  const scale = Math.min(1, 540 / Math.max(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function useFrameGrabber(src: string): { getFrame: GetFrame; durationSec: number | null } {
  const [meta, setMeta] = useState<{ src: string; duration: number } | null>(null);
  const stateRef = useRef<{
    video: HTMLVideoElement;
    cache: Map<number, Promise<HTMLCanvasElement | null>>;
    chain: Promise<unknown>;
  } | null>(null);

  useEffect(() => {
    const v = document.createElement("video");
    v.muted = true;
    v.playsInline = true;
    v.setAttribute("playsinline", "");
    v.setAttribute("aria-hidden", "true");
    v.preload = "auto";
    Object.assign(v.style, {
      position: "fixed",
      left: "-9999px",
      top: "0",
      width: "2px",
      height: "2px",
      opacity: "0",
      pointerEvents: "none",
    });
    document.body.appendChild(v);
    stateRef.current = { video: v, cache: new Map(), chain: Promise.resolve() };
    const onMeta = () => setMeta({ src, duration: Number.isFinite(v.duration) ? v.duration : 0 });
    v.addEventListener("loadedmetadata", onMeta);
    v.src = src;
    return () => {
      v.removeEventListener("loadedmetadata", onMeta);
      stateRef.current = null;
      v.removeAttribute("src");
      v.load();
      v.remove();
    };
  }, [src]);

  const ready = meta?.src === src;
  const getFrame = useCallback<GetFrame>(
    (ms) => {
      const s = stateRef.current;
      if (!s || !ready) return Promise.resolve(undefined);
      const key = Math.round(ms / 100) * 100;
      const hit = s.cache.get(key);
      if (hit) return hit;
      // One seek at a time on the shared video.
      const p = s.chain.then(() => seekAndDraw(s.video, key / 1000));
      s.chain = p.catch(() => null);
      s.cache.set(key, p);
      void p.then((c) => {
        if (!c) s.cache.delete(key);
      });
      return p;
    },
    // src too: a new video must hand out a new function so frames redraw.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ready, src],
  );

  return { getFrame, durationSec: ready ? meta.duration : null };
}

/** Callers key this by `ms` so a new frame remounts it (load state is never reset in an effect). */
function FrameCanvas({ getFrame, ms, className = "" }: { getFrame: GetFrame; ms: number; className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");

  useEffect(() => {
    let cancelled = false;
    void getFrame(ms).then((frame) => {
      if (cancelled || frame === undefined) return;
      const c = ref.current;
      if (!frame || !c) {
        setState("failed");
        return;
      }
      c.width = frame.width;
      c.height = frame.height;
      c.getContext("2d")?.drawImage(frame, 0, 0);
      setState("ready");
    });
    return () => {
      cancelled = true;
    };
  }, [getFrame, ms]);

  return (
    <div className={`relative overflow-hidden bg-white/5 ${className}`}>
      {state !== "ready" && (
        <div
          className={`absolute inset-0 flex items-center justify-center ${state === "loading" ? "animate-pulse bg-white/10" : ""}`}
        >
          {state === "failed" && <Film className="h-4 w-4 text-text-disabled" aria-hidden />}
        </div>
      )}
      <canvas ref={ref} className="block h-full w-full object-cover" aria-hidden />
    </div>
  );
}

// ─── Image upload ───────────────────────────────────────────────────────────

function useCoverImageUpload(uploadImage: (file: File) => Promise<string>, onUploaded: (img: CoverImage) => void) {
  const { status } = useCurrentUser();
  const { openSignInModal } = useAuthModal();
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const open = () => {
    if (status !== "authenticated") {
      openSignInModal();
      return;
    }
    inputRef.current?.click();
  };

  const handle = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    if (!["image/jpeg", "image/png"].includes(file.type)) {
      setError("Use a JPEG or PNG image.");
      return;
    }
    if (file.size > COVER_IMAGE_MAX_BYTES) {
      setError("Cover image must be 2MB or smaller.");
      return;
    }
    setUploading(true);
    try {
      const path = await uploadImage(file);
      onUploaded({ path, previewUrl: URL.createObjectURL(file) });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed.");
    } finally {
      setUploading(false);
    }
  };

  const input = (
    <input
      ref={inputRef}
      type="file"
      accept="image/jpeg,image/png"
      className="hidden"
      aria-label="Cover image file"
      onChange={(e) => {
        void handle(e.target.files?.[0]);
        e.target.value = "";
      }}
    />
  );

  return { open, uploading, error, input };
}

function CoverImg({ image, className = "" }: { image: CoverImage; className?: string }) {
  // A local object URL of the picked file: nothing for next/image to optimize.
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={image.previewUrl} alt="" className={`block h-full w-full object-cover ${className}`} />;
}

// ─── Platform previews ──────────────────────────────────────────────────────

function PlatformPreviews({
  platforms,
  format,
  frameMs,
  image,
  getFrame,
  tiktokSelfOnly = false,
}: {
  platforms: CoverPlatform[];
  format: CoverFormat;
  frameMs: number | null;
  image: CoverImage | null;
  getFrame: GetFrame;
  tiktokSelfOnly?: boolean;
}) {
  const list = platforms.length > 0 ? PLATFORM_ORDER.filter((p) => platforms.includes(p)) : PLATFORM_ORDER;
  const choice = { frameMs, hasImage: image !== null, tiktokSelfOnly };
  const tiktokIgnoresImage = image !== null && list.includes("tiktok") && !tiktokSelfOnly;

  return (
    <div>
      <p className="mb-1.5 text-[11px] font-medium text-text-secondary">Preview</p>
      <div className="flex flex-wrap items-end gap-3">
        {list.map((p) => {
          const source = platformCoverSource(p, choice);
          const shape = platformPreviewShape(p, format);
          const caption =
            source.kind === "image"
              ? "Your image"
              : source.selfOnly
                ? "First frame (Only me)"
                : source.auto
                ? p === "tiktok" && image
                  ? "Auto (no images)"
                  : "Auto"
                : `Frame ${fmtCoverTime(source.ms)}`;
          return (
            <figure key={p} className="flex flex-col gap-1">
              <div
                className="h-20 overflow-hidden rounded-md border border-white/10 bg-N0"
                style={{ aspectRatio: `${shape.w} / ${shape.h}` }}
                title={`${PLATFORM_LABEL[p]} · ${shape.where}`}
              >
                {source.kind === "frame" || !image ? (
                  <FrameCanvas
                    key={source.kind === "frame" ? source.ms : 0}
                    getFrame={getFrame}
                    ms={source.kind === "frame" ? source.ms : 0}
                    className="h-full w-full"
                  />
                ) : (
                  <CoverImg image={image} />
                )}
              </div>
              <figcaption className="text-[10px] leading-tight">
                <span className="block font-medium text-text-secondary">{PLATFORM_LABEL[p]}</span>
                <span className="text-text-disabled">{caption}</span>
              </figcaption>
            </figure>
          );
        })}
      </div>
      <p className="mt-1.5 text-[10px] text-text-disabled">
        {tiktokIgnoresImage ? "TikTok only takes frames from the video. " : ""}
        Platforms may crop a little differently.
      </p>
    </div>
  );
}

// ─── Editor (modal on desktop, full screen on mobile) ───────────────────────

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return debounced;
}

function PreviewVideo({ src, ms }: { src: string; ms: number }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    const seek = () => {
      v.currentTime = ms / 1000;
    };
    const id = requestAnimationFrame(() => {
      if (v.readyState >= 1) seek();
      else v.addEventListener("loadedmetadata", seek, { once: true });
    });
    return () => {
      cancelAnimationFrame(id);
      v.removeEventListener("loadedmetadata", seek);
    };
  }, [ms]);
  // "#t=" makes iOS Safari paint a frame without playing first.
  return (
    <video
      ref={ref}
      src={src.includes("#") ? src : `${src}#t=0.001`}
      muted
      playsInline
      preload="auto"
      className="h-full w-full object-contain"
    />
  );
}

function Filmstrip({
  durationSec,
  getFrame,
  valueMs,
  active,
  onPick,
}: {
  durationSec: number | null;
  getFrame: GetFrame;
  valueMs: number;
  active: boolean;
  onPick: (ms: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const times = filmstripTimes(durationSec ?? 0, FILMSTRIP_FRAMES);
  const durationMs = (durationSec ?? 0) * 1000;

  const at = (clientX: number) => {
    const rect = ref.current?.getBoundingClientRect();
    if (!rect || !durationSec) return 0;
    return frameMsAtFraction((clientX - rect.left) / rect.width, durationSec);
  };

  const boxWidth = 100 / FILMSTRIP_FRAMES;
  const fraction = durationMs > 0 ? valueMs / durationMs : 0;
  const boxLeft = Math.min(100 - boxWidth, Math.max(0, fraction * 100 - boxWidth / 2));

  if (!durationSec) {
    return <div className="h-16 min-w-0 flex-1 animate-pulse rounded-md bg-white/10" aria-hidden />;
  }

  return (
    <div
      ref={ref}
      role="slider"
      tabIndex={0}
      aria-label="Cover frame"
      aria-valuemin={0}
      aria-valuemax={Math.round(durationMs)}
      aria-valuenow={valueMs}
      aria-valuetext={fmtCoverTime(valueMs)}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        dragging.current = true;
        onPick(at(e.clientX));
      }}
      onPointerMove={(e) => {
        if (dragging.current) onPick(at(e.clientX));
      }}
      onPointerUp={() => {
        dragging.current = false;
      }}
      onPointerCancel={() => {
        dragging.current = false;
      }}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 1000 : 100;
        const clamp = (ms: number) => Math.min(Math.max(0, durationMs - 50), Math.max(0, ms));
        if (e.key === "ArrowLeft" || e.key === "ArrowDown") onPick(clamp(valueMs - step));
        else if (e.key === "ArrowRight" || e.key === "ArrowUp") onPick(clamp(valueMs + step));
        else if (e.key === "Home") onPick(0);
        else if (e.key === "End") onPick(clamp(durationMs));
        else return;
        e.preventDefault();
      }}
      className="relative h-16 min-w-0 flex-1 cursor-pointer touch-none select-none overflow-hidden rounded-md bg-white/5 outline-none focus-visible:ring-2 focus-visible:ring-N900"
    >
      <div className={`flex h-full transition-opacity ${active ? "" : "opacity-50"}`}>
        {times.map((t) => (
          <FrameCanvas key={t} getFrame={getFrame} ms={t * 1000} className="h-full min-w-0 flex-1" />
        ))}
      </div>
      <div
        className={`pointer-events-none absolute inset-y-0 rounded-md border-2 shadow-lg shadow-N0/50 ${
          active ? "border-N900" : "border-white/40"
        }`}
        style={{ left: `${boxLeft}%`, width: `${boxWidth}%` }}
      />
    </div>
  );
}

function CoverEditor({
  initialSource,
  videoSrc,
  format,
  platforms,
  durationSec,
  getFrame,
  valueMs,
  image,
  uploadImage,
  onSave,
  onClose,
  tiktokSelfOnly,
}: {
  initialSource: "frame" | "image";
  videoSrc: string;
  format: CoverFormat;
  platforms: CoverPlatform[];
  durationSec: number | null;
  getFrame: GetFrame;
  valueMs: number | null;
  image: CoverImage | null;
  uploadImage: (file: File) => Promise<string>;
  onSave: (result: { frameMs: number | null; image: CoverImage | null }) => void;
  onClose: () => void;
  tiktokSelfOnly: boolean;
}) {
  const [source, setSource] = useState<"frame" | "image">(initialSource === "image" && image ? "image" : "frame");
  const [draftMs, setDraftMs] = useState(valueMs ?? 0);
  const [frameTouched, setFrameTouched] = useState(false);
  const [draftImage, setDraftImage] = useState<CoverImage | null>(image);
  const previewMs = useDebounced(draftMs, 250);
  const tiktokFrameKept = frameTouched || valueMs !== null;
  const imageUseful = platforms.length === 0 || platforms.some((p) => p !== "tiktok");

  const dropDraftImage = (img: CoverImage | null) => {
    if (img && img !== image) URL.revokeObjectURL(img.previewUrl);
  };

  const upload = useCoverImageUpload(uploadImage, (img) => {
    dropDraftImage(draftImage);
    setDraftImage(img);
    setSource("image");
  });

  const cancel = () => {
    dropDraftImage(draftImage);
    onClose();
  };

  const save = () => {
    if (source === "frame") {
      dropDraftImage(draftImage);
      onSave({ frameMs: draftMs, image: null });
    } else {
      onSave({ frameMs: tiktokFrameKept ? draftMs : null, image: draftImage });
    }
  };

  // Escape cancels; the page behind doesn't scroll while the editor is open.
  const cancelRef = useRef(cancel);
  cancelRef.current = cancel;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancelRef.current();
    };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, []);

  const pickFrame = (ms: number) => {
    setDraftMs(ms);
    setFrameTouched(true);
    // Dragging the filmstrip while the image is the cover only moves
    // TikTok's frame; it doesn't silently drop the image.
  };

  const previewFrame = format === "short" ? "aspect-[9/16] h-[min(52vh,420px)]" : "aspect-video w-full";

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="cover-editor-title"
      className="fixed inset-0 z-[100] flex sm:items-center sm:justify-center sm:p-4"
    >
      <div aria-hidden onClick={cancel} className="absolute inset-0 hidden bg-N0/70 backdrop-blur-sm sm:block" />
      <div className="relative z-10 flex h-full w-full flex-col bg-N50 sm:h-auto sm:max-h-[92vh] sm:max-w-3xl sm:rounded-2xl sm:border sm:border-white/10 sm:shadow-2xl sm:shadow-N0/50">
        <div className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-3">
          <button
            type="button"
            onClick={cancel}
            className="cursor-pointer rounded-lg px-2 py-1 text-sm text-text-secondary hover:text-N900"
          >
            Cancel
          </button>
          <h2 id="cover-editor-title" className="text-sm font-semibold text-N900">
            Edit cover
          </h2>
          <button
            type="button"
            onClick={save}
            disabled={upload.uploading}
            className="cursor-pointer rounded-radius-xl bg-bg-static-white px-3 py-1.5 text-sm font-medium text-text-static-black disabled:cursor-not-allowed disabled:opacity-50"
          >
            Save
          </button>
        </div>

        <div
          className={`flex-1 overflow-y-auto p-4 ${
            format === "short" ? "sm:grid sm:grid-cols-[auto_minmax(0,1fr)] sm:gap-6" : "space-y-4"
          }`}
        >
          <div className={`relative mx-auto overflow-hidden rounded-lg border border-white/10 bg-N0 ${previewFrame}`}>
            {source === "image" && draftImage ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={draftImage.previewUrl} alt="Cover image" className="h-full w-full object-contain" />
            ) : (
              <PreviewVideo src={videoSrc} ms={draftMs} />
            )}
            <span className="absolute bottom-2 left-2 rounded-md bg-N0/70 px-1.5 py-0.5 text-[11px] font-medium text-N900">
              {source === "image" ? "Your image" : fmtCoverTime(draftMs)}
            </span>
          </div>

          <div className="mt-4 space-y-4 sm:mt-0">
            <div className="space-y-2">
              <p className="text-xs text-text-secondary">
                {imageUseful
                  ? "Drag along the video to choose a frame, or upload an image."
                  : "Drag along the video to choose a frame."}
              </p>
              <div className="flex items-stretch gap-2">
                <Filmstrip
                  durationSec={durationSec}
                  getFrame={getFrame}
                  valueMs={draftMs}
                  active={source === "frame"}
                  onPick={(ms) => {
                    pickFrame(ms);
                    if (source === "image" && !draftImage) setSource("frame");
                  }}
                />
                {(imageUseful || draftImage) && (
                  <button
                    type="button"
                    disabled={upload.uploading}
                    onClick={() => (draftImage && source !== "image" ? setSource("image") : upload.open())}
                    aria-pressed={source === "image"}
                    aria-label={draftImage ? (source === "image" ? "Replace cover image" : "Use cover image") : "Upload cover image"}
                    className={`relative h-16 w-14 shrink-0 cursor-pointer overflow-hidden rounded-md border transition-colors disabled:cursor-wait ${
                      source === "image" && draftImage
                        ? "border-transparent ring-2 ring-N900"
                        : "border-white/10 hover:border-white/30"
                    }`}
                  >
                    {draftImage ? (
                      <CoverImg image={draftImage} />
                    ) : (
                      <span className="flex h-full w-full flex-col items-center justify-center gap-0.5 bg-white/5 text-[10px] text-text-secondary">
                        <Plus className="h-4 w-4" aria-hidden />
                        {upload.uploading ? "…" : "Upload"}
                      </span>
                    )}
                  </button>
                )}
              </div>

              {source === "image" && draftImage ? (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
                  <span className="text-text-disabled">
                    {platforms.length === 0 || platforms.includes("tiktok")
                      ? tiktokFrameKept
                        ? `TikTok can't use images, so it uses the frame at ${fmtCoverTime(draftMs)}.`
                        : "TikTok can't use images. Drag the filmstrip to choose its frame."
                      : "Your image is the cover."}
                  </span>
                  <button
                    type="button"
                    onClick={upload.open}
                    className="cursor-pointer text-text-secondary underline-offset-2 hover:text-N900 hover:underline"
                  >
                    Replace
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      dropDraftImage(draftImage);
                      setDraftImage(null);
                      setSource("frame");
                    }}
                    className="cursor-pointer text-text-secondary underline-offset-2 hover:text-N900 hover:underline"
                  >
                    Remove image
                  </button>
                </div>
              ) : draftImage ? (
                <p className="text-[11px] text-text-disabled">
                  Using a frame. Tap your image on the right to use it instead.
                </p>
              ) : null}
              {upload.uploading && <p className="text-[11px] text-text-disabled">Uploading image…</p>}
              {upload.error && <p className="text-[11px] text-error">{upload.error}</p>}
            </div>

            <PlatformPreviews
              platforms={platforms}
              format={format}
              frameMs={source === "frame" || tiktokFrameKept ? previewMs : null}
              image={source === "image" ? draftImage : null}
              getFrame={getFrame}
              tiktokSelfOnly={tiktokSelfOnly}
            />
            {tiktokSelfOnly && <p className="text-[11px] text-warning">{TIKTOK_SELF_ONLY_NOTE}</p>}
          </div>
        </div>
        {upload.input}
      </div>
    </div>,
    document.body,
  );
}

// ─── Inline picker ──────────────────────────────────────────────────────────

function Tile({
  selected,
  onClick,
  label,
  shape,
  ariaLabel,
  disabled,
  children,
}: {
  selected: boolean;
  onClick: () => void;
  label: string;
  shape: string;
  ariaLabel: string;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-1">
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-pressed={selected}
        aria-label={ariaLabel}
        className={`relative cursor-pointer overflow-hidden rounded-md border transition-colors disabled:cursor-wait ${shape} ${
          selected ? "border-transparent ring-2 ring-N900" : "border-white/10 hover:border-white/30"
        }`}
      >
        {children}
        {selected && (
          <span className="absolute right-1 top-1 flex h-4 w-4 items-center justify-center rounded-full bg-bg-static-white text-text-static-black">
            <Check className="h-3 w-3" aria-hidden />
          </span>
        )}
      </button>
      <span className={`text-[11px] ${selected ? "font-medium text-N900" : "text-text-disabled"}`}>{label}</span>
    </div>
  );
}

function TilePlaceholder({ icon: Icon, text }: { icon: typeof Film; text: string }) {
  return (
    <span className="flex h-full w-full flex-col items-center justify-center gap-1 bg-white/5 px-1 text-center text-[10px] text-text-secondary">
      <Icon className="h-4 w-4" aria-hidden />
      {text}
    </span>
  );
}

export function CoverPicker({
  videoSrc,
  format,
  platforms,
  valueMs,
  onChange,
  image,
  onImageChange,
  uploadImage,
  compact = false,
  tiktokSelfOnly = false,
}: {
  /** The same URL the card's preview <video> plays (object URL or signed URL). */
  videoSrc: string;
  format: CoverFormat;
  /** Platforms selected on this post; empty = not chosen yet (previews show all three). */
  platforms: CoverPlatform[];
  valueMs: number | null;
  onChange: (ms: number | null) => void;
  image: CoverImage | null;
  onImageChange: (image: CoverImage | null) => void;
  /** Uploads the file and returns its owner-scoped storage path. */
  uploadImage: (file: File) => Promise<string>;
  /**
   * Narrow spots (multi-post cards): one cover thumbnail + "Edit cover" at every
   * width; tiles and platform previews live in the editor instead.
   */
  compact?: boolean;
  /** This post's TikTok privacy is "Only me" (TikTok then ignores the cover). */
  tiktokSelfOnly?: boolean;
}) {
  const { getFrame, durationSec } = useFrameGrabber(videoSrc);
  const [editor, setEditor] = useState<null | "frame" | "image">(null);
  const selection = coverSelection({ frameMs: valueMs, hasImage: image !== null });
  const imageUseful = platforms.length === 0 || platforms.some((p) => p !== "tiktok");
  const shape = format === "short" ? "aspect-[9/16] h-28" : "aspect-video h-20";
  // Only worth saying once TikTok is targeted and the creator chose something.
  const tiktokSelfOnlyActive = tiktokSelfOnly && platforms.includes("tiktok");
  const showSelfOnlyNote = tiktokSelfOnlyActive && selection !== "auto";

  const setImage = (next: CoverImage | null) => {
    if (image && image !== next) URL.revokeObjectURL(image.previewUrl);
    onImageChange(next);
  };

  const upload = useCoverImageUpload(uploadImage, setImage);

  const summary =
    selection === "auto"
      ? "Auto: each platform picks its own."
      : selection === "frame"
        ? `Frame at ${fmtCoverTime(valueMs ?? 0)}`
        : "Your image";

  return (
    <div className={`rounded-lg border border-white/10 bg-white/5 ${compact ? "p-2.5" : "space-y-3 p-3"}`}>
      {!compact && (
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-text-secondary">Cover</span>
          <span className="truncate text-[11px] text-text-disabled">{summary}</span>
        </div>
      )}

      {/* Mobile (and compact): one cover thumbnail that opens the editor. */}
      <div className={`flex items-center gap-3 ${compact ? "" : "sm:hidden"}`}>
        <button
          type="button"
          onClick={() => setEditor(selection === "image" ? "image" : "frame")}
          aria-label="Edit cover"
          className={`relative shrink-0 cursor-pointer overflow-hidden rounded-md border border-white/10 ${
            compact
              ? format === "short"
                ? "aspect-[9/16] h-20"
                : "aspect-video h-14"
              : format === "short"
                ? "aspect-[9/16] h-32"
                : "aspect-video h-24"
          }`}
        >
          {image ? (
            <CoverImg image={image} />
          ) : (
            <FrameCanvas key={valueMs ?? 0} getFrame={getFrame} ms={valueMs ?? 0} className="h-full w-full" />
          )}
          {!compact && (
            <span className="absolute inset-x-1 bottom-1 whitespace-nowrap rounded bg-N0/75 py-0.5 text-center text-[10px] font-medium text-N900">
              Edit cover
            </span>
          )}
        </button>
        {compact ? (
          <div className="min-w-0 space-y-1">
            <p className="text-xs font-medium text-text-secondary">Cover</p>
            <p className="truncate text-[11px] text-text-disabled">{selection === "auto" ? "Auto" : summary}</p>
            <button
              type="button"
              onClick={() => setEditor(selection === "image" ? "image" : "frame")}
              className="cursor-pointer rounded-radius-xl border border-white/10 bg-white/10 px-2.5 py-1 text-[11px] font-medium text-text-secondary transition-colors hover:border-white/20 hover:text-N900"
            >
              Edit cover
            </button>
          </div>
        ) : (
          <p className="text-[11px] text-text-disabled">
            {imageUseful
              ? "Choose a frame from the video or upload an image."
              : "Choose a frame from the video."}
          </p>
        )}
      </div>

      {/* Desktop: YouTube Studio-style tiles. */}
      {!compact && (
      <div className="hidden flex-wrap gap-3 sm:flex">
        <Tile
          selected={selection === "auto"}
          onClick={() => {
            onChange(null);
            setImage(null);
          }}
          label="Auto"
          shape={shape}
          ariaLabel="Let each platform pick the cover"
        >
          <FrameCanvas key="auto" getFrame={getFrame} ms={0} className="h-full w-full opacity-70" />
        </Tile>
        <Tile
          selected={selection === "frame"}
          onClick={() => setEditor("frame")}
          label={valueMs !== null ? fmtCoverTime(valueMs) : "Pick frame"}
          shape={shape}
          ariaLabel="Choose a frame from the video"
        >
          {valueMs !== null ? (
            <FrameCanvas key={valueMs} getFrame={getFrame} ms={valueMs} className="h-full w-full" />
          ) : (
            <TilePlaceholder icon={Film} text="Select from video" />
          )}
        </Tile>
        {(imageUseful || image) && (
          <Tile
            selected={selection === "image"}
            onClick={() => (image ? setEditor("image") : upload.open())}
            disabled={upload.uploading}
            label={image ? "Your image" : "Upload"}
            shape={shape}
            ariaLabel={image ? "Edit cover image" : "Upload a cover image"}
          >
            {image ? (
              <CoverImg image={image} />
            ) : (
              <TilePlaceholder icon={ImagePlus} text={upload.uploading ? "Uploading…" : "Upload file"} />
            )}
          </Tile>
        )}
      </div>
      )}
      {upload.error && <p className="text-[11px] text-error">{upload.error}</p>}
      {showSelfOnlyNote && (
        <p className={`text-[11px] text-warning ${compact ? "mt-2" : ""}`}>{TIKTOK_SELF_ONLY_NOTE}</p>
      )}

      {!compact && (
        <div className="hidden sm:block">
          <PlatformPreviews
            platforms={platforms}
            format={format}
            frameMs={valueMs}
            image={image}
            getFrame={getFrame}
            tiktokSelfOnly={tiktokSelfOnlyActive}
          />
        </div>
      )}

      {upload.input}
      {editor && (
        <CoverEditor
          initialSource={editor}
          videoSrc={videoSrc}
          format={format}
          platforms={platforms}
          durationSec={durationSec}
          getFrame={getFrame}
          valueMs={valueMs}
          image={image}
          uploadImage={uploadImage}
          onSave={(result) => {
            onChange(result.frameMs);
            setImage(result.image);
            setEditor(null);
          }}
          onClose={() => setEditor(null)}
          tiktokSelfOnly={tiktokSelfOnlyActive}
        />
      )}
    </div>
  );
}
