import { ModeToggle } from "@/components/mode-toggle";
import { LanguageToggle } from "@/components/layout/language-toggle";
import { MobileNav } from "@/components/layout/mobile-nav";
import { Button } from "@/components/ui/button";
import { LogOut } from "lucide-react";
import { signOut } from "@/app/login/actions";
import { getDashboardLanguage } from "@/lib/i18n/language";
import { DASHBOARD_STRINGS } from "@/lib/i18n/strings";
import type { UserRole } from "@repo/shared";

export async function Topbar({
  fullName,
  role,
}: {
  fullName: string;
  role: UserRole;
}) {
  const lang = await getDashboardLanguage();
  const t = DASHBOARD_STRINGS[lang];

  return (
    // Solid, not translucent: a sticky bar needs an opaque backdrop to occlude
    // scrolling content, and the sidebar chrome is already --sunken, so the two
    // chrome surfaces read as one frame around the lighter content canvas. The
    // h-14 band lines up exactly with the sidebar's own h-14 brand header, so
    // their two hairline borders meet as a single continuous rule.
    <header className="sticky top-0 z-30 flex h-14 shrink-0 items-center justify-between gap-(--s-3) border-b border-rule bg-sunken px-(--s-4) sm:px-(--s-5)">
      <div className="flex min-w-0 items-center gap-(--s-3)">
        <MobileNav role={role} />
        <span className="truncate text-t-1 text-muted-foreground">
          {t.welcome}{" "}
          <span className="font-medium text-foreground">{fullName}</span>
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-(--s-15)">
        <LanguageToggle />
        <ModeToggle />
        {/* A hairline splits view preferences from the destructive session
            action, instead of letting them sit in one undifferentiated row. */}
        <form action={signOut} className="ms-(--s-15) border-s border-rule ps-(--s-15)">
          <Button
            type="submit"
            variant="ghost"
            size="sm"
            aria-label={t.signOut}
            className="h-(--control-h) gap-(--s-15) text-muted-foreground hover:text-destructive"
          >
            <LogOut className="size-4" aria-hidden="true" />
            {/* Below sm the row is too tight for the label; aria-label keeps
                the control named rather than dropping the text entirely. */}
            <span className="hidden sm:inline">{t.signOut}</span>
          </Button>
        </form>
      </div>
    </header>
  );
}