"use client";

import Link from "next/link";
import { Fragment, useState } from "react";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { useDashboardLang } from "@/components/layout/language-provider";
import { SidebarBrandMark, SidebarBrandText } from "@/components/layout/sidebar";
import { buildNavItems, startsNewNavGroup } from "@/lib/navigation";
import type { UserRole } from "@repo/shared";
import { Menu } from "lucide-react";

export function MobileNav({ role }: { role: UserRole }) {
  const pathname = usePathname();
  const { strings: t, dir } = useDashboardLang();
  const [open, setOpen] = useState(false);

  const navItems = buildNavItems(role, t);

  // The drawer must open from the reading-start edge: right in Persian,
  // left in English. Hardcoding "right" put it on the wrong edge in LTR.
  const sheetSide = dir === "rtl" ? "right" : "left";

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="size-(--control-h) md:hidden"
          aria-label={t.sidebarToggleExpand}
        >
          <Menu className="size-(--icon-md)" aria-hidden="true" />
        </Button>
      </SheetTrigger>
      <SheetContent
        side={sheetSide}
        className="bg-sidebar text-sidebar-foreground"
      >
        {/* Same brand block as the desktop header, so the two shells cannot
            drift on mark size or type scale. */}
        <SheetHeader className="border-b border-sidebar-border">
          <SheetTitle className="flex items-center gap-(--s-3)">
            <SidebarBrandMark />
            <SidebarBrandText title={t.brandTitle} tagline={t.brandTagline} />
          </SheetTitle>
        </SheetHeader>
        <nav className="flex flex-col gap-(--s-1) p-(--s-4)">
          {navItems.map((item, index) => {
            const isActive = pathname === item.href;
            return (
              <Fragment key={item.href}>
                {startsNewNavGroup(navItems, index) ? (
                  <Separator className="my-(--s-1) bg-sidebar-border" />
                ) : null}
                <Link
                  href={item.href}
                  onClick={() => setOpen(false)}
                  aria-current={isActive ? "page" : undefined}
                  className={cn(
                    "group flex h-(--row-h) items-center gap-(--s-3) rounded-lg px-(--s-3) text-t-1 font-medium transition-colors duration-(--dur) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus",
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
                  <span className="truncate">{item.title}</span>
                </Link>
              </Fragment>
            );
          })}
        </nav>
      </SheetContent>
    </Sheet>
  );
}