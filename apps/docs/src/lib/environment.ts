import { useEffect, useState, useSyncExternalStore } from "react";

/** Whether a media query matches, following its changes; `onServer` until the page hydrates. */
export function useMediaQuery(query: string, onServer: boolean): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", onChange);

      return () => list.removeEventListener("change", onChange);
    },
    () => window.matchMedia(query).matches,
    () => onServer,
  );
}

/** Whether the reader asked for less motion; loops then hold their last frame. */
export function useReducedMotion(): boolean {
  return useMediaQuery("(prefers-reduced-motion: reduce)", false);
}

/**
 * Whether the glyph fields hold still: under reduced motion, and on a device whose primary input cannot hover (a phone,
 * a tablet), where a shader costs the most and there is no pointer for its trail to follow. The hobby mode of the
 * Chia1104 design system holds its stage still there too.
 */
export function useReducedEffects(): boolean {
  const canHover = useMediaQuery("(hover: hover)", true);

  return useReducedMotion() || !canHover;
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
 * Whether the page has hydrated and gone idle. The glyph fields' script is not worth delaying the page for, and a canvas
 * painted before the theme is known would flash, so they wait for both.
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
