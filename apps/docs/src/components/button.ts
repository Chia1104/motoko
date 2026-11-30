/**
 * A pixel screen's button: square, outlined in ink, standing on a hard shadow, and pressed flat into it. It snaps
 * between states rather than easing.
 */
const BASE =
  "inline-flex h-9 shrink-0 items-center justify-center gap-2 border-2 border-fd-foreground px-4 text-sm font-medium whitespace-nowrap shadow-[3px_3px_0_0_var(--color-fd-foreground)] outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-fd-ring active:translate-x-[3px] active:translate-y-[3px] active:shadow-none";

/** A link or a button styled as one: `primary` for the one main action on a screen, `outline` for the rest. */
export const button = {
  primary: `${BASE} bg-fd-primary text-fd-primary-foreground`,
  outline: `${BASE} bg-fd-background text-fd-foreground hover:bg-fd-accent`,
} as const;
