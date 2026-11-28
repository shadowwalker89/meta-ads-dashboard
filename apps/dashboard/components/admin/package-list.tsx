"use client";

import type { Package } from "@repo/shared";
import { Button } from "@/components/ui/button";
import { useDashboardLang } from "@/components/layout/language-provider";
import { PackageSettingsPreview } from "@/components/admin/package-settings-preview";

/**
 * Presentational. Renders every package as a card with its settings and
 * an edit action. Create/edit orchestration lives in the container
 * (PackageManagement); this component only renders and signals.
 */
export function PackageList({
  packages,
  onCreate,
  onEdit,
}: {
  packages: Package[];
  onCreate: () => void;
  onEdit: (pkg: Package) => void;
}) {
  const { strings: t } = useDashboardLang();

  return (
    <div className="flex flex-col gap-(--s-4)">
      <div>
        <Button onClick={onCreate}>{t.packageNew}</Button>
      </div>

      {packages.length === 0 ? (
        <div className="flex h-40 items-center justify-center rounded-lg border border-dashed bg-muted/40 text-t-1 text-muted-foreground">
          {t.packageEmpty}
        </div>
      ) : (
        <div className="grid gap-(--s-4) md:grid-cols-2 xl:grid-cols-3">
          {packages.map((pkg) => (
            <div
              key={pkg.id}
              className="flex flex-col gap-(--s-3) rounded-lg border border-border bg-card p-(--s-4)"
            >
              <div className="flex items-start justify-between gap-(--s-2)">
                <PackageSettingsPreview pkg={pkg} />
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onEdit(pkg)}
                  className="shrink-0"
                >
                  {t.packageEdit}
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}