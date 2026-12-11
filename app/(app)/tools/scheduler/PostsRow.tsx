"use client";

/**
 * "Posts n/5" row (#513): always shows how many posts are being made and what
 * each one is, so nothing is added or merged out of sight. A chip jumps to its
 * post; "+ Add post" is the only way to add one.
 */

import { Film, Image as ImageIcon, Images, Plus } from "lucide-react";
import { MAX_POSTS } from "@/lib/post-composition-pure";

export type PostChip = {
  id: string;
  kind: "video" | "photo" | "carousel";
  photoCount: number;
};

function chipLabel(c: PostChip): string {
  if (c.kind === "carousel") return `Carousel · ${c.photoCount} photos`;
  return c.kind === "video" ? "Video" : "Photo";
}

export function PostsRow({
  chips,
  onOpen,
  onAdd,
}: {
  chips: PostChip[];
  onOpen: (id: string) => void;
  onAdd: () => void;
}) {
  const full = chips.length >= MAX_POSTS;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-white/10 bg-white/5 px-3 py-2.5">
      <span className="mr-1 text-xs font-semibold text-text-secondary">
        Posts {chips.length}/{MAX_POSTS}
      </span>
      {chips.map((c, i) => {
        const Icon = c.kind === "video" ? Film : c.kind === "carousel" ? Images : ImageIcon;
        return (
          <button
            key={c.id}
            type="button"
            onClick={() => onOpen(c.id)}
            className="flex cursor-pointer items-center gap-2 rounded-lg border border-white/10 bg-white/5 py-1.5 pl-2 pr-3 text-left transition-colors hover:border-white/30 hover:bg-white/10"
          >
            <Icon className="h-4 w-4 shrink-0 text-text-secondary" aria-hidden />
            <span className="leading-tight">
              <span className="block text-xs font-semibold text-N900">Post {i + 1}</span>
              <span className="block text-[11px] normal-case text-text-disabled">{chipLabel(c)}</span>
            </span>
          </button>
        );
      })}
      <button
        type="button"
        onClick={onAdd}
        disabled={full}
        className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-dashed border-white/20 px-3 py-2 text-xs font-medium text-text-secondary transition-colors hover:border-white/40 hover:text-N900 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <Plus className="h-3.5 w-3.5" aria-hidden />
        Add post
      </button>
      {full && (
        <span className="text-[11px] text-text-disabled">You already have {MAX_POSTS} posts, the maximum.</span>
      )}
    </div>
  );
}
