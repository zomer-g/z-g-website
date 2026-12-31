"use client";

import { useSyncExternalStore } from "react";
import { OPEN_RESULTS, SIGN_IN_PATH } from "@/lib/sign-in-limit";
import { getResultsHeldBack, subscribeResultsHeldBack } from "@/lib/human-fetch";

/** True when the last listing answer was cut for a visitor who has not signed in. */
export function useResultsHeldBack(initial = false): boolean {
  return useSyncExternalStore(
    subscribeResultsHeldBack,
    () => getResultsHeldBack() ?? initial,
    () => initial,
  );
}

/** "10 first results of N": replaces the page range while results are held back. */
export function openRangeText(total: number, noun: string): string {
  return `מוצגות ${OPEN_RESULTS} התוצאות הראשונות מתוך ${total.toLocaleString("he-IL")} ${noun}`;
}

/** Takes the place of the pager under a cut list. */
export function SignInNotice() {
  return (
    <div className="mx-auto mt-8 max-w-xl rounded-xl border border-gray-200 bg-white p-5 text-center shadow-sm">
      <p className="font-bold text-primary-dark">כדי לראות את שאר התוצאות צריך להיכנס</p>
      <p className="mt-1 text-sm leading-relaxed text-gray-700">
        הכניסה חינם, עם חשבון Google. היא נועדה למנוע איסוף אוטומטי של המאגר, והאתר לא שומר את
        פרטי החשבון.
      </p>
      <a
        href={SIGN_IN_PATH}
        rel="nofollow"
        onClick={(e) => {
          // Back to this exact search, on the page the visitor asked for.
          const here = window.location.pathname + window.location.search;
          e.currentTarget.href = `${SIGN_IN_PATH}?return_to=${encodeURIComponent(here)}`;
        }}
        className="mt-4 inline-block rounded-md bg-primary px-5 py-2.5 text-sm font-semibold text-white hover:bg-primary-dark"
      >
        כניסה עם Google
      </a>
    </div>
  );
}
