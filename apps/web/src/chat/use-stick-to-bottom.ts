import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { NEAR_BOTTOM_PX } from "./limits.js";

export interface StickToBottom {
  /** Attach to the scrolling element. */
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  /** Attach to the single child that holds all content, so growth without a render is seen. */
  readonly contentRef: RefObject<HTMLDivElement | null>;
  /** Wire to the element's `onScroll`. Tracks whether the user is within NEAR_BOTTOM_PX of the end. */
  readonly onScroll: () => void;
  /** False after the user scrolled up: the "jump to latest" control shows then. */
  readonly isNearBottom: boolean;
  readonly scrollToBottom: () => void;
}

function distanceFromBottom(element: HTMLElement): number {
  return element.scrollHeight - element.scrollTop - element.clientHeight;
}

/**
 * Keeps the list pinned to the newest content while the user is near the bottom and leaves the
 * scroll position alone once they scrolled up. `contentVersion` is any value that changes when
 * content was added or grew (for example the last message's text length plus the message count).
 * `isLoading` marks a conversation switch: the new conversation starts pinned.
 *
 * Every scroll is instant. A smooth scroll would fire scroll events mid-animation that read as
 * "the user scrolled up" and unpin the list, so there is nothing to animate and nothing to
 * adapt to prefers-reduced-motion.
 */
export function useStickToBottom(contentVersion: unknown, isLoading: boolean): StickToBottom {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  // A ref, not state: the layout effect must read the latest value without re-running on it.
  const isStuckRef = useRef(true);
  const [isNearBottom, setIsNearBottom] = useState(true);

  const onScroll = useCallback((): void => {
    const element = scrollRef.current;
    if (element === null) return;
    const near = distanceFromBottom(element) <= NEAR_BOTTOM_PX;
    isStuckRef.current = near;
    setIsNearBottom(near);
  }, []);

  const scrollToBottom = useCallback((): void => {
    isStuckRef.current = true;
    setIsNearBottom(true);
    const element = scrollRef.current;
    if (element !== null) element.scrollTop = element.scrollHeight;
  }, []);

  // A new conversation must not inherit "the user scrolled up" from the previous one.
  useLayoutEffect(() => {
    if (!isLoading) return;
    isStuckRef.current = true;
    setIsNearBottom(true);
  }, [isLoading]);

  // Before paint, so a growing answer never flashes at the wrong offset.
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element === null || !isStuckRef.current) return;
    element.scrollTop = element.scrollHeight;
  }, [contentVersion]);

  // Content can change height without a render: a code block rewrapping, fonts loading, the
  // window resizing. Re-pin then, but only while pinned.
  useEffect(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    // jsdom and some embedded webviews have no ResizeObserver: pinning on render still works.
    if (scroller === null || typeof globalThis.ResizeObserver !== "function") return;
    const observer = new globalThis.ResizeObserver(() => {
      if (isStuckRef.current) scroller.scrollTop = scroller.scrollHeight;
    });
    observer.observe(scroller);
    if (content !== null) observer.observe(content);
    return () => {
      observer.disconnect();
    };
  }, []);

  return { scrollRef, contentRef, onScroll, isNearBottom, scrollToBottom };
}
