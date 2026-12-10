"use client";

/**
 * "How should these N items be posted?" (#513). Shown for 2+ items picked
 * from My Assets or dropped from the device, instead of the scheduler deciding
 * on its own. Two equal choices, nothing pre-selected; one that can't be used
 * stays visible, disabled, with the reason (lib/post-composition-pure.ts).
 */

import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Images, LayoutGrid, X } from "lucide-react";
import { composeOptions, type ComposeKind } from "@/lib/post-composition-pure";

export function PostChoiceDialog({
  kinds,
  slotsLeft,
  onSeparate,
  onCarousel,
  onCancel,
}: {
  kinds: ComposeKind[];
  slotsLeft: number;
  onSeparate: () => void;
  onCarousel: () => void;
  onCancel: () => void;
}) {
  const opts = composeOptions(kinds, slotsLeft);
  const count = kinds.length;
  const photosOnly = kinds.every((k) => k === "photo");
  const noun = photosOnly ? "photos" : "items";

  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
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

  if (typeof document === "undefined") return null;

  const card = (disabled: boolean) =>
    `flex w-full flex-col gap-1.5 rounded-xl border p-4 text-left transition-colors ${
      disabled
        ? "cursor-not-allowed border-white/10 bg-white/[0.02] opacity-60"
        : "cursor-pointer border-white/15 bg-white/5 hover:border-white/40 hover:bg-white/10"
    }`;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="post-choice-title"
      className="fixed inset-0 z-[100] flex items-end justify-center sm:items-center sm:p-4"
    >
      <div aria-hidden onClick={onCancel} className="absolute inset-0 bg-N0/70 backdrop-blur-sm" />
      <div className="relative z-10 w-full max-w-lg rounded-t-2xl border border-white/10 bg-N50 p-5 shadow-2xl shadow-N0/50 sm:rounded-2xl">
        <div className="mb-4 flex items-start justify-between gap-3">
          <h2 id="post-choice-title" className="text-base font-semibold text-N900">
            How should these {count} {noun} be posted?
          </h2>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Cancel"
            className="cursor-pointer rounded-lg p-1.5 text-text-secondary hover:bg-white/10 hover:text-N900"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <button
            type="button"
            disabled={!!opts.separate.disabledReason}
            onClick={onSeparate}
            className={card(!!opts.separate.disabledReason)}
          >
            <LayoutGrid className="h-5 w-5 text-text-secondary" aria-hidden />
            <span className="text-sm font-semibold text-N900">{count} separate posts</span>
            <span className="text-xs normal-case leading-relaxed text-text-secondary">
              Each one becomes its own post, spread over its own time slot.
            </span>
            {opts.separate.disabledReason && (
              <span className="text-xs normal-case text-warning">{opts.separate.disabledReason}</span>
            )}
          </button>
          <button
            type="button"
            disabled={!!opts.carousel.disabledReason}
            onClick={onCarousel}
            className={card(!!opts.carousel.disabledReason)}
          >
            <Images className="h-5 w-5 text-text-secondary" aria-hidden />
            <span className="text-sm font-semibold text-N900">1 carousel</span>
            <span className="text-xs normal-case leading-relaxed text-text-secondary">
              All photos in one swipeable post, in the order you picked them.
            </span>
            {opts.carousel.disabledReason && (
              <span className="text-xs normal-case text-warning">{opts.carousel.disabledReason}</span>
            )}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
