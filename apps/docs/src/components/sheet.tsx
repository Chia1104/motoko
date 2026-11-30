import type { ComponentProps } from "react";

/**
 * The ruled sheet: one reading column on paper between hairline rails, its panels stacked with a gap between them. Each
 * panel is closed by hairlines that run past the rails to the viewport's edges.
 */
export function Sheet({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      className={`bg-fd-background border-fd-border mx-2 flex flex-col gap-8 border-x pb-16 md:mx-auto md:max-w-[48rem] lg:max-w-5xl ${className ?? ""}`}
      {...props}
    />
  );
}

/** A section of the sheet, closed top and bottom by hairlines bled to the viewport's edges. */
export function Panel({ className, ...props }: ComponentProps<"section">) {
  return (
    <section
      className={`relative before:bg-fd-border after:bg-fd-border before:absolute before:inset-x-[-100vw] before:top-0 before:h-px after:absolute after:inset-x-[-100vw] after:bottom-0 after:h-px ${className ?? ""}`}
      {...props}
    />
  );
}
