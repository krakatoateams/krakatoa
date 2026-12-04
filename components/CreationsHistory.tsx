"use client";

import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  History,
  ImageIcon,
  Layers,
  LayoutGrid,
  Loader2,
  Star,
  Trash2,
  User,
  Video,
  type LucideIcon,
  ImageOff,
} from "lucide-react";
import {
  CreationHistoryItem,
  CreationTool,
  characterDisplayName,
  isCharacterItem,
  isTrashedItem,
} from "@/lib/creations";
import { CreationPreviewModal } from "@/components/CreationPreviewModal";
import { ActiveGenerationTiles } from "@/components/ActiveGenerationTiles";
import { TileSkeleton } from "@/components/ui/TileSkeleton";
import { useActiveGenerations } from "@/app/(app)/active-generations-context";
import {
  filterActiveGenerations,
  isLiveStatus,
} from "@/lib/active-generations-pure";
import {
  expandVideoStudioHistoryTools,
  isProductMediaScope,
  libraryFeaturesForScopeAndTools,
  libraryQueryFromFeature,
  type LibraryFeatureCounts,
  type MediaScope,
  type PhotoLibraryFeatureId,
  type ProductMediaScope,
  type VideoLibraryFeatureId,
} from "@/lib/creation-library-filters";
import { useCreationItemActions } from "@/lib/use-creation-item-actions";

export type LibrarySection = "browse" | "favorite" | "trash";

type ProductFeatureId = PhotoLibraryFeatureId | VideoLibraryFeatureId;

type Props = {
  title?: string;
  description?: string;
  tools?: CreationTool[];
  mediaType?: "image" | "video";
  /** Restrict history to one Skills catalog recipe (`metadata.skillId`). */
  skillId?: string;
  limit?: number;
  onSelect?: (item: CreationHistoryItem) => void;
  selectedUrl?: string | null;
  /** Multi-select mode (e.g. TikTok photo-post carousel picker): highlights
   * every item whose mediaUrl is in `selectedUrls` (instead of the single
   * `selectedUrl`) and shows a 1-based selection-order badge. `onSelect`
   * still just reports "this item was clicked" — the caller decides how to
   * toggle it in/out of their own array. Off by default; existing
   * single-select callers are unaffected. */
  multiSelect?: boolean;
  selectedUrls?: string[];
  className?: string;
  /** Increment to refetch after a new generation completes */
  refreshKey?: number;
  /** Show the Photo/Video product filter bar and per-card favorite toggle. */
  enableTabs?: boolean;
  /** Top-level library page: assets browse, favorites, or trash (set by the page shell). */
  librarySection?: LibrarySection;
  /**
   * Tool-embedded history (Video / Photo studio): feature-type chips for one
   * product only — no All/Photo/Video switcher. Uses the same server filters as
   * the assets library.
   */
  productFeatureTabs?: ProductMediaScope;
  /** Default feature chip when the section mounts (user can switch chips). */
  initialLibraryFeature?: PhotoLibraryFeatureId | VideoLibraryFeatureId;
  /** Enable library-style hover actions + rich preview modal (favorite, download, delete, prev/next) WITHOUT the tab bar. */
  showActions?: boolean;
  /** When false, only the created date is shown on each card (no title / tool label) */
  showMeta?: boolean;
  /** When false, the built-in Refresh button is hidden (parent provides its own). */
  showRefresh?: boolean;
  /** Skip the title/description header row (parent supplies its own section label). */
  hideHeader?: boolean;
  /** Drop items the parent cannot use (e.g. character sheets in the Canvas picker). */
  itemFilter?: (item: CreationHistoryItem) => boolean;
  /** Override the asset grid layout classes (defaults to 5 columns on lg). */
  gridClassName?: string;
  /** Show a "go create one" CTA (linking to the relevant generation tool) in
   * the empty state, instead of just "No generations yet." — for pickers
   * where the only next step is leaving to go generate something (e.g. the
   * Scheduler's asset pickers), as opposed to a tool's own history section
   * where the generation form is already right there on the same page. */
  showCreateCta?: boolean;
  /**
   * When the page URL has ?creation=<id>, open that item's preview after load.
   * Pickers leave this off so a deep link does not also select a file.
   */
  openFromQuery?: boolean;
};

/** Windowed page numbers with ellipses, e.g. [1, "…", 4, 5, 6, "…", 12]. */
function pageWindow(current: number, total: number): (number | "ellipsis")[] {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const pages = new Set<number>([1, total, current, current - 1, current + 1]);
  const sorted = Array.from(pages)
    .filter((p) => p >= 1 && p <= total)
    .sort((a, b) => a - b);
  const out: (number | "ellipsis")[] = [];
  let prev = 0;
  for (const p of sorted) {
    if (prev && p - prev > 1) out.push("ellipsis");
    out.push(p);
    prev = p;
  }
  return out;
}

type CachedHistory = {
  items: CreationHistoryItem[];
  total: number;
  libraryCounts: LibraryFeatureCounts | null;
};

// Stale-while-revalidate cache for the library/history views, keyed by the full
// request query string (tab + page + filters). Serving a cached snapshot makes
// re-opening a previously loaded chip feel instant; a background refetch still
// runs to keep it fresh. Cleared on any mutation or parent refresh.
// ponytail: unbounded module-level Map — fine for a per-session library where
// (tabs × pages) is small. If it ever caches very large histories, cap it with a
// tiny LRU.
const historyCache = new Map<string, CachedHistory>();

