import type { LucideIcon } from "lucide-react";
import {
  ArrowRightLeft,
  BadgeDollarSign,
  Gauge,
  LayoutDashboard,
  Megaphone,
  Package,
  Plug,
  SlidersHorizontal,
  Users,
} from "lucide-react";
import type { UserRole } from "@repo/shared";
import type { DashboardStrings } from "@/lib/i18n/strings";

/**
 * The single source of truth for the sidebar / mobile-nav item list.
 *
 * Both the desktop collapsible sidebar and the mobile sheet render from
 * this builder so the Client and Admin dashboards (they share the same
 * `(dashboard)` route-group layout) can never drift apart. Role-gated
 * items are computed here — never duplicated in a component.
 */
/**
 * Navigation grouping is a SHELL presentation concern, not a route concern.
 *
 * The shell renders a hairline rule wherever two adjacent items belong to
 * different groups. That keeps a 6-item Admin list and an 11-item Super Admin
 * list scannable without inventing section headings, new destinations, or a
 * second navigation model. Group order is implicit in the array order below,
 * so the flat `NavItem[]` contract (and its existing consumers and tests)
 * is unchanged.
 */
export type NavGroup = "overview" | "management" | "superAdmin";

export interface NavItem {
  title: string;
  href: string;
  icon: LucideIcon;
  group: NavGroup;
}

export function buildNavItems(
  role: UserRole,
  t: DashboardStrings
): NavItem[] {
  const isManager = role === "admin" || role === "super_admin";
  const isSuperAdmin = role === "super_admin";

  return [
    { title: t.navDashboard, href: "/dashboard", icon: LayoutDashboard, group: "overview" as const },
    ...(isManager
      ? [{ title: t.navAdminOverview, href: "/admin", icon: Gauge, group: "management" as const }]
      : []),
    ...(isManager
      ? [{ title: t.navKpiConfig, href: "/admin/kpi-config", icon: SlidersHorizontal, group: "management" as const }]
      : []),
    ...(isManager
       ? [
           { title: t.navClients, href: "/admin/clients", icon: Users, group: "management" as const },
           { title: t.navUsers, href: "/admin/users", icon: Users, group: "management" as const },
         ]
       : []),
    ...(isManager
      ? [{ title: t.navCampaigns, href: "/admin/campaigns", icon: Megaphone, group: "management" as const }]
      : []),
    ...(isSuperAdmin
      ? [
           { title: t.navPackages, href: "/admin/packages", icon: Package, group: "superAdmin" as const },
           { title: t.navMetaConnections, href: "/admin/meta-connections", icon: Plug, group: "superAdmin" as const },

          {
            title: t.navAssignPackage,
            href: "/admin/packages/assign",
            icon: ArrowRightLeft,
            group: "superAdmin" as const,
          },
          {
            title: t.navPricingReview,
            href: "/admin/pricing",
            icon: BadgeDollarSign,
            group: "superAdmin" as const,
          },
          {
            title: t.navPricingConfig,
            href: "/admin/pricing/config",
            icon: BadgeDollarSign,
            group: "superAdmin" as const,
          },
        ]
      : []),
  ];
}

/**
 * True when the item at `index` opens a new group and a shell may therefore
 * draw a hairline rule above it.
 *
 * Returns false for the first item, and false for the whole list whenever it
 * spans only one group (a Client's single dashboard link), so a rule is never
 * drawn where it cannot separate anything. Shared by the desktop sidebar and
 * the mobile drawer so the two shells group identically.
 */
export function startsNewNavGroup(items: NavItem[], index: number): boolean {
  if (index <= 0 || index >= items.length) return false;
  const first = items[0]?.group;
  if (!items.some((item) => item.group !== first)) return false;
  return items[index - 1]?.group !== items[index]?.group;
}