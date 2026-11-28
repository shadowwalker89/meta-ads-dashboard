"use client";

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
} from "react";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import {
  DASHBOARD_STRINGS,
  LANG_COOKIE,
  LANGUAGE_COOKIE_MAX_AGE,
  type AppLanguage,
  type DashboardStrings,
} from "@/lib/i18n/strings";

export interface LanguageContextValue {
  /** The active dashboard language. */
  lang: AppLanguage;
  /** Text direction for the dashboard group ("fa" → rtl, "en" → ltr). */
  dir: "rtl" | "ltr";
  /** The string dictionary for the active language. */
  strings: DashboardStrings;
  /** Switches the language: writes the cookie and asks the server to
   *  re-render, which is what updates `lang`/`dir` on <html>. */
  setLang: (lang: AppLanguage) => void;
}

/**
 * Default context used when a component renders OUTSIDE the provider
 * (e.g. static server-rendered tests): Persian/RTL, the Persian
 * dictionary, and a no-op setter. This keeps every dashboard component
 * safe to render without a provider while the product default stays fa.
 */
const DEFAULT_CONTEXT: LanguageContextValue = {
  lang: "fa",
  dir: "rtl",
  strings: DASHBOARD_STRINGS.fa,
  setLang: () => {},
};

const LanguageContext = createContext<LanguageContextValue>(DEFAULT_CONTEXT);

/**
 * Reads the dashboard language from context. Falls back to the Persian
 * default when no provider is present (e.g. renderToStaticMarkup tests),
 * so components never crash and the fa default is preserved.
 */
export function useDashboardLang(): LanguageContextValue {
  return useContext(LanguageContext);
}

/**
 * Client language provider for the dashboard group.
 *
 * It no longer OWNS direction. `<html lang dir>` is the single source of
 * direction truth and is set server-side in app/layout.tsx from the same
 * `dashboard-lang` cookie. This provider now only exposes the resolved
 * language, the derived direction (for components that need to position
 * something physically, e.g. a Sheet side), and the string dictionary.
 *
 * Keeping a mirrored `dir` on the wrapper is a derived mirror of the same
 * server value, not a second authority: both come from one render.
 */
export function LanguageProvider({
  lang,
  children,
}: {
  lang: AppLanguage;
  children: React.ReactNode;
}) {
  const router = useRouter();
  const dir: "rtl" | "ltr" = lang === "fa" ? "rtl" : "ltr";
  const strings = DASHBOARD_STRINGS[lang];

  // No local state: the cookie is written and the server re-render flips
  // `lang`/`dir` on <html>. Setting local state as well would leave the
  // client tree showing the new direction while the document root (and
  // therefore every portal) still showed the old one for a round trip.
  const setLang = useCallback(
    (next: AppLanguage) => {
      document.cookie = `${LANG_COOKIE}=${next}; path=/; max-age=${LANGUAGE_COOKIE_MAX_AGE}; samesite=lax`;
      router.refresh();
    },
    [router]
  );

  const value = useMemo(
    () => ({ lang, dir, strings, setLang }),
    [lang, dir, strings, setLang]
  );

  return (
    <LanguageContext.Provider value={value}>
      <div
        dir={dir}
        lang={lang}
        className={cn("flex min-h-screen", lang === "en" && "font-en")}
      >
        {children}
      </div>
    </LanguageContext.Provider>
  );
}