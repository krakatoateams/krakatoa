/**
 * Applies a scheduled post's chosen cover as its YouTube thumbnail (#505),
 * after the video is published and YouTube has finished processing it. See
 * lib/youtube-thumbnail-pure.ts for the rules and cadence.
 *
 * Never changes a post's status or re-uploads: it only settles
 * youtube_thumbnail_status from pending to set/failed. A failure never
 * unpublishes anything — the video keeps YouTube's own thumbnail.
 */

import "server-only";

import { supabaseServer } from "@/lib/supabase-server";
import { downloadMedia } from "@/lib/media-storage";
import { extractFrameJpeg } from "@/lib/rendi";
import { assertPathOwnedByUser, resolveStoragePath, signOwnedStoragePathForPublish } from "@/lib/storage-signed-url";
import { cleanupPostVideo } from "@/lib/post-storage-cleanup";
import { cronErrorLogSafe } from "@/lib/cron-publish-pure";
import { getYouTubeProcessingStatus, setYouTubeThumbnail, youtubeErrorStatus } from "@/lib/youtube";
import {
  classifyYouTubeThumbnailError,
  coverFrameSeconds,
  shouldRunYouTubeThumbnailBackfill,
  youtubeThumbnailExpired,
  youtubeThumbnailReady,
} from "@/lib/youtube-thumbnail-pure";

type PendingPost = {
  id: string;
  user_id: string;
  youtube_video_id: string;
  cover_image_path: string | null;
  cover_timestamp_ms: number | null;
  video_url: string | null;
  asset_id: string | null;
  scheduled_time: string;
};

function imageMime(bytes: Uint8Array): "image/jpeg" | "image/png" | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  return null;
}

async function coverImage(post: PendingPost): Promise<{ image: Buffer; mimeType: "image/jpeg" | "image/png" }> {
  if (post.cover_image_path) {
    await assertPathOwnedByUser(post.cover_image_path, post.user_id);
    const { data, error } = await downloadMedia(post.cover_image_path);
    if (error || !data) throw new Error("Cover image no longer exists in storage.");
    const bytes = new Uint8Array(await data.arrayBuffer());
    const mimeType = imageMime(bytes);
    if (!mimeType) throw Object.assign(new Error("Cover image must be JPEG or PNG."), { response: { status: 400 } });
    return { image: Buffer.from(bytes), mimeType };
  }

  // A picked frame: cut it from the source video, which the publish step
  // deliberately kept for this (see the YouTube branch of app/api/cron/route.ts).
  const sourcePath = resolveStoragePath(null, post.video_url);
  if (!sourcePath || post.cover_timestamp_ms === null) {
    throw Object.assign(new Error("Source video is no longer available for the cover frame."), {
      response: { status: 400 },
    });
  }
  const sourceUrl = await signOwnedStoragePathForPublish(sourcePath, post.user_id);
  // ~30s of Rendi polling keeps this inside the cron's 60s budget; a slow
  // render just leaves the post pending for the next run.
  const frameUrl = await extractFrameJpeg(sourceUrl, coverFrameSeconds(post.cover_timestamp_ms), { maxAttempts: 10 });
  const res = await fetch(frameUrl);
  if (!res.ok) throw new Error(`Couldn't download the cover frame (${res.status}).`);
  return { image: Buffer.from(await res.arrayBuffer()), mimeType: "image/jpeg" };
}

async function settle(post: PendingPost, status: "set" | "failed", error: string | null): Promise<void> {
  const { data } = await supabaseServer
    .from("posts")
    .update({ youtube_thumbnail_status: status, youtube_thumbnail_error: error })
    .eq("id", post.id)
    .eq("youtube_thumbnail_status", "pending")
    .select("id")
    .maybeSingle();
  // The publish step skipped source cleanup for a frame cover; do it now.
  if (data && post.video_url) await cleanupPostVideo(post.id, post.video_url, post.asset_id);
}

export async function applyPendingYouTubeThumbnails(nowMs: number): Promise<number> {
  if (!shouldRunYouTubeThumbnailBackfill(nowMs)) return 0;

  const { data: posts, error } = await supabaseServer
    .from("posts")
    .select("id, user_id, youtube_video_id, cover_image_path, cover_timestamp_ms, video_url, asset_id, scheduled_time")
    .eq("platform", "youtube")
    .eq("status", "published")
    .eq("youtube_thumbnail_status", "pending")
    .not("youtube_video_id", "is", null)
    .order("scheduled_time", { ascending: true })
    // One per tick: a frame cover means a Rendi render plus an upload.
    .limit(1);
  if (error) {
    console.warn("[cron] YouTube thumbnail query failed:", error.message);
    return 0;
  }

  let applied = 0;
  for (const post of (posts ?? []) as PendingPost[]) {
    const scheduledTimeMs = Date.parse(post.scheduled_time);
    try {
      if (youtubeThumbnailExpired(scheduledTimeMs, nowMs)) {
        await settle(post, "failed", "Gave up setting the YouTube thumbnail after 48 hours.");
        continue;
      }

      const { data: token } = await supabaseServer
        .from("platform_tokens")
        .select("refresh_token")
        .eq("user_id", post.user_id)
        .eq("platform", "youtube")
        .maybeSingle();
      if (!token?.refresh_token) {
        await settle(post, "failed", "YouTube is no longer connected, so the thumbnail couldn't be set.");
        continue;
      }

      const processingStatus = await getYouTubeProcessingStatus(token.refresh_token, post.youtube_video_id);
      if (!youtubeThumbnailReady({ processingStatus, scheduledTimeMs, nowMs })) continue;

      const { image, mimeType } = await coverImage(post);
      await setYouTubeThumbnail({ refreshToken: token.refresh_token, videoId: post.youtube_video_id, image, mimeType });
      await settle(post, "set", null);
      applied++;
      console.log(`[cron] ✓ YouTube thumbnail set for post ${post.id}`);
    } catch (err) {
      const cls = classifyYouTubeThumbnailError(youtubeErrorStatus(err));
      console.warn(`[cron] Post ${post.id} — YouTube thumbnail (non-blocking):`, cronErrorLogSafe(err));
      if (cls.terminal) await settle(post, "failed", cls.message);
    }
  }
  return applied;
}
