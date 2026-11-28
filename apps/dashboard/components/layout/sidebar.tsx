"use client";

import Link from "next/link";
import { Fragment, useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";
import type { UserRole } from "@repo/shared";
import { useDashboardLang } from "@/components/layout/language-provider";
import { buildNavItems, startsNewNavGroup } from "@/lib/navigation";
import { Separator } from "@/components/ui/separator";
import {
  Navigation,
  PanelLeftClose,
  PanelLeftOpen,
} from "lucide-react";

const SIDEBAR_STORAGE_KEY = "dashboard:sidebar-collapsed";

export function useSidebarState() {
  const [collapsed, setCollapsed] = useState(true);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(SIDEBAR_STORAGE_KEY);
      if (saved === "false") setCollapsed(false);
    } catch {
    }
  }, []);

  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    try {
      window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(next));
    } catch {
    }
  };

  return { collapsed, toggleCollapsed };
}

/**
 * Brand mark + wordmark, shared verbatim by the desktop sidebar header and
 * the mobile drawer header.
 *
 * Both parts are PHRASING content (span-only) on purpose: the drawer renders
 * them inside a Radix `SheetTitle` (an h2), and a block element inside a
 * heading is invalid markup. Each caller owns its own padding, so the two
 * shells cannot drift on padding or on type size.
 */
export function SidebarBrandMark() {
  return (
    <span className="flex size-(--control-h) shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground">
      <Navigation className="size-5" aria-hidden="true" />
    </span>
  );
}

export function SidebarBrandText({
  title,
  tagline,
}: {
  title: string;
  tagline: string;
}) {
  return (
    <span className="flex min-w-0 flex-col">
      <span className="truncate text-t-1 font-bold">{title}</span>
      <span className="truncate text-t-2 text-muted-foreground">{tagline}</span>
    </span>
  );
}

export function Sidebar({
  role,
  collapsed,
  onToggle,
  onPointerEnter,
  onPointerLeave,
}: {
  role: UserRole;
  collapsed: boolean;
  onToggle: () => void;
  onPointerEnter?: (event: React.PointerEvent<HTMLElement>) => void;
  onPointerLeave?: (event: React.PointerEvent<HTMLElement>) => void;
}) {
  const pathname = usePathname();
  const { strings: t } = useDashboardLang();
  const navItems = buildNavItems(role, t);

  return (
    <aside
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      className={cn(
        // `md:sticky md:top-0 md:h-screen` keeps the rail a persistent
        // navigation surface that matches the already-sticky topbar. Without
        // it the rail stretched to the full document height and both the
        // navigation and the collapse control scrolled out of reach on long
        // pages; `min-h-0` + `overflow-y-auto` on the nav then absorbs short
        // viewports instead of clipping items.
        "hidden shrink-0 flex-col overflow-hidden border-e border-sidebar-border bg-sidebar text-sidebar-foreground transition-[width] duration-(--dur) md:sticky md:top-0 md:flex md:h-screen",
        collapsed ? "md:w-16" : "md:w-64"
      )}
    >
      {/* Brand header. The mark is inset by --s-5 because that is where the
          nav icons land: nav padding (--s-3) + item padding (--s-3) = 24px.
          Both headers are h-14, so the sidebar's and the topbar's hairline
          borders meet as one continuous rule across the shell. */}
      <div
        className={cn(
          "flex h-14 shrink-0 items-center border-b border-sidebar-border",
          collapsed ? "justify-center px-0" : "gap-(--s-3) px-(--s-5)"
        )}
      >
        <SidebarBrandMark />
        {!collapsed ? (
          <SidebarBrandText title={t.brandTitle} tagline={t.brandTagline} />
        ) : null}
      </div>

      <nav className="flex min-h-0 flex-1 flex-col gap-(--s-1) overflow-y-auto p-(--s-3)">
        {navItems.map((item, index) => {
          const isActive = pathname === item.href;
          // The collapsed rail is too narrow for rules, so grouping is an
          // expanded-only affordance.
          const startsGroup = !collapsed && startsNewNavGroup(navItems, index);

          return (
            <Fragment key={item.href}>
              {startsGroup ? (
                <Separator className="my-(--s-1) bg-sidebar-border" />
              ) : null}
              <Link
                href={item.href}
                title={collapsed ? item.title : undefined}
                aria-current={isActive ? "page" : undefined}
                className={cn(
                  // --row-h makes a nav row exactly as tall as a table row
                  // and a form control, and identical in both collapse states.
                  "group relative flex h-(--row-h) items-center gap-(--s-3) rounded-lg text-t-1 font-medium transition-colors duration-(--dur) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus",
                  collapsed ? "justify-center px-0" : "px-(--s-3)",
                  isActive
                    ? "bg-sidebar-accent font-semibold text-sidebar-accent-foreground"
                    : "text-sidebar-foreground/70 hover:bg-sidebar-accent/60 hover:text-sidebar-foreground"
                )}
              >
                <item.icon
                  aria-hidden="true"
                  className={cn(
                    "size-(--icon-md) shrink-0",
                    isActive
                      ? "text-brand"
                      : "text-muted-foreground group-hover:text-sidebar-foreground"
                  )}
                />
                {/* In the collapsed rail the label carries no visual weight, so
                    it is exposed to assistive tech instead of dropped. */}
                {collapsed ? (
                  <span className="sr-only">{item.title}</span>
                ) : (
                  <span className="truncate">{item.title}</span>
                )}
              </Link>
            </Fragment>
          );
        })}
      </nav>

      {/* Collapse control, anchored to the bottom of the rail. It used to be a
          floating pill pinned to the viewport corner, which sat ON TOP of the
          sidebar's own navigation in both directions and did nothing at all
          below md, where the rail is not rendered. */}
      <div className="shrink-0 border-t border-sidebar-border p-(--s-3)">
        <button
          type="button"
          onClick={onToggle}
          aria-label={
            collapsed ? t.sidebarToggleExpand : t.sidebarToggleCollapse
          }
          className={cn(
            "flex h-(--row-h) w-full items-center gap-(--s-3) rounded-lg text-t-1 font-medium text-sidebar-foreground/70 transition-colors duration-(--dur) hover:bg-sidebar-accent/60 hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus",
            collapsed ? "justify-center px-0" : "px-(--s-3)"
          )}
        >
          {collapsed ? (
            <PanelLeftOpen className="size-4 shrink-0" aria-hidden="true" />
          ) : (
            <PanelLeftClose className="size-4 shrink-0" aria-hidden="true" />
          )}
          {!collapsed ? (
            <span className="truncate">{t.sidebarToggleCollapse}</span>
          ) : null}
        </button>
      </div>
    </aside>
  );
}
