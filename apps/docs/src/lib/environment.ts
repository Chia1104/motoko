import { useEffect, useState, useSyncExternalStore } from "react";

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function subscribeReducedMotion(onChange: () => void) {
  const query = window.matchMedia(REDUCED_MOTION_QUERY);
  query.addEventListener("change", onChange);

  return () => query.removeEventListener("change", onChange);
}

/** Whether the reader asked for less motion; loops then hold their last frame. */
export function useReducedMotion(): boolean {
  return useSyncExternalStore(
    subscribeReducedMotion,
    () => window.matchMedia(REDUCED_MOTION_QUERY).matches,
    () => false,
  );
}

// The theme switches by a class on the root element, which swaps the custom properties.
function subscribeTheme(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });

  return () => observer.disconnect();
}

/** A colour token of the current theme, read from the stylesheet for what paints outside CSS; `null` on the server. */
export function useThemeColor(property: string): string | null {
  return useSyncExternalStore(
    subscribeTheme,
    () => getComputedStyle(document.documentElement).getPropertyValue(property).trim(),
    () => null,
  );
}

/**
 * Whether the page has hydrated and gone idle. The shader runtime is megabytes of script and a canvas painted before the
 * theme is known would flash, so it waits for both.
 */
export function useIdle(): boolean {
  const [idle, setIdle] = useState(false);

  useEffect(() => {
    if (typeof requestIdleCallback === "function") {
      const handle = requestIdleCallback(() => setIdle(true), { timeout: 2000 });

      return () => cancelIdleCallback(handle);
    }

    const timer = setTimeout(() => setIdle(true), 200);

    return () => clearTimeout(timer);
  }, []);

  return idle;
}
