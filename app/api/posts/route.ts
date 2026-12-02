import { NextRequest, NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase-server";
import { getCurrentProfile } from "@/lib/profiles-db";
import { getAssetForProfile } from "@/lib/assets-db";
import { isVideoUrlConfirmedMissing, videoObjectExists } from "@/lib/video-storage";
import { classifyPublishPhotoRef } from "@/lib/storage-sign-ownership-pure";
import { schedulePostCreateDenied } from "@/lib/post-ownership-pure";
import {
  assertPathOwnedByUser,
  resolveSignedMediaUrl,
  resolveStoragePath,
} from "@/lib/storage-signed-url";
import { INSTAGRAM_CAROUSEL_MAX_ITEMS } from "@/lib/instagram-publish-pure";

// Longest video either platform accepts (Instagram Reels: 15 min).
const MAX_COVER_TIMESTAMP_MS = 15 * 60 * 1000;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// ── GET /api/posts — return all posts for the current user ────────────────────
export async function GET() {
  const profile = await getCurrentProfile();
  if (!profile) {
    return NextResponse.json({ error: "Not authenticated." }, { status: 401 });
  }

  const { data, error } = await supabaseServer
    .from("posts")
    .select("*")
    .eq("profile_id", profile.id)
    .order("scheduled_time", { ascending: true });

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  const posts = await Promise.all(
    (data ?? []).map(async (row) => {
      const post = row as Record<string, unknown>;
      const raw = post.video_url as string | null;
      const path = resolveStoragePath(null, raw);
      if (!path) return post;
      try {
        const signed = await resolveSignedMediaUrl({
          userId: profile.user_id,
          storagePath: path,
        });
        return signed ? { ...post, video_url: signed } : post;
      } catch (err: unknown) {
        console.warn(
          "[posts] sign video_url failed:",
          path,
          err instanceof Error ? err.message : err,
        );
        return post;
      }
    }),
  );

  return NextResponse.json({ posts });
}

export async function POST(req: NextRequest) {
  try {
    // ── Parse body ────────────────────────────────────────────────────────────
    const body = await req.json();
    const {
      video_url,
      storage_path,
      photo_urls,
      title,
      description,
      tags,
      scheduled_time,
      platform,
      asset_id,
      project_id,
      format,
      tiktok_privacy_level,
      tiktok_brand_organic_toggle,
      tiktok_brand_content_toggle,
      tiktok_disable_comment,
      tiktok_disable_duet,
      tiktok_disable_stitch,
      tiktok_auto_add_music,
      youtube_privacy_status,
      cover_timestamp_ms,
      cover_image_path,
    } = body as {
      video_url?: string;
      storage_path?: string;
      photo_urls?: string[];
      title: string;
      description?: string;
      tags?: string;
      scheduled_time: string;
      platform: string;
      asset_id?: string;
      project_id?: string;
      format?: string;
      tiktok_privacy_level?: string;
      tiktok_brand_organic_toggle?: boolean;
      tiktok_brand_content_toggle?: boolean;
      tiktok_disable_comment?: boolean;
      tiktok_disable_duet?: boolean;
      tiktok_disable_stitch?: boolean;
      tiktok_auto_add_music?: boolean;
      youtube_privacy_status?: string;
      cover_timestamp_ms?: number | null;
      cover_image_path?: string | null;
    };

    // photo_urls (a TikTok photo-post carousel, or an Instagram single-image
    // post — see openspec/changes/connect-instagram) is an alternative to
    // video_url, never both. YouTube has no photo-post concept at all.
    const hasPhotoUrls = Array.isArray(photo_urls) && photo_urls.length > 0;
    if (photo_urls !== undefined) {
      if (
        !Array.isArray(photo_urls) ||
        photo_urls.some((u) => typeof u !== "string" || !u.trim())
      ) {
        return NextResponse.json(
          { error: "photo_urls must be an array of non-empty URL strings." },
          { status: 400 },
        );
      }
      if (photo_urls.length > 35) {
        return NextResponse.json(
          { error: "photo_urls supports at most 35 photos." },
          { status: 400 },
        );
      }
      if (hasPhotoUrls && platform !== "tiktok" && platform !== "instagram") {
        return NextResponse.json(
          { error: "photo_urls is only supported for platform \"tiktok\" or \"instagram\"." },
          { status: 400 },
        );
      }
      // Instagram carousel — bounded to Meta's own documented max (see
      // lib/instagram.ts's INSTAGRAM_CAROUSEL_MAX_ITEMS), lower than
      // TikTok's 35. Reject outright rather than silently truncating, which
      // would be a confusing surprise discovered only after scheduling.
      if (platform === "instagram" && photo_urls.length > INSTAGRAM_CAROUSEL_MAX_ITEMS) {
        return NextResponse.json(
          { error: `Instagram carousels support at most ${INSTAGRAM_CAROUSEL_MAX_ITEMS} photos.` },
          { status: 400 },
        );
      }
    }

    // Publish format is optional; only persist a recognized value, otherwise
    // leave it null (unknown). Never fail the request over a bad format.
    const normalizedFormat = format === "short" || format === "video" ? format : null;

    // TikTok-only fields. The privacy level must be one the user's own account
    // actually offers (never defaulted — see design.md Decision 4); unlike
    // `format`, an invalid privacy level fails the request rather than being
    // silently dropped, since publishing without it is not a safe fallback.
    const TIKTOK_PRIVACY_LEVELS = new Set([
      "PUBLIC_TO_EVERYONE",
      "MUTUAL_FOLLOW_FRIENDS",
      "FOLLOWER_OF_CREATOR",
      "SELF_ONLY",
    ]);
    if (platform === "tiktok") {
      if (!tiktok_privacy_level || !TIKTOK_PRIVACY_LEVELS.has(tiktok_privacy_level)) {
        return NextResponse.json(
          { error: "tiktok_privacy_level is required and must be a valid TikTok privacy level." },
          { status: 400 },
        );
      }
      // Branded content must be publicly viewable — TikTok requires this for
      // its Commercial Content Library. Reject the combination outright rather
      // than silently dropping the disclosure flag (see design.md Decision 4a).
      if (tiktok_brand_content_toggle && tiktok_privacy_level === "SELF_ONLY") {
        return NextResponse.json(
          { error: "Branded content cannot be posted with SELF_ONLY privacy — TikTok requires it to be publicly viewable." },
          { status: 400 },
        );
      }
    }

    // YouTube-only field. Unlike TikTok's privacy level, "public" is a safe,
    // pre-existing default (that was the prior hardcoded behavior), so an
    // omitted value defaults rather than rejecting the request.
    const YOUTUBE_PRIVACY_STATUSES = new Set(["public", "unlisted", "private"]);
    if (platform === "youtube" && youtube_privacy_status !== undefined && !YOUTUBE_PRIVACY_STATUSES.has(youtube_privacy_status)) {
      return NextResponse.json(
        { error: "youtube_privacy_status must be one of: public, unlisted, private." },
        { status: 400 },
      );
    }

    // Optional platform linkage. Validate UUID format up front so malformed ids
    // return 400 instead of a Postgres uuid-cast 500 later.
    if (asset_id !== undefined && asset_id !== null && !UUID_RE.test(String(asset_id))) {
      return NextResponse.json({ error: "asset_id must be a valid UUID." }, { status: 400 });
    }
    if (project_id !== undefined && project_id !== null && !UUID_RE.test(String(project_id))) {
      return NextResponse.json({ error: "project_id must be a valid UUID." }, { status: 400 });
    }
    // ── Resolve profile (auth + ownership boundary) ───────────────────────────
    // profile_id is the platform ownership boundary. It is always server-derived;
    // never trust a client-provided profile_id. A session is required even for
    // hosted http video_url (no storage/asset linkage) so cron cannot pick up
    // ownerless scheduled rows.
    const profile = await getCurrentProfile();
    const createDenied = schedulePostCreateDenied(Boolean(profile));
    if (!profile || createDenied) {
      return NextResponse.json(
        { error: createDenied?.error ?? "Not authenticated." },
        { status: createDenied?.status ?? 401 },
      );
    }
    const profileId = profile.id;
    const userId = profile.user_id;

    // ── Verify optional project ownership ─────────────────────────────────────
    let verifiedProjectId: string | null = null;
    if (project_id && profileId) {
      const { data: project } = await supabaseServer
        .from("projects")
        .select("id")
        .eq("id", project_id)
        .eq("profile_id", profileId)
        .is("deleted_at", null)
        .maybeSingle();
      if (!project) {
        return NextResponse.json({ error: "Project not found." }, { status: 404 });
      }
      verifiedProjectId = project.id as string;
    }

    // ── Verify optional asset ownership + derive media URL ────────────────────
    let verifiedAssetId: string | null = null;
    let assetStoragePath: string | null = null;
    if (asset_id && profileId) {
      const asset = await getAssetForProfile(profileId, asset_id);
      if (!asset || asset.deleted_at) {
        return NextResponse.json({ error: "Asset not found." }, { status: 404 });
      }
      if (asset.status !== "ready") {
        return NextResponse.json({ error: "Asset is not ready." }, { status: 409 });
      }
      verifiedAssetId = asset.id;
      assetStoragePath = asset.storage_path;
    }

    // ── Resolve storage path (preferred) or legacy http URL ───────────────────
    const resolvedPath = resolveStoragePath(
      storage_path?.trim() || assetStoragePath,
      video_url,
    );
    const legacyHttpUrl =
      !resolvedPath && typeof video_url === "string" && video_url.trim().startsWith("http")
        ? video_url.trim()
        : null;

    if ((platform === "tiktok" || platform === "instagram") && hasPhotoUrls && (!!resolvedPath || !!legacyHttpUrl)) {
      return NextResponse.json(
        { error: "A post can't mix photos and video — please choose one or the other." },
        { status: 400 },
      );
    }

    if ((!resolvedPath && !legacyHttpUrl && !hasPhotoUrls) || !title || !scheduled_time || !platform) {
      return NextResponse.json(
        {
          error:
            "storage_path (or video_url), photo_urls (TikTok or Instagram photo post), title, scheduled_time and platform are required.",
        },
        { status: 400 },
      );
    }

    // ── Reject scheduling a video that's already gone from storage ────────────
    if (resolvedPath) {
      if (!userId) {
        return NextResponse.json({ error: "Not authenticated." }, { status: 401 });
      }
      try {
        await assertPathOwnedByUser(resolvedPath, userId);
      } catch (e: unknown) {
        const message = e instanceof Error ? e.message : "Forbidden.";
        const status = /invalid storage/i.test(message) ? 400 : 403;
        return NextResponse.json({ error: message }, { status });
      }
      const exists = await videoObjectExists(resolvedPath);
      if (exists === false) {
        return NextResponse.json(
          { error: "Video file no longer exists in storage. Please re-upload or regenerate the video." },
          { status: 422 },
        );
      }
    } else if (legacyHttpUrl && (await isVideoUrlConfirmedMissing(legacyHttpUrl))) {
      return NextResponse.json(
        { error: "Video file no longer exists in storage. Please re-upload or regenerate the video." },
        { status: 422 },
      );
    }

    let ownedPhotoUrls: string[] | null = null;
    if (hasPhotoUrls) {
      if (!userId) {
        return NextResponse.json({ error: "Not authenticated." }, { status: 401 });
      }
      ownedPhotoUrls = [];
      for (const raw of photo_urls!) {
        const classified = classifyPublishPhotoRef(raw, userId);
        if (!classified.ok) {
          const status = classified.reason === "unowned" ? 403 : 400;
          return NextResponse.json(
            { error: classified.reason === "unowned" ? "Forbidden" : "Invalid photo path." },
            { status },
          );
        }
        try {
          await assertPathOwnedByUser(classified.path, userId);
        } catch (e: unknown) {
          const message = e instanceof Error ? e.message : "Forbidden.";
          const status = /invalid storage/i.test(message) ? 400 : 403;
          return NextResponse.json({ error: message }, { status });
        }
        ownedPhotoUrls.push(classified.path);
      }
    }

    // Persist storage path in video_url when ours; legacy http URLs unchanged.
    const persistedVideoRef = resolvedPath ?? legacyHttpUrl ?? null;

    // ── Insert post ───────────────────────────────────────────────────────────
    const insertRow: Record<string, unknown> = {
      user_id: userId,
      title,
      description: description ?? "",
      tags: tags ?? "",
      scheduled_time,
      platform,
      status: "scheduled",
    };
    if (persistedVideoRef) insertRow.video_url = persistedVideoRef;
    if (profileId) insertRow.profile_id = profileId;
    if (verifiedProjectId) insertRow.project_id = verifiedProjectId;
    if (verifiedAssetId) insertRow.asset_id = verifiedAssetId;
    if (normalizedFormat) insertRow.format = normalizedFormat;
    if (platform === "youtube") {
      insertRow.youtube_privacy_status = YOUTUBE_PRIVACY_STATUSES.has(youtube_privacy_status ?? "")
        ? youtube_privacy_status
        : "public";
    }
    if (platform === "tiktok") {
      insertRow.tiktok_privacy_level = tiktok_privacy_level;
      insertRow.tiktok_brand_organic_toggle = Boolean(tiktok_brand_organic_toggle);
      insertRow.tiktok_brand_content_toggle = Boolean(tiktok_brand_content_toggle);
      insertRow.tiktok_disable_comment = Boolean(tiktok_disable_comment);
      // Duet/Stitch are not a photo-post concept at all — derived
      // server-side rather than trusted from the client, alongside the
      // client never rendering those controls for a photo post and
      // lib/tiktok.ts's initPhotoPost hardcoding them too. Three independent
      // layers agreeing beats one implicit default.
      insertRow.tiktok_disable_duet = hasPhotoUrls ? true : Boolean(tiktok_disable_duet);
      insertRow.tiktok_disable_stitch = hasPhotoUrls ? true : Boolean(tiktok_disable_stitch);
      // Photo-post-only concept (see lib/tiktok.ts's initPhotoPost) — null
      // for a video post rather than a meaningless true/false. Missing/
      // undefined defaults to true, matching the previously-hardcoded
      // behavior for anyone whose client hasn't sent an explicit choice.
      insertRow.tiktok_auto_add_music = hasPhotoUrls ? Boolean(tiktok_auto_add_music ?? true) : null;
      if (ownedPhotoUrls) insertRow.photo_urls = ownedPhotoUrls;
    }
    // Chosen cover frame (#505): milliseconds into the video, used by TikTok
    // (video_cover_timestamp_ms), Instagram Reels (thumb_offset) and, cut to
    // an image, the YouTube thumbnail. Video posts only; anything that isn't a
    // sane whole number is dropped (the platform then picks its own cover,
    // today's behavior) rather than failing.
    if (
      !hasPhotoUrls &&
      typeof cover_timestamp_ms === "number" &&
      Number.isInteger(cover_timestamp_ms) &&
      cover_timestamp_ms >= 0 &&
      cover_timestamp_ms <= MAX_COVER_TIMESTAMP_MS
    ) {
      insertRow.cover_timestamp_ms = cover_timestamp_ms;
    }
    // Uploaded cover image (#505): YouTube thumbnail + Instagram Reels cover.
    // TikTok's API has no image cover, so it's never stored on a TikTok row.
    if ((platform === "youtube" || platform === "instagram") && !hasPhotoUrls && cover_image_path) {
      if (!userId) {
        return NextResponse.json({ error: "Not authenticated." }, { status: 401 });
      }
      const classified = classifyPublishPhotoRef(cover_image_path, userId);
      if (!classified.ok) {
        return NextResponse.json(
          { error: classified.reason === "unowned" ? "Forbidden" : "Invalid cover image path." },
          { status: classified.reason === "unowned" ? 403 : 400 },
        );
      }
      try {
        await assertPathOwnedByUser(classified.path, userId);
      } catch {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
      insertRow.cover_image_path = classified.path;
    }
    // Instagram has no privacy-level/disclosure-toggle equivalent — just the
    // shared photo_urls column (validated above against INSTAGRAM_CAROUSEL_MAX_ITEMS).
    if (platform === "instagram" && ownedPhotoUrls) {
      insertRow.photo_urls = ownedPhotoUrls;
    }

    const { data, error } = await supabaseServer
      .from("posts")
      .insert(insertRow)
      .select()
      .single();

    if (error) {
      console.error("[posts] insert failed:", error.message);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ success: true, post: data });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Unexpected error.";
    console.error("[posts] unexpected:", err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