const DEFAULT_GRID_CLASS =
  "grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4";

/** Duration in seconds recorded at generation time, for tools that store one. */
function metadataDurationSec(item: CreationHistoryItem): number | undefined {
  const raw = item.metadata?.duration;
  const value = typeof raw === "string" ? Number(raw) : raw;
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function formatDuration(totalSeconds: number): string {
  const rounded = Math.max(0, Math.round(totalSeconds));
  return `${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, "0")}`;
}

type MediaScopeTab = {
  id: MediaScope;
  label: string;
  icon: LucideIcon;
  count: number;
};

function MediaScopeTabList({
  tabs,
  activeId,
  onChange,
}: {
  tabs: readonly MediaScopeTab[];
  activeId: MediaScope;
  onChange: (id: MediaScope) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Partial<Record<MediaScope, HTMLButtonElement | null>>>({});
  const [indicator, setIndicator] = useState({ left: 0, width: 0, ready: false });

  const updateIndicator = useCallback(() => {
    const container = containerRef.current;
    const active = tabRefs.current[activeId];
    if (!container || !active) return;
    setIndicator({
      left: active.offsetLeft,
      width: active.offsetWidth,
      ready: true,
    });
  }, [activeId]);

  useLayoutEffect(() => {
    updateIndicator();
  }, [updateIndicator, tabs.map((tab) => `${tab.id}:${tab.count}`).join("|")]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => updateIndicator());
    observer.observe(container);
    for (const tab of tabs) {
      const el = tabRefs.current[tab.id];
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, [tabs, updateIndicator]);

  return (
    <div
      ref={containerRef}
      className="relative inline-flex items-center gap-1 rounded-xl border border-white/10 bg-white/[0.03] p-1"
      role="tablist"
      aria-label="Media type"
    >
      <span
        aria-hidden
        className={`pointer-events-none absolute bottom-1 top-1 rounded-lg bg-white/10 shadow-sm transition-[left,width] duration-200 ease-out motion-reduce:transition-none ${
          indicator.ready ? "opacity-100" : "opacity-0"
        }`}
        style={{ left: indicator.left, width: indicator.width }}
      />
      {tabs.map((scope) => {
        const active = activeId === scope.id;
        const Icon = scope.icon;
        return (
          <button
            key={scope.id}
            ref={(el) => {
              tabRefs.current[scope.id] = el;
            }}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(scope.id)}
            className={`relative z-10 flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium transition-colors duration-200 ${
              active ? "text-text-primary" : "text-text-secondary hover:text-text-primary"
            }`}
          >
            <Icon className="h-4 w-4" />
            {scope.label}
            <span className={active ? "text-text-secondary" : "text-text-disabled"}>
              ({scope.count})
            </span>
          </button>
        );
      })}
    </div>
  );
}

// First-frame snapshots for video cards. Mobile browsers cap how many videos can
// decode at once, so a live <video> in a long grid sometimes paints nothing — a
// cached poster keeps the tile filled. Keyed by storage path (not the media URL)
// so a rotated signed-URL token still hits the same entry.
const POSTER_CACHE_KEY = "krakatoa:library:videoPosters";
const POSTER_CACHE_LIMIT = 150;

let posterCache: Map<string, string> | null = null;

function posterStore(): Map<string, string> {
  if (posterCache) return posterCache;
  const store = new Map<string, string>();
  posterCache = store;
  if (typeof window === "undefined") return store;
  try {
    const raw = window.localStorage.getItem(POSTER_CACHE_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (parsed && typeof parsed === "object") {
      Object.entries(parsed as Record<string, unknown>).forEach(([key, value]) => {
        if (typeof value === "string") store.set(key, value);
      });
    }
  } catch {
    /* unreadable cache — start empty */
  }
  return store;
}

function cachePoster(key: string, dataUrl: string) {
  const store = posterStore();
  store.set(key, dataUrl);
  // Map keeps insertion order, so the first key is always the oldest snapshot.
  while (store.size > POSTER_CACHE_LIMIT) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
  if (typeof window === "undefined") return;
  const plain: Record<string, string> = {};
  store.forEach((value, entryKey) => {
    plain[entryKey] = value;
  });
  try {
    window.localStorage.setItem(POSTER_CACHE_KEY, JSON.stringify(plain));
  } catch {
    /* quota exceeded — the in-memory cache still serves this session */
  }
}

/**
 * Shown when a tile's file can't be loaded (e.g. its storage object was
 * deleted, see #385) — a deliberate state instead of an empty tile.
 */
function MediaUnavailable() {
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 bg-white/[0.04] p-3 text-center text-text-disabled">
      <ImageOff className="h-5 w-5" aria-hidden />
      <span className="text-[11px] font-medium leading-tight">Media unavailable</span>
    </div>
  );
}

/** Library image tile; falls back to MediaUnavailable when the file won't load. */
function LibraryImage({ src, alt, sizes }: { src: string; alt: string; sizes: string }) {
  const [missing, setMissing] = useState(false);
  // An unsigned bare storage path (signing failed, e.g. storage keys missing)
  // makes next/image throw during render and takes the whole page down; show
  // the unavailable tile instead.
  if (missing || !/^(https?:\/\/|\/|blob:|data:)/.test(src)) return <MediaUnavailable />;
  return <Image src={src} alt={alt} fill className="object-cover" sizes={sizes} onError={() => setMissing(true)} />;
}

/** Muted hover preview for library video cards (first frame at rest). */
function HoverPlayVideo({
  src,
  className,
  cacheKey,
  fallbackDurationSec,
}: {
  src: string;
  className?: string;
  cacheKey: string;
  fallbackDurationSec?: number;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const [poster, setPoster] = useState<string | undefined>(() =>
    posterStore().get(cacheKey)
  );
  const [durationSec, setDurationSec] = useState<number | undefined>(
    fallbackDurationSec
  );
  const [missing, setMissing] = useState(false);
  // CORS mode lets us snapshot a poster, but R2 omits ACAO and Vary on
  // non-CORS responses, so a URL a plain <video> already cached fails the CORS
  // check. Retry without CORS (no poster) before calling the file missing.
  const [cors, setCors] = useState(true);

  const play = () => {
    const el = ref.current;
    if (!el) return;
    el.currentTime = 0;
    void el.play().catch(() => {});
  };

  const pause = () => {
    const el = ref.current;
    if (!el) return;
    el.pause();
    el.currentTime = 0;
  };

  const handleLoadedData = () => {
    const el = ref.current;
    if (!el) return;
    if (Number.isFinite(el.duration) && el.duration > 0) setDurationSec(el.duration);
    if (poster) return;
    try {
      const width = 320;
      const height =
        el.videoWidth > 0 && el.videoHeight > 0
          ? Math.round((el.videoHeight / el.videoWidth) * width)
          : width;
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(el, 0, 0, width, height);
      const dataUrl = canvas.toDataURL("image/jpeg", 0.6);
      cachePoster(cacheKey, dataUrl);
      setPoster(dataUrl);
    } catch {
      /* frame not capturable (tainted canvas / decode not ready) — live frame stands */
    }
  };

  if (missing) return <MediaUnavailable />;

  return (
    <div
      className="relative h-full w-full"
      onMouseEnter={play}
      onMouseLeave={pause}
    >
      <video
        key={cors ? "cors" : "plain"}
        ref={ref}
        // The #t=0.001 fragment makes mobile Safari paint a real frame instead of
        // leaving the tile blank when it only preloads metadata.
        src={`${src}#t=0.001`}
        poster={poster}
        className={className}
        muted
        playsInline
        loop
        preload="metadata"
        crossOrigin={cors ? "anonymous" : undefined}
        onLoadedData={handleLoadedData}
        onError={() => (cors ? setCors(false) : setMissing(true))}
      />
      {durationSec !== undefined && (
        <span className="pointer-events-none absolute bottom-1.5 right-1.5 rounded-md bg-black/55 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-white/80 backdrop-blur-sm">
          {formatDuration(durationSec)}
        </span>
      )}
    </div>
  );
}

/** Reports ?creation=. Own Suspense boundary so pickers' pages needn't wrap useSearchParams. */
function CreationQueryParam({ onChange }: { onChange: (id: string) => void }) {
  const id = useSearchParams().get("creation")?.trim() ?? "";
  useEffect(() => onChange(id), [id, onChange]);
  return null;
}

export default function CreationsHistory({
  title = "Your generations",
  description,
  tools,
  mediaType,
  limit = 100,
  onSelect,
  selectedUrl,
  multiSelect = false,
  selectedUrls,
  className = "",
  refreshKey = 0,
  enableTabs = false,
  librarySection = "browse",
  productFeatureTabs,
  initialLibraryFeature,
  showActions = false,
  showMeta = true,
  showRefresh = true,
  hideHeader = false,
  gridClassName,
  showCreateCta = false,
  skillId,
  itemFilter,
  openFromQuery = false,
}: Props) {
  // Library-grade cards + preview (hover actions, rich preview modal) ride on the
  // tab bar today; `showActions` lets a tab-less surface (e.g. the Photo tool
  // history) opt into the same UI without rendering the chips.
  const richUI = enableTabs || showActions || Boolean(productFeatureTabs);
  const libraryFiltering = enableTabs || Boolean(productFeatureTabs);
  // `limit` doubles as the page size; pages are fetched from the server.
  const pageSize = limit;
  const [items, setItems] = useState<CreationHistoryItem[]>([]);
  const [total, setTotal] = useState(0);
  const [serverLibraryCounts, setServerLibraryCounts] =
    useState<LibraryFeatureCounts | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Guards for the SWR cache: ignore responses for a chip the user already left,
  // and detect a real parent refresh (vs. the initial mount) to drop stale cache.
  const latestKeyRef = useRef<string>("");
  const prevRefreshKeyRef = useRef(refreshKey);
  const libraryChangedRef = useRef<() => void | Promise<void>>(async () => {});
  const [mediaScope, setMediaScope] = useState<MediaScope>("all");
  const [featureTab, setFeatureTab] = useState<ProductFeatureId>(
    initialLibraryFeature ?? "all"
  );
  const [page, setPage] = useState(1);
  const [previewItem, setPreviewItem] = useState<CreationHistoryItem | null>(null);
  const [missingCreation, setMissingCreation] = useState(false);
  const [emptyingTrash, setEmptyingTrash] = useState(false);
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false);
  const { items: activeJobs } = useActiveGenerations();

  const {
    favorites,
    downloadingId,
    mutatingId,
    toggleFavorite,
    downloadItem,
    trashItem,
    restoreItem,
    deleteForever,
  } = useCreationItemActions({
    favoritesEnabled: richUI,
    onBeforeMutation: () => setError(null),
    onLibraryChanged: () => libraryChangedRef.current(),
    onError: (message) => setError(message),
  });

  // Stable so the preview's key handler doesn't resubscribe on every render.
  const closePreview = useCallback(() => setPreviewItem(null), []);

  // ?creation=<id> opens this preview, also when a link (e.g. a notification)
  // changes it while this page is already open. A miss (deleted, trashed,
  // expired, someone else's id) stays on the tool page with a short note.
  const [queryCreationId, setQueryCreationId] = useState("");
  const previewId = previewItem?.id ?? null;
  const previewIdRef = useRef(previewId);
  useEffect(() => {
    const id = queryCreationId;
    // Skip the param the sync below wrote for the preview that's already open.
    if (!id || id === previewIdRef.current) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`/api/creations/${encodeURIComponent(id)}`);
        const data = (await res.json().catch(() => ({}))) as {
          item?: CreationHistoryItem | null;
        };
        if (cancelled) return;
        if (!res.ok || !data.item) {
          setMissingCreation(true);
          return;
        }
        setMissingCreation(false);
        setPreviewItem(data.item);
      } catch {
        if (!cancelled) setMissingCreation(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [queryCreationId]);

  // Mirror the open preview into ?creation=<id> so the address bar is a
  // shareable link. Only clear a param this component wrote, so a deep link
  // isn't stripped before the lookup above reads it.
  const wroteCreationParamRef = useRef(false);
  useEffect(() => {
    previewIdRef.current = previewId;
    if (!openFromQuery) return;
    if (!previewId && !wroteCreationParamRef.current) return;
    wroteCreationParamRef.current = Boolean(previewId);
    const url = new URL(window.location.href);
    if (previewId) url.searchParams.set("creation", previewId);
    else url.searchParams.delete("creation");
    window.history.replaceState(window.history.state, "", url);
  }, [openFromQuery, previewId]);

  // Navigate the preview across the currently loaded page of items.
  const previewIndex = previewItem
    ? items.findIndex((i) => i.id === previewItem.id)
    : -1;
  const hasPrevPreview = previewIndex > 0;
  const hasNextPreview = previewIndex >= 0 && previewIndex < items.length - 1;

  const showPrevPreview = useCallback(() => {
    setPreviewItem((cur) => {
      if (!cur) return cur;
      const idx = items.findIndex((i) => i.id === cur.id);
      return idx > 0 ? items[idx - 1] : cur;
    });
  }, [items]);

  const showNextPreview = useCallback(() => {
    setPreviewItem((cur) => {
      if (!cur) return cur;
      const idx = items.findIndex((i) => i.id === cur.id);
      return idx >= 0 && idx < items.length - 1 ? items[idx + 1] : cur;
    });
  }, [items]);

  // A rename lands as a fresh row: patch it into the list and drop the cached
  // pages so the next load doesn't serve the old name back.
  const applyItemUpdate = useCallback((updated: CreationHistoryItem) => {
    setItems((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
    setPreviewItem(updated);
    historyCache.clear();
  }, []);

  const activeProductScope: ProductMediaScope | null =
    productFeatureTabs ??
    (isProductMediaScope(mediaScope) ? mediaScope : null);

  // The active tab maps to server-side filters so paging stays correct without
  // loading the whole library. mediaType prop (picker usage) takes precedence.
  const tabMediaType = libraryFiltering
    ? activeProductScope === "photo"
      ? "image"
      : activeProductScope === "video"
        ? "video"
        : mediaScope === "photo"
          ? "image"
          : mediaScope === "video"
            ? "video"
            : undefined
    : undefined;
  const effectiveMediaType = mediaType ?? tabMediaType;
  const isFavoriteTab = enableTabs && librarySection === "favorite";
  const isTrashTab = enableTabs && librarySection === "trash";
  const favoriteIdsKey = isFavoriteTab
    ? Array.from(favorites).sort().join(",")
    : "";
  const historyTools =
    productFeatureTabs === "video" ? expandVideoStudioHistoryTools(tools) : tools;
  const toolsKey = historyTools?.length ? historyTools.join(",") : "";
  const effectiveFeatureTab = featureTab;

  const load = useCallback(async () => {
    setError(null);
    const params = new URLSearchParams();
    if (toolsKey) params.set("tool", toolsKey);
    if (skillId) params.set("skillId", skillId);
    if (libraryFiltering) {
      const scopeForApi = productFeatureTabs ?? mediaScope;
      params.set("libraryScope", scopeForApi);
      params.set("librarySection", librarySection);
      params.set(
        "libraryFeature",
        activeProductScope ? effectiveFeatureTab : "all"
      );
      params.set("libraryCounts", "1");
      if (isFavoriteTab) params.set("ids", favoriteIdsKey);
    } else {
      if (effectiveMediaType) params.set("mediaType", effectiveMediaType);
    }
    params.set("limit", String(pageSize));
    params.set("offset", String((page - 1) * pageSize));

    const cacheKey = params.toString();
    latestKeyRef.current = cacheKey;

    // Serve a cached snapshot instantly (stale-while-revalidate) so re-opening a
    // chip that was loaded before feels immediate; the fetch below still runs to
    // refresh it. Only show the spinner on a true cache miss.
    const cached = historyCache.get(cacheKey);
    if (cached) {
      setItems(cached.items);
      setTotal(cached.total);
      if (cached.libraryCounts) setServerLibraryCounts(cached.libraryCounts);
      setLoading(false);
    } else {
      setLoading(true);
    }

    try {
      const res = await fetch(`/api/creations/history?${params}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to load history");
      const nextItems: CreationHistoryItem[] = data.items || [];
      const nextTotal =
        typeof data.total === "number" ? data.total : nextItems.length;
      const nextLibraryCounts: LibraryFeatureCounts | null = data.libraryCounts ?? null;
      historyCache.set(cacheKey, {
        items: nextItems,
        total: nextTotal,
        libraryCounts: nextLibraryCounts,
      });
      // Drop a slow response for a chip the user already switched away from.
      if (latestKeyRef.current !== cacheKey) return;
      setItems(nextItems);
      setTotal(nextTotal);
      if (nextLibraryCounts) setServerLibraryCounts(nextLibraryCounts);
    } catch (err: unknown) {
      if (latestKeyRef.current !== cacheKey) return;
      const message = err instanceof Error ? err.message : "Failed to load history";
      setError(message);
      // Keep any cached items on a background-revalidation failure.
      if (!cached) {
        setItems([]);
        setTotal(0);
      }
    } finally {
      if (latestKeyRef.current === cacheKey) setLoading(false);
    }
  }, [
    toolsKey,
    skillId,
    effectiveMediaType,
    isFavoriteTab,
    favoriteIdsKey,
    enableTabs,
    libraryFiltering,
    productFeatureTabs,
    activeProductScope,
    pageSize,
    page,
    mediaScope,
    effectiveFeatureTab,
    librarySection,
  ]);

  // A real parent refresh (new generation, manual Refresh) means the server data
  // changed — drop the SWR cache so the next load refetches instead of serving a
  // stale snapshot. Skips the initial mount so cross-navigation caching survives.
  useEffect(() => {
    if (prevRefreshKeyRef.current === refreshKey) return;
    prevRefreshKeyRef.current = refreshKey;
    historyCache.clear();
  }, [refreshKey]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  // Back to page 1 whenever the filter or the underlying data changes.
  useEffect(() => {
    setPage(1);
  }, [mediaScope, effectiveFeatureTab, refreshKey, effectiveMediaType, toolsKey]);

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  // Keep the page in range if the total shrinks (e.g. unfavoriting, deletes).
  useEffect(() => {
    setPage((p) => Math.min(p, totalPages));
  }, [totalPages]);

  libraryChangedRef.current = async () => {
    setPreviewItem(null);
    historyCache.clear();
    await load();
  };

  const emptyTrash = useCallback(async () => {
    setEmptyingTrash(true);
    setError(null);
    try {
      const res = await fetch(`/api/creations/trash/empty`, { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to empty Trash");
      setPreviewItem(null);
      setConfirmEmptyTrash(false);
      historyCache.clear();
      await load();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to empty Trash");
    } finally {
      setEmptyingTrash(false);
    }
  }, [load]);

  const photoProductCount = serverLibraryCounts?.photo.all ?? 0;
  const videoProductCount = serverLibraryCounts?.video.all ?? 0;
  const allProductCount = photoProductCount + videoProductCount;
  const showMediaScopeTabs = enableTabs && !productFeatureTabs;
  const showProductFeatures = Boolean(activeProductScope);

  const featureTabs = activeProductScope
    ? libraryFeaturesForScopeAndTools(activeProductScope, historyTools)
    : [];

  const featureCount = (id: ProductFeatureId): number => {
    if (!activeProductScope) return 0;
    if (activeProductScope === "photo") {
      return serverLibraryCounts?.photo[id as PhotoLibraryFeatureId] ?? 0;
    }
    return serverLibraryCounts?.video[id as VideoLibraryFeatureId] ?? 0;
  };

  const onMediaScopeChange = (scope: MediaScope) => {
    setMediaScope(scope);
    if (!isProductMediaScope(scope)) {
      setFeatureTab("all");
      return;
    }
    setFeatureTab((tab) => {
      const valid = libraryFeaturesForScopeAndTools(scope, historyTools).some(
        (f) => f.id === tab
      );
      return valid ? tab : "all";
    });
  };

  // Items are already filtered + paged by the server.
  const pagedItems = itemFilter ? items.filter(itemFilter) : items;

  const featureQuery =
    libraryFiltering && activeProductScope && !isFavoriteTab && !isTrashTab
      ? libraryQueryFromFeature(activeProductScope, effectiveFeatureTab)
      : null;
  const activeFilterTools = featureQuery?.tools?.length
    ? historyTools?.length
      ? historyTools.filter((t) => featureQuery.tools!.includes(t))
      : featureQuery.tools
    : historyTools;

  const showActiveTiles = richUI && !isFavoriteTab && !isTrashTab;
  const activeTiles = showActiveTiles
    ? filterActiveGenerations(activeJobs, {
        tools: activeFilterTools,
        mediaType: effectiveMediaType,
      })
    : [];
  const liveActiveKey = activeTiles
    .filter((j) => isLiveStatus(j.status))
    .map((j) => j.jobId)
    .join(",");
  const prevLiveActiveRef = useRef(liveActiveKey);
  useEffect(() => {
    const prev = prevLiveActiveRef.current;
    prevLiveActiveRef.current = liveActiveKey;
    if (!prev) return;
    const prevIds = prev.split(",").filter(Boolean);
    const nextIds = new Set(liveActiveKey.split(",").filter(Boolean));
    const finished = prevIds.some((id) => !nextIds.has(id));
    if (!finished) return;
    historyCache.clear();
    void load();
  }, [liveActiveKey, load]);

  const utilityIcon = (id: ProductFeatureId): LucideIcon | null => {
    if (id === "all") return LayoutGrid;
    return null;
  };

  const refreshButton = (
    <button
      type="button"
      onClick={() => load()}
      disabled={loading}
      className="text-sm px-4 py-2 rounded-radius-xl bg-white/5 text-text-secondary hover:text-N900 hover:bg-white/10 transition-colors disabled:opacity-50 shrink-0"
    >
      {loading ? "Refreshing…" : "Refresh"}
    </button>
  );

  return (
    <section className={`mt-16 pt-12 border-t border-white/10 ${className}`}>
      {!enableTabs && !hideHeader && (
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-8">
          <div>
            <h2 className="text-2xl font-bold flex items-center gap-2">
              <History className="w-6 h-6 text-text-secondary" />
              {title}
            </h2>
            {description ? (
              <p className="text-sm text-text-disabled mt-1">{description}</p>
            ) : null}
          </div>
          {showRefresh && refreshButton}
        </div>
      )}

      {(enableTabs || productFeatureTabs) && (
        <div className="mb-8 flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3">
            {showMediaScopeTabs ? (
            <MediaScopeTabList
              activeId={mediaScope}
              onChange={onMediaScopeChange}
              tabs={[
                { id: "all", label: "All", icon: LayoutGrid, count: allProductCount },
                { id: "photo", label: "Photo", icon: ImageIcon, count: photoProductCount },
                { id: "video", label: "Video", icon: Video, count: videoProductCount },
              ]}
            />
            ) : null}

            {showProductFeatures ? (
            <div className="min-w-0 max-w-full overflow-x-auto overscroll-x-contain">
              <div
                className="flex w-max items-center gap-2"
                role="tablist"
                aria-label="Feature type"
              >
              {featureTabs.map((tab) => {
                const active = featureTab === tab.id;
                const Icon = utilityIcon(tab.id as ProductFeatureId);
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setFeatureTab(tab.id as ProductFeatureId)}
                    className={`flex shrink-0 items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-sm transition-colors ${
                      active
                        ? "border-white/25 bg-white/10 text-text-primary"
                        : "border-white/10 bg-white/[0.03] text-text-secondary hover:border-white/25 hover:text-text-primary"
                    }`}
                  >
                    {Icon ? <Icon className="h-3.5 w-3.5" /> : null}
                    {tab.label}
                    <span className={active ? "text-text-secondary" : "text-text-disabled"}>
                      ({featureCount(tab.id as ProductFeatureId)})
                    </span>
                  </button>
                );
              })}
              </div>
            </div>
            ) : null}
          </div>
          {showRefresh && enableTabs && refreshButton}
        </div>
      )}

      {missingCreation && (
        <p className="mb-6 text-sm text-text-secondary">This creation is no longer available.</p>
      )}

      {error && (
        <p className="text-sm text-warning/90 mb-6">
          {error} Run <code className="text-warning/80">npm run db:setup</code> or apply{" "}
          <code className="text-warning/80">002_user_creations.sql</code> in Supabase.
        </p>
      )}

      {loading ? (
        // `loading` is only true on a cache miss (a cached chip serves instantly
        // and revalidates silently), so these placeholders mark a real fresh load
        // — including switching to a chip that hasn't been opened yet.
        <TileSkeleton
          count={Math.min(pageSize, 10)}
          gridClassName={gridClassName ?? DEFAULT_GRID_CLASS}
          tileClassName="rounded-2xl border border-white/10"
          lines={showMeta ? 3 : 1}
          label="Loading generations"
        />
      ) : pagedItems.length === 0 && activeTiles.length === 0 ? (
        <div className="rounded-3xl border border-dashed border-white/10 bg-white/[0.02] py-20 text-center">
          {enableTabs && librarySection === "favorite" ? (
            <>
              <Star className="w-12 h-12 text-text-disabled mx-auto mb-4" />
              <p className="text-text-secondary">No favorites yet.</p>
            </>
          ) : enableTabs && librarySection === "trash" ? (
            <>
              <Trash2 className="w-12 h-12 text-text-disabled mx-auto mb-4" />
              <p className="text-text-secondary">Trash is empty.</p>
            </>
          ) : (enableTabs || productFeatureTabs) && effectiveFeatureTab === "storyboard" ? (
            <>
              <Layers className="w-12 h-12 text-text-disabled mx-auto mb-4" />
              <p className="text-text-secondary">No storyboards yet.</p>
            </>
          ) : (
            <>
              {mediaScope === "all" ? (
                <LayoutGrid className="w-12 h-12 text-text-disabled mx-auto mb-4" />
              ) : mediaType === "video" || mediaScope === "video" ? (
                <Video className="w-12 h-12 text-text-disabled mx-auto mb-4" />
              ) : (
                <ImageIcon className="w-12 h-12 text-text-disabled mx-auto mb-4" />
              )}
              <p className="text-text-secondary">
                {showCreateCta
                  ? "You don't have any assets yet — head over to create some."
                  : "No generations yet."}
              </p>
              {showCreateCta && (
                <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
                  {effectiveMediaType !== "image" && (
                    <Link
                      href="/tools/video"
                      className="inline-flex items-center gap-1.5 rounded-radius-xl bg-brand-primary px-4 py-2 text-sm font-medium text-text-on-solid transition-colors hover:bg-brand-primary-hover"
                    >
                      <Video className="h-3.5 w-3.5" />
                      Reels Generation
                    </Link>
                  )}
                  {effectiveMediaType !== "video" && (
                    <Link
                      href="/tools/photo"
                      className="inline-flex items-center gap-1.5 rounded-radius-xl bg-brand-primary px-4 py-2 text-sm font-medium text-text-on-solid transition-colors hover:bg-brand-primary-hover"
                    >
                      <ImageIcon className="h-3.5 w-3.5" />
                      Product Photo
                    </Link>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        <>
        <div className={gridClassName ?? DEFAULT_GRID_CLASS}>
          <ActiveGenerationTiles items={activeTiles} />
          {pagedItems.map((item) => {
            const selectable = !!onSelect && !richUI;
            const isFavorite = favorites.has(item.id);
            const selectionIndex = multiSelect
              ? (selectedUrls?.indexOf(item.mediaUrl) ?? -1)
              : -1;
            const isSelected = multiSelect
              ? selectionIndex !== -1
              : selectedUrl === item.mediaUrl;
            const cardClass = `group relative text-left rounded-2xl overflow-hidden border transition-all hover:scale-[1.02] ${
              isSelected
                ? "border-white/30 ring-2 ring-white/20"
                : "border-white/10 hover:border-white/25"
            }`;

            const media = (
              <div className="relative w-full aspect-square bg-black/40">
                {item.mediaType === "video" ? (
                  <HoverPlayVideo
                    src={item.mediaUrl}
                    cacheKey={item.storagePath || item.id}
                    fallbackDurationSec={metadataDurationSec(item)}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <LibraryImage
                    src={item.mediaUrl}
                    alt={item.title}
                    sizes="(min-width: 1024px) 20vw, (min-width: 768px) 25vw, (min-width: 640px) 33vw, 50vw"
                  />
                )}
                {isCharacterItem(item) && (
                  <span className="absolute left-2 top-2 z-10 inline-flex max-w-[calc(100%-1rem)] items-center gap-1 rounded-full bg-black/60 px-2 py-0.5 text-xs font-semibold text-white backdrop-blur-sm">
                    <User className="h-3 w-3 shrink-0" />
                    <span className="truncate">{characterDisplayName(item)}</span>
                  </span>
                )}
                {multiSelect && isSelected && (
                  <span className="absolute left-2 top-2 z-10 flex h-6 w-6 items-center justify-center rounded-full bg-bg-static-white text-xs font-semibold text-text-static-black shadow">
                    {selectionIndex + 1}
                  </span>
                )}
              </div>
            );

            const footer = (
              <div className="p-3 bg-white/[0.04]">
                {showMeta && (
                  <>
                    <p className="text-xs font-medium text-white truncate">
                      {item.title || item.toolLabel}
                    </p>
                    <p className="mt-0.5 text-xs text-text-disabled sm:text-sm">{item.toolLabel}</p>
                  </>
                )}
                <p className="text-xs text-text-disabled mt-1">
                  {new Date(item.createdAt).toLocaleDateString("en-US", {
                    month: "short",
                    day: "numeric",
                    year: "numeric",
                  })}
                </p>
              </div>
            );

            const isDownloading = downloadingId === item.id;
            const actionsOverlay = richUI ? (
              <div className="absolute right-2 top-2 z-10 flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void downloadItem(item);
                  }}
                  disabled={isDownloading}
                  aria-label="Download"
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-black/40 text-white/70 opacity-0 backdrop-blur-sm transition-colors hover:text-white group-hover:opacity-100 disabled:opacity-100"
                >
                  {isDownloading ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Download className="h-4 w-4" />
                  )}
                </button>
                {!isTrashedItem(item) && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleFavorite(item.id);
                    }}
                    aria-label={isFavorite ? "Remove from favorites" : "Add to favorites"}
                    aria-pressed={isFavorite}
                    className={`flex h-8 w-8 items-center justify-center rounded-full backdrop-blur-sm transition-colors ${
                      isFavorite
                        ? "bg-warning/20 text-warning"
                        : "bg-black/40 text-white/70 opacity-0 group-hover:opacity-100 hover:text-white"
                    }`}
                  >
                    <Star
                      className="h-4 w-4"
                      fill={isFavorite ? "currentColor" : "none"}
                    />
                  </button>
                )}
              </div>
            ) : null;

            if (selectable) {
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelect?.(item)}
                  className={cardClass}
                >
                  {media}
                  {footer}
                </button>
              );
            }

            return (
              <div key={item.id} className={cardClass}>
                {actionsOverlay}
                <button
                  type="button"
                  onClick={() => setPreviewItem(item)}
                  className="block w-full cursor-pointer text-left"
                  aria-label={`Preview ${item.title || item.toolLabel}`}
                >
                  {media}
                </button>
                {footer}
              </div>
            );
          })}
        </div>

        {totalPages > 1 && (
          <div className="mt-8 flex flex-col items-center justify-between gap-3 sm:flex-row">
            <p className="text-xs text-text-disabled">
              {(page - 1) * pageSize + 1}–{Math.min(page * pageSize, total)} of {total}
            </p>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page === 1}
                aria-label="Previous page"
                className="flex h-8 w-8 items-center justify-center rounded-lg border border-white/10 bg-white/[0.03] text-text-secondary transition-colors hover:border-white/25 hover:text-N900 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              {pageWindow(page, totalPages).map((p, i) =>
                p === "ellipsis" ? (
                  <span key={`e${i}`} className="px-1 text-sm text-text-disabled">
                    …
                  </span>
                ) : (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setPage(p)}
                    aria-current={p === page ? "page" : undefined}
                    className={`h-8 min-w-8 rounded-lg border px-2 text-sm transition-colors ${
                      p === page
                        ? "border-white/25 bg-white/10 text-text-primary"
                        : "border-white/10 bg-white/[0.03] text-text-secondary hover:border-white/25 hover:text-N900"
                    }`}
                  >
                    {p}
                  </button>
                )
              )}
              <button
                type="button"
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                disabled={page === totalPages}
                aria-label="Next page"
                className="flex h-8 w-8 items-center justify-center rounded-lg border border-white/10 bg-white/[0.03] text-text-secondary transition-colors hover:border-white/25 hover:text-N900 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>
        )}
        </>
      )}

      {enableTabs && librarySection === "trash" && (serverLibraryCounts?.trash ?? 0) > 0 && (
        <div className="mt-8 flex flex-col items-center gap-3 border-t border-white/10 pt-6">
          <p className="text-xs text-text-disabled">
            Items in Trash are kept for 14 days, then deleted automatically.
          </p>
          <button
            type="button"
            onClick={() => setConfirmEmptyTrash(true)}
            disabled={emptyingTrash}
            className="flex items-center gap-1.5 text-sm px-4 py-2 rounded-radius-xl border border-error/30 bg-error/10 text-error transition-colors hover:bg-error/20 hover:text-error disabled:opacity-50"
          >
            {emptyingTrash ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Trash2 className="h-4 w-4" />
            )}
            Empty Trash
          </button>
        </div>
      )}

      {confirmEmptyTrash && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Confirm empty trash"
          onClick={() => !emptyingTrash && setConfirmEmptyTrash(false)}
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm rounded-2xl border border-white/10 bg-N0 p-6"
          >
            <div className="mb-4 flex items-center gap-3">
              <span className="flex h-10 w-10 items-center justify-center rounded-full bg-error/15 text-error">
                <Trash2 className="h-5 w-5" />
              </span>
              <h3 className="text-base font-semibold text-N900">Empty Trash?</h3>
            </div>
            <p className="mb-6 text-sm text-text-secondary">
              This permanently deletes all {serverLibraryCounts?.trash ?? 0} item
              {(serverLibraryCounts?.trash ?? 0) === 1 ? "" : "s"} in Trash. This can&apos;t be undone.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmEmptyTrash(false)}
                disabled={emptyingTrash}
                className="flex h-9 items-center rounded-radius-xl bg-white/5 px-4 text-sm text-text-secondary transition-colors hover:text-N900 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={emptyTrash}
                disabled={emptyingTrash}
                className="flex h-9 items-center gap-1.5 rounded-radius-xl bg-error px-4 text-sm font-medium text-text-on-solid transition-colors hover:brightness-110 disabled:opacity-50"
              >
                {emptyingTrash ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Trash2 className="h-4 w-4" />
                )}
                Delete permanently
              </button>
            </div>
          </div>
        </div>
      )}

      {openFromQuery && (
        <Suspense fallback={null}>
          <CreationQueryParam onChange={setQueryCreationId} />
        </Suspense>
      )}

      {previewItem && (
        <CreationPreviewModal
          // Remount per asset so the load placeholder and the name draft reset
          // as plain initial state — nothing has to be un-set in an effect.
          key={previewItem.id}
          item={previewItem}
          richUI={richUI}
          isFavorite={favorites.has(previewItem.id)}
          isDownloading={downloadingId === previewItem.id}
          isMutating={mutatingId === previewItem.id}
          onClose={closePreview}
          onPrev={hasPrevPreview ? showPrevPreview : undefined}
          onNext={hasNextPreview ? showNextPreview : undefined}
          onToggleFavorite={toggleFavorite}
          onDownload={downloadItem}
          onTrash={trashItem}
          onRestore={restoreItem}
          onDeleteForever={deleteForever}
          onItemUpdated={applyItemUpdate}
        />
      )}
    </section>
  );
}
