import { HUMAN_CHECK_DONE_PATH, HUMAN_CHECK_HEADER, HUMAN_CHECK_PATH } from "@/lib/human-check";
import { SIGN_IN_HEADER } from "@/lib/sign-in-limit";

/* Whether the last listing answer was cut for a visitor who has not signed in
   (list-limit.ts). Read through useResultsHeldBack in sign-in-notice.tsx. */
let heldBack: boolean | undefined;
const listeners = new Set<() => void>();
export const getResultsHeldBack = () => heldBack;
export function subscribeResultsHeldBack(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function noteSignIn(res: Response): Response {
  const mark = res.headers.get(SIGN_IN_HEADER);
  if (mark && heldBack !== (mark === "more")) {
    heldBack = mark === "more";
    listeners.forEach((l) => l());
  }
  return res;
}

/**
 * fetch() for the public data routes. When the server asks for a check (see
 * data-guard.ts), the Cloudflare check opens over the page and the request is
 * repeated once it is passed, so filters and typed text are kept. If the
 * visitor closes it, the caller gets the original 403.
 */
export async function humanFetch(url: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(url, init);
  if (res.status !== 403 || !res.headers.get(HUMAN_CHECK_HEADER)) return noteSignIn(res);
  const passed = await askHuman();
  init?.signal?.throwIfAborted();
  return passed ? noteSignIn(await fetch(url, init)) : res;
}

/** One overlay at a time: requests that arrive meanwhile wait for the same one. */
let pending: Promise<boolean> | null = null;

function askHuman(): Promise<boolean> {
  return (pending ??= openCheck().finally(() => {
    pending = null;
  }));
}

function openCheck(): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.dir = "rtl";
    dialog.setAttribute("aria-label", "אימות קצר לפני המשך החיפוש");
    dialog.style.cssText =
      "margin:auto;padding:0;border:0;border-radius:12px;width:min(26rem,92vw);background:#fff;box-shadow:0 10px 40px rgba(0,0,0,.35)";

    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "סגירה";
    close.style.cssText =
      "display:block;margin:.5rem .75rem 0;padding:.4rem .6rem;color:#1f2937;text-decoration:underline;cursor:pointer";
    close.onclick = () => dialog.close();

    const frame = document.createElement("iframe");
    frame.title = "אימות קצר";
    frame.src = HUMAN_CHECK_PATH;
    frame.style.cssText = "display:block;width:100%;height:21rem;border:0";

    let passed = false;
    frame.onload = () => {
      if (frame.contentWindow?.location.pathname !== HUMAN_CHECK_DONE_PATH) return;
      passed = true;
      dialog.close();
    };
    dialog.onclose = () => {
      dialog.remove();
      resolve(passed);
    };
    dialog.append(close, frame);
    document.body.append(dialog);
    dialog.showModal();
  });
}
