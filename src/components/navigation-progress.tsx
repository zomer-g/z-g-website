"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";

/**
 * A thin bar along the top of the window while a client-side navigation is
 * in flight.
 *
 * WHY: a <Link> click keeps the old page on screen until the server answers.
 * When the DB pool is busy (bot traffic, measured 2026-12-21) that answer took
 * ~20s for /foi-judgments, and with no feedback the menu link looked dead —
 * the user reported "I click and nothing happens". The bar shows at once that
 * the click registered.
 *
 * It starts on a plain left-click of a same-origin link to ANOTHER pathname
 * (the cases Next.js turns into a client navigation) and ends when the
 * pathname changes. A safety timeout clears it if the navigation never
 * commits, so it can never stay stuck on screen.
 */

const SHOW_DELAY_MS = 120; // a fast navigation never flashes the bar
const MAX_VISIBLE_MS = 45_000;

function targetPath(e: MouseEvent): string | null {
  if (!e.defaultPrevented) {
    // Next's <Link> calls preventDefault before routing. A click it did not
    // take is a full page load, which the browser shows on its own.
    return null;
  }
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return null;
  const a = (e.target as Element | null)?.closest?.("a");
  if (!a || a.hasAttribute("download")) return null;
  const t = a.getAttribute("target");
  if (t && t !== "_self") return null;
  let url: URL;
  try {
    url = new URL(a.href, window.location.href);
  } catch {
    return null;
  }
  if (url.origin !== window.location.origin) return null;
  if (url.pathname === window.location.pathname) return null;
  return url.pathname;
}

export function NavigationProgress() {
  const pathname = usePathname();
  const [phase, setPhase] = useState<"idle" | "loading" | "done">("idle");
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

  const clearTimers = () => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
  };

  useEffect(() => {
    // Bubble phase on document: React's own handler (on the root) has run, so
    // defaultPrevented tells us whether <Link> took the click.
    const onClick = (e: MouseEvent) => {
      if (!targetPath(e)) return;
      clearTimers();
      timers.current.push(setTimeout(() => setPhase("loading"), SHOW_DELAY_MS));
      timers.current.push(setTimeout(() => setPhase("idle"), MAX_VISIBLE_MS));
    };
    document.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("click", onClick);
      clearTimers();
    };
  }, []);

  // The new page committed: finish the bar, then hide it.
  useEffect(() => {
    clearTimers();
    setPhase((p) => (p === "loading" ? "done" : "idle"));
    timers.current.push(setTimeout(() => setPhase("idle"), 300));
  }, [pathname]);

  if (phase === "idle") return null;
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-x-0 top-0 z-[100] h-[3px]"
    >
      <div
        className={
          phase === "loading"
            ? "nav-progress-bar h-full bg-accent"
            : "h-full w-full bg-accent opacity-0 transition-opacity duration-300"
        }
      />
    </div>
  );
}
