"use client";

import Link from "next/link";
import type { ClientAdminEntry } from "@/lib/client-admin";
import { Button } from "@/components/ui/button";
import { useDashboardLang } from "@/components/layout/language-provider";
import { tpl } from "@/lib/i18n/strings";
import { deactivateClient } from "@/app/(dashboard)/admin/clients/actions";

/**
 * Presentational. Renders every client as a card with its package, active
 * status and ad-account count, plus an entry into its AdAccount
 * management page. Create/edit orchestration lives in the container
 * (ClientManagement); this component only renders and signals.
 */
export function ClientList({
  clients,
  canCreate,
  onCreate,
  onEdit,
}: {
  clients: ClientAdminEntry[];
  canCreate: boolean;
  onCreate: () => void;
  onEdit: (clientId: string) => void;
}) {
  const { strings: t } = useDashboardLang();

  return (
    <div className="flex flex-col gap-(--s-4)">
      {canCreate && (
        <div>
          <Button onClick={onCreate}>{t.clientNew}</Button>
        </div>
      )}

      {clients.length === 0 ? (
        <div className="flex h-40 items-center justify-center rounded-lg border border-dashed bg-muted/40 text-t-1 text-muted-foreground">
          {t.clientEmpty}
        </div>
      ) : (
        <div className="grid gap-(--s-4) md:grid-cols-2 xl:grid-cols-3">
          {clients.map((client) => (
            <div
              key={client.id}
              className="flex flex-col gap-(--s-3) rounded-lg border border-border bg-card p-(--s-4)"
            >
              <div className="flex items-start justify-between gap-(--s-2)">
                <div className="flex flex-col gap-(--s-1)">
                  <span className="font-semibold">{client.name}</span>
                  <span className="text-t-2 text-muted-foreground">
                    {client.businessType}
                  </span>
                </div>
                <span
                  className={
                    client.isActive
                      ? "rounded-full bg-emerald-500/15 px-(--s-2) py-(--s-05) text-t-2 font-medium text-emerald-600"
                      : "rounded-full bg-muted px-(--s-2) py-(--s-05) text-t-2 font-medium text-muted-foreground"
                  }
                >
                  {client.isActive ? t.clientActive : t.clientInactive}
                </span>
              </div>

              <div className="flex flex-col gap-(--s-1) text-t-1">
                <span className="text-muted-foreground">
                  {t.clientPackageField}{" "}
                  <span className="text-foreground">
                    {client.packageName ?? "—"}
                  </span>
                </span>
                <span className="text-muted-foreground">
                  {t.clientAdAccountField}{" "}
                  <span className="text-foreground">{client.adAccountCount}</span>
                </span>
                <span className="text-muted-foreground">
                  {t.clientEmailField}{" "}
                  <span className="text-foreground" dir="ltr">
                    {client.contactEmail}
                  </span>
                </span>
              </div>

<div className="mt-auto flex gap-(--s-2)">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onEdit(client.id)}
                >
                  {t.clientEdit}
                </Button>
                <Button asChild variant="outline" size="sm" className="flex-1">
                  <Link href={`/admin/clients/${client.id}`}>
                    {t.clientManageAccounts}
                  </Link>
                </Button>
                {canCreate && client.isActive && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="text-destructive hover:text-destructive"
                    onClick={() => {
                      if (confirm(tpl(t.clientDeactivateConfirm, { name: client.name }))) {
                        deactivateClient(client.id);
                      }
                    }}
                  >
                    {t.clientDeactivate}
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}