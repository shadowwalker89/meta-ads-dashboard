import { requirePageAccess } from "@/lib/access";
import { getMetaConnectionManagementData } from "@/lib/meta-connections";
import { getDashboardLanguage } from "@/lib/i18n/language";
import { DASHBOARD_STRINGS } from "@/lib/i18n/strings";
import { AdminPageHeader } from "@/components/admin/admin-page-header";
import { MetaConnectionManagement } from "@/components/admin/meta-connection-management";

export default async function AdminMetaConnectionsPage() {
  await requirePageAccess("super_admin");
  const lang = await getDashboardLanguage();
  const t = DASHBOARD_STRINGS[lang];
  const data = await getMetaConnectionManagementData();

  return (
    <div className="flex flex-col gap-5">
      <AdminPageHeader title={t.metaConnectionsTitle} />
      <MetaConnectionManagement
        connections={data.connections}
        unassignedAdAccounts={data.unassignedAdAccounts}
        lastCollections={data.lastCollections}
      />
    </div>
  );
}
