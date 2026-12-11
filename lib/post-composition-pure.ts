/**
 * How picked media becomes scheduled posts (#513). The scheduler never decides
 * this silently any more: for 2+ items it asks "N separate posts / 1 carousel",
 * and an option it can't offer stays visible with the reason. These rules say
 * when to ask and why an option is unavailable; the UI only renders them.
 */

export type ComposeKind = "video" | "photo";

/** Posts the scheduler handles in one go (SchedulerPageClient's MAX_VIDEOS). */
export const MAX_POSTS = 5;
/** TikTok's photo carousel limit. */
export const MAX_CAROUSEL_PHOTOS = 35;

export interface ComposeOptions {
  /** 2+ items: ask. One item is simply added as a post. */
  needsChoice: boolean;
  separate: { count: number; disabledReason: string | null };
  carousel: { disabledReason: string | null };
}

function fitReason(slotsLeft: number): string {
  return `Only ${slotsLeft} more post${slotsLeft === 1 ? "" : "s"} fit (max ${MAX_POSTS}).`;
}

/** `slotsLeft` = MAX_POSTS minus posts that already hold media. */
export function composeOptions(kinds: ComposeKind[], slotsLeft: number): ComposeOptions {
  const count = kinds.length;
  const full = slotsLeft <= 0 ? `You already have ${MAX_POSTS} posts, the maximum.` : null;

  let separateReason = full;
  if (!separateReason && count > slotsLeft) separateReason = fitReason(slotsLeft);

  let carouselReason = full;
  if (!carouselReason && kinds.some((k) => k === "video")) {
    carouselReason = "Carousels can only hold photos. Your selection includes a video.";
  }
  if (!carouselReason && count < 2) carouselReason = "A carousel needs at least 2 photos.";
  if (!carouselReason && count > MAX_CAROUSEL_PHOTOS) {
    carouselReason = `A carousel holds up to ${MAX_CAROUSEL_PHOTOS} photos.`;
  }

  return {
    needsChoice: count >= 2,
    separate: { count, disabledReason: separateReason },
    carousel: { disabledReason: carouselReason },
  };
}

/**
 * Splitting a carousel of `photoCount` turns one post into `photoCount`, so it
 * fits only if the other posts leave room. Returns why not, or null.
 */
export function splitDisabledReason(photoCount: number, postCount: number): string | null {
  const room = MAX_POSTS - postCount + 1;
  if (photoCount <= room) return null;
  return `Would make ${photoCount} posts, but only ${room} fit (max ${MAX_POSTS}).`;
}

export function postCompositionSelfCheck(): void {
  const assert = (cond: boolean, msg: string) => {
    if (!cond) throw new Error(msg);
  };

  const one = composeOptions(["video"], 5);
  assert(!one.needsChoice, "one item is just added");

  const photos = composeOptions(["photo", "photo", "photo"], 5);
  assert(photos.needsChoice, "2+ items ask");
  assert(photos.separate.disabledReason === null && photos.separate.count === 3, "3 separate posts fit");
  assert(photos.carousel.disabledReason === null, "all photos can be a carousel");

  const mixed = composeOptions(["photo", "video"], 5);
  assert(mixed.carousel.disabledReason?.includes("only hold photos") === true, "a video blocks the carousel, with a reason");
  assert(mixed.separate.disabledReason === null, "mixed can still be separate posts");

  const tight = composeOptions(["photo", "photo", "photo"], 2);
  assert(tight.separate.disabledReason === "Only 2 more posts fit (max 5).", "too many separate posts say how many fit");
  assert(tight.carousel.disabledReason === null, "a carousel uses one slot, so it still fits");

  const full = composeOptions(["photo", "photo"], 0);
  assert(!!full.separate.disabledReason && !!full.carousel.disabledReason, "no slots: both explain");

  const huge = composeOptions(Array<ComposeKind>(36).fill("photo"), 5);
  assert(huge.carousel.disabledReason?.includes("35") === true, "carousel cap");

  assert(splitDisabledReason(3, 2) === null, "3 photos split next to 1 other post fits");
  assert(splitDisabledReason(8, 2) === "Would make 8 posts, but only 4 fit (max 5).", "split over the limit explains");
  assert(splitDisabledReason(5, 1) === null, "a lone 5-photo carousel splits into exactly 5");
}

if (require.main === module) {
  postCompositionSelfCheck();
  console.log("postCompositionSelfCheck: ok");
}
