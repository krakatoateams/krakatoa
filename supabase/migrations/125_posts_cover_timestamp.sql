-- Video cover (thumbnail) choice for scheduled posts (#505). Additive and
-- idempotent. All nullable: null = let the platform pick (previous behavior).
--
--   cover_timestamp_ms       frame in ms into the video. TikTok
--                            post_info.video_cover_timestamp_ms, Instagram
--                            Reels thumb_offset, and (cut to a JPEG via
--                            Rendi) the YouTube thumbnail.
--   cover_image_path         owner-scoped storage path of an uploaded cover
--                            image. Instagram Reels cover_url and the YouTube
--                            thumbnail; TikTok's API has no image cover, so
--                            TikTok keeps using cover_timestamp_ms.
--   youtube_thumbnail_status pending | set | failed. Set to pending when a
--                            published YouTube post has a cover; the
--                            publisher cron applies it once YouTube finishes
--                            processing (lib/youtube-thumbnail-backfill.ts).
--   youtube_thumbnail_error  why it failed (e.g. channel not allowed custom
--                            thumbnails); the post itself stays published.

alter table posts add column if not exists cover_timestamp_ms integer;
alter table posts add column if not exists cover_image_path text;
alter table posts add column if not exists youtube_thumbnail_status text;
alter table posts add column if not exists youtube_thumbnail_error text;

comment on column posts.cover_timestamp_ms is
  'Cover frame in ms into the video (TikTok video_cover_timestamp_ms / Instagram thumb_offset / YouTube thumbnail frame); null = platform default.';
comment on column posts.cover_image_path is
  'Owner-scoped storage path of an uploaded cover image (Instagram cover_url / YouTube thumbnail); null = none.';
comment on column posts.youtube_thumbnail_status is
  'pending | set | failed — custom YouTube thumbnail applied after processing; null = no custom thumbnail requested.';
comment on column posts.youtube_thumbnail_error is
  'Reason a custom YouTube thumbnail could not be set; the video itself stays published.';
