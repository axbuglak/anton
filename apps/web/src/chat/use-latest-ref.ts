import { useEffect, useRef, type RefObject } from "react";

/** Gives long-lived effects and callbacks the newest value without making them re-run. */
export function useLatestRef<T>(value: T): RefObject<T> {
  const ref = useRef(value);
  useEffect(() => {
    ref.current = value;
  });
  return ref;
}
