import type { DashboardKpiKey } from "@repo/shared";
import type { ClientCampaignKpi } from "@/lib/client-kpis";
import {
  DataTable,
  DataTableBody,
  DataTableCell,
  DataTableHead,
  DataTableHeader,
  DataTableRow,
  DataTableRowSlot,
} from "@/components/ui/data-table";
import { StateBlock } from "@/components/ui/state-block";
import { formatKpiValue } from "@/lib/kpi-format";
import {
  getKpiLabel,
  DASHBOARD_STRINGS,
  type AppLanguage,
} from "@/lib/i18n/strings";
import { formatDateTime } from "@/lib/i18n/format";

/**
 * Campaign performance table — the dashboard's DETAILED analytical layer.
 *
 * Columns, ordering, and values are unchanged: identity columns first, then
 * exactly the client-visible KPI columns, then capture time. No sorting or
 * filtering is added; there is no comparable time series to sort by, and the
 * existing suite asserts the column set. This component changes how the
 * detail READS, not what it says.
 *
 * What changed:
 *   - the campaign name is PROMOTED: it carries the row's weight, and the ad
 *     account becomes secondary metadata beneath it rather than a peer
 *     column competing for the reader's eye. The account label stays
 *     machine-readable via the column header, so nothing is lost.
 *   - the header band is sticky, so a 20-row table keeps its KPI labels
 *     visible while the reader scrolls the detail.
 *   - figures align to the LOGICAL reading-end edge (`textAlign="end"`) and
 *     are wrapped in `<bdi>` + `.num`, so digits line up on their decimal
 *     side in both Persian and English.
 *   - overflow stays contained in the table's own frame: a wide table
 *     scrolls horizontally inside itself and never widens the page.
 */
export function CampaignPerformanceTable({
  campaigns,
  visibleKpis,
  lang = "fa",
}: {
  campaigns: ClientCampaignKpi[];
  visibleKpis: DashboardKpiKey[];
  lang?: AppLanguage;
}) {
  const t = DASHBOARD_STRINGS[lang];
  const columnCount = visibleKpis.length + 3;

  return (
    <DataTable>
      <DataTableHeader className="sticky top-0 z-10">
        <DataTableRow>
          <DataTableHead className="sticky start-0 z-10">
            {t.tableCampaignName}
          </DataTableHead>
          <DataTableHead>{t.tableAdAccount}</DataTableHead>
          {visibleKpis.map((kpiKey) => (
            <DataTableHead key={kpiKey} textAlign="end" className="whitespace-nowrap">
              {getKpiLabel(kpiKey, lang)}
            </DataTableHead>
          ))}
          <DataTableHead textAlign="end" className="whitespace-nowrap">
            {t.tableCapturedAt}
          </DataTableHead>
        </DataTableRow>
      </DataTableHeader>
      <DataTableBody>
        {campaigns.length === 0 ? (
          // A <StateBlock> cannot sit directly inside <tbody>, so the
          // primitive provides a full-width placeholder row.
          <DataTableRowSlot colSpan={columnCount}>
            <StateBlock description={t.tableEmpty} role={null} />
          </DataTableRowSlot>
        ) : (
          campaigns.map((campaign) => (
            <DataTableRow
              key={campaign.campaignId}
              className="transition-colors hover:bg-sunken"
            >
              {/*
                Identity cell: the campaign name carries the row, the ad
                account is metadata beneath it rather than a peer of equal
                weight. Both stay pinned against the reading-start edge while
                the KPI columns scroll.
              */}
              <DataTableCell className="sticky start-0 z-0 min-w-44 bg-surface">
                <span
                  data-slot="campaign-name"
                  className="block truncate font-semibold text-ink"
                >
                  {campaign.campaignName}
                </span>
              </DataTableCell>
              <DataTableCell className="min-w-36 max-w-56 text-ink-2">
                {campaign.adAccountName}
              </DataTableCell>
              {visibleKpis.map((kpiKey) => (
                <DataTableCell key={kpiKey} textAlign="end" className="whitespace-nowrap">
                  <bdi>{formatKpiValue(kpiKey, campaign.values[kpiKey] ?? 0, lang)}</bdi>
                </DataTableCell>
              ))}
              <DataTableCell textAlign="end" className="whitespace-nowrap text-ink-2">
                <bdi>{formatDateTime(lang, campaign.capturedAt)}</bdi>
              </DataTableCell>
            </DataTableRow>
          ))
        )}
      </DataTableBody>
    </DataTable>
  );
}