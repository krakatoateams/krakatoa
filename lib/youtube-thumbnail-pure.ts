/**
 * Decisions for applying a custom YouTube thumbnail after publish (#505).
 *
 * YouTube takes a thumbnail as a separate thumbnails.set call, and for Shorts
 * only once the video has finished processing — longer than the publisher
 * cron can wait in one run. So a published post with a cover is marked
 * `youtube_thumbnail_status = 'pending'` and re-checked on idle cron ticks,
 * like the TikTok share-URL backfill. Split out from
 * lib/youtube-thumbnail-backfill.ts (network + DB) so the rules get a test.
 */

/** Runs on idle ticks whose UTC minute ends in 5 (share-URL backfill takes :x0). */
export function shouldRunYouTubeThumbnailBackfill(nowMs: number): boolean {
  return new Date(nowMs).getUTCMinutes() % 10 === 5;
}

/** Give up on a thumbnail this long after the post's scheduled time. */
export const YOUTUBE_THUMBNAIL_WINDOW_MS = 48 * 60 * 60 * 1000;

/** When YouTube's processing state can't be read, wait this long instead. */
export const YOUTUBE_THUMBNAIL_FALLBACK_WAIT_MS = 10 * 60 * 1000;

/** Uploaded cover images are capped here (YouTube's long-standing thumbnail limit). */
export const COVER_IMAGE_MAX_BYTES = 2 * 1024 * 1024;

/**
 * `processingStatus` is YouTube's processingDetails.processingStatus, or null
 * when it couldn't be read (older grants without youtube.readonly, or any
 * lookup error) — then fall back to waiting a fixed time after the schedule.
 */
export function youtubeThumbnailReady(input: {
  processingStatus: string | null;
  scheduledTimeMs: number;
  nowMs: number;
}): boolean {
  if (input.processingStatus === "succeeded") return true;
  if (input.processingStatus !== null) return false;
  return input.nowMs - input.scheduledTimeMs >= YOUTUBE_THUMBNAIL_FALLBACK_WAIT_MS;
}

export function youtubeThumbnailExpired(scheduledTimeMs: number, nowMs: number): boolean {
  return nowMs - scheduledTimeMs > YOUTUBE_THUMBNAIL_WINDOW_MS;
}

/**
 * thumbnails.set failures: 403 / 400 won't fix themselves (channel not
 * allowed custom thumbnails, bad image); anything else is retried next run.
 */
export function classifyYouTubeThumbnailError(status: number | undefined): {
  terminal: boolean;
  message: string;
} {
  if (status === 403) {
    return {
      terminal: true,
      message:
        "YouTube didn't allow a custom thumbnail for this channel (it usually needs a verified channel). The video is published with YouTube's own thumbnail.",
    };
  }
  if (status === 400) {
    return { terminal: true, message: "YouTube rejected the thumbnail image. The video is published with YouTube's own thumbnail." };
  }
  return { terminal: false, message: "Couldn't set the YouTube thumbnail yet — retrying automatically." };
}

/** FFmpeg -ss value for a cover frame, e.g. 7250 → "7.250". */
export function coverFrameSeconds(ms: number): string {
  return (Math.max(0, Math.round(ms)) / 1000).toFixed(3);
}

export function youtubeThumbnailSelfCheck(): void {
  const assert = (cond: boolean, msg: string) => {
    if (!cond) throw new Error(msg);
  };
  const at = (iso: string) => Date.parse(iso);

  assert(shouldRunYouTubeThumbnailBackfill(at("2026-12-02T08:15:00Z")), "runs on :x5");
  assert(!shouldRunYouTubeThumbnailBackfill(at("2026-12-02T08:10:00Z")), "never on the share-URL :x0 tick");

  const scheduled = at("2026-12-02T08:00:00Z");
  assert(
    youtubeThumbnailReady({ processingStatus: "succeeded", scheduledTimeMs: scheduled, nowMs: scheduled + 60_000 }),
    "processed video is ready",
  );
  assert(
    !youtubeThumbnailReady({ processingStatus: "processing", scheduledTimeMs: scheduled, nowMs: scheduled + 3_600_000 }),
    "still processing is never ready, however long",
  );
  assert(
    !youtubeThumbnailReady({ processingStatus: null, scheduledTimeMs: scheduled, nowMs: scheduled + 5 * 60_000 }),
    "unknown state waits the fallback time",
  );
  assert(
    youtubeThumbnailReady({ processingStatus: null, scheduledTimeMs: scheduled, nowMs: scheduled + 11 * 60_000 }),
    "unknown state proceeds after the fallback time",
  );

  assert(!youtubeThumbnailExpired(scheduled, scheduled + 47 * 3_600_000), "inside the window");
  assert(youtubeThumbnailExpired(scheduled, scheduled + 49 * 3_600_000), "past the window gives up");

  assert(classifyYouTubeThumbnailError(403).terminal, "403 is terminal");
  assert(classifyYouTubeThumbnailError(400).terminal, "400 is terminal");
  assert(!classifyYouTubeThumbnailError(429).terminal, "429 retries");
  assert(!classifyYouTubeThumbnailError(undefined).terminal, "unknown retries");

  assert(coverFrameSeconds(7250) === "7.250", "ms to ffmpeg seconds");
  assert(coverFrameSeconds(-5) === "0.000", "negative clamps to 0");
}

if (require.main === module) {
  youtubeThumbnailSelfCheck();
  console.log("youtubeThumbnailSelfCheck: ok");
}
