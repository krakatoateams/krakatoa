/**
 * Rules for the scheduler's cover editor (#505): which cover each platform
 * will actually use, the shape it is shown in, and the filmstrip maths.
 *
 * One cover choice serves three platforms with different abilities: TikTok's
 * API only takes a frame (video_cover_timestamp_ms), while Instagram
 * (cover_url) and YouTube (thumbnails.set) also take an uploaded image. The
 * previews make that visible instead of explaining it in a long hint.
 */

export type CoverPlatform = "youtube" | "tiktok" | "instagram";
export type CoverFormat = "short" | "video";

export interface CoverChoice {
  /** Picked frame in ms, or null when none was picked. */
  frameMs: number | null;
  hasImage: boolean;
  /**
   * TikTok privacy is "Only me". TikTok then keeps the first frame whatever
   * cover is sent (undocumented, confirmed live 2026-12-04, #511): the same
   * request applies the cover on an "Everyone" post.
   */
  tiktokSelfOnly?: boolean;
}

export type CoverSelection = "auto" | "frame" | "image";

export type PlatformCoverSource =
  | { kind: "image" }
  /**
   * auto = no frame was picked, so the platform chooses (shown as the first frame).
   * selfOnly = TikTok "Only me": the first frame regardless of the choice.
   */
  | { kind: "frame"; ms: number; auto: boolean; selfOnly?: boolean };

export function coverSelection(choice: CoverChoice): CoverSelection {
  if (choice.hasImage) return "image";
  return choice.frameMs === null ? "auto" : "frame";
}

export function platformCoverSource(platform: CoverPlatform, choice: CoverChoice): PlatformCoverSource {
  if (platform === "tiktok" && choice.tiktokSelfOnly) return { kind: "frame", ms: 0, auto: true, selfOnly: true };
  if (platform !== "tiktok" && choice.hasImage) return { kind: "image" };
  return { kind: "frame", ms: choice.frameMs ?? 0, auto: choice.frameMs === null };
}

/**
 * Where the cover is most visible on each platform, as width/height. TikTok
 * and Instagram profile grids show a centre 3:4 crop; YouTube shows Shorts
 * at 9:16 and regular videos at 16:9. Approximate: platforms change layouts.
 */
export function platformPreviewShape(
  platform: CoverPlatform,
  format: CoverFormat,
): { w: number; h: number; where: string } {
  if (platform === "youtube") {
    return format === "short" ? { w: 9, h: 16, where: "Shorts feed" } : { w: 16, h: 9, where: "Video list" };
  }
  return { w: 3, h: 4, where: "Profile grid" };
}

/** Centre times (seconds) of `count` evenly spaced filmstrip frames. */
export function filmstripTimes(durationSec: number, count: number): number[] {
  if (!Number.isFinite(durationSec) || durationSec <= 0 || count <= 0) return [];
  return Array.from({ length: count }, (_, i) => ((i + 0.5) / count) * durationSec);
}

/** Pointer position along the filmstrip (0..1) to a frame in whole ms. */
export function frameMsAtFraction(fraction: number, durationSec: number): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return 0;
  const f = Math.min(1, Math.max(0, fraction));
  // Stay a hair before the end: seeking to exactly `duration` shows no frame.
  return Math.round(Math.min(f * durationSec, Math.max(0, durationSec - 0.05)) * 1000);
}

/** "0:07.2" — tenths matter when choosing a frame. */
export function fmtCoverTime(ms: number): string {
  const total = Math.max(0, ms) / 1000;
  const m = Math.floor(total / 60);
  const s = total - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, "0")}`;
}

export function coverPreviewSelfCheck(): void {
  const assert = (cond: boolean, msg: string) => {
    if (!cond) throw new Error(msg);
  };

  assert(coverSelection({ frameMs: null, hasImage: false }) === "auto", "nothing picked is auto");
  assert(coverSelection({ frameMs: 7000, hasImage: false }) === "frame", "a frame");
  assert(coverSelection({ frameMs: 7000, hasImage: true }) === "image", "an image wins the selection");

  const withImage = { frameMs: 7250, hasImage: true };
  const tt = platformCoverSource("tiktok", withImage);
  assert(tt.kind === "frame" && tt.ms === 7250 && !tt.auto, "TikTok never uses the image, keeps the frame");
  assert(platformCoverSource("instagram", withImage).kind === "image", "Instagram uses the image");
  assert(platformCoverSource("youtube", withImage).kind === "image", "YouTube uses the image");
  const ttAuto = platformCoverSource("tiktok", { frameMs: null, hasImage: true });
  assert(ttAuto.kind === "frame" && ttAuto.auto && ttAuto.ms === 0, "image without a frame leaves TikTok on auto");

  const selfOnly = platformCoverSource("tiktok", { frameMs: 7250, hasImage: false, tiktokSelfOnly: true });
  assert(selfOnly.kind === "frame" && selfOnly.ms === 0 && selfOnly.selfOnly === true, "TikTok Only me shows the first frame");
  assert(
    platformCoverSource("youtube", { frameMs: 7250, hasImage: false, tiktokSelfOnly: true }).kind === "frame" &&
      (platformCoverSource("youtube", { frameMs: 7250, hasImage: false, tiktokSelfOnly: true }) as { ms: number }).ms === 7250,
    "TikTok privacy never affects other platforms",
  );

  assert(platformPreviewShape("tiktok", "short").h === 4, "TikTok grid is 3:4");
  assert(platformPreviewShape("youtube", "short").h === 16, "Shorts are 9:16");
  assert(platformPreviewShape("youtube", "video").w === 16, "videos are 16:9");

  const times = filmstripTimes(8, 4);
  assert(times.join(",") === "1,3,5,7", "frame centres");
  assert(filmstripTimes(Infinity, 4).length === 0 && filmstripTimes(0, 4).length === 0, "unknown duration: no strip");

  assert(frameMsAtFraction(0.5, 10) === 5000, "middle");
  assert(frameMsAtFraction(-1, 10) === 0, "clamped at start");
  assert(frameMsAtFraction(2, 10) === 9950, "clamped just before the end");

  assert(fmtCoverTime(7250) === "0:07.3", "tenths");
  assert(fmtCoverTime(65000) === "1:05.0", "minutes");
}

if (require.main === module) {
  coverPreviewSelfCheck();
  console.log("coverPreviewSelfCheck: ok");
}
