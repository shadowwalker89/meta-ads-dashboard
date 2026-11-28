"use client";

import type { ClientPricingVerification } from "@/lib/pricing-admin";
import type { PricedKpi } from "@/lib/pricing";
import type { PricingRule } from "@repo/shared";
import { PRICABLE_METRICS } from "@repo/shared";
import { formatKpiValue } from "@/lib/kpi-format";
import { useDashboardLang } from "@/components/layout/language-provider";
import {
  getAdminKpiTitle,
  tpl,
  type AppLanguage,
  type DashboardStrings,
} from "@/lib/i18n/strings";
import {
  formatRuleComponents,
  formatRuleEffectiveDate,
} from "@/lib/pricing-format";

function RuleDisplay({
  rule,
  strings: t,
}: {
  rule: PricingRule;
  strings: DashboardStrings;
}) {
  const components = formatRuleComponents(rule);

  return (
    <div className="flex flex-col gap-(--s-1)">
      <span className="font-medium text-foreground">{t.pricingRule}</span>
      <div className="flex flex-wrap gap-(--s-15)">
        {components.map((component, index) => (
          <span
            key={index}
            className="rounded-md bg-primary/10 px-(--s-2) py-(--s-05) text-t-2 font-medium text-primary tabular-nums"
          >
            {component}
          </span>
        ))}
      </div>
      <span className="text-t-2 text-muted-foreground">
        {tpl(t.pricingEffectiveFrom, { date: formatRuleEffectiveDate(rule.effectiveFrom) })}
      </span>
    </div>
  );
}

function PricedRow({
  entry,
  lang,
  strings: t,
}: {
  entry: PricedKpi;
  lang: AppLanguage;
  strings: DashboardStrings;
}) {
  const hasRule = entry.rule !== null;
  const differs = entry.customerValue !== entry.rawValue;

  return (
    <tr className="border-b border-border last:border-b-0">
      <td className="px-(--s-3) py-(--s-3)">
        <span className="font-medium">{getAdminKpiTitle(entry.metric)}</span>
      </td>

      <td className="px-(--s-3) py-(--s-3)">
        <span className="tabular-nums text-muted-foreground">
          {formatKpiValue(entry.metric, entry.rawValue, lang)}
        </span>
      </td>

      <td className="px-(--s-3) py-(--s-3)">
        {hasRule && entry.rule ? (
          <RuleDisplay rule={entry.rule} strings={t} />
        ) : (
          <span className="text-t-1 text-muted-foreground">{t.pricingNoRule}</span>
        )}
      </td>

      <td className="px-(--s-3) py-(--s-3)">
        <div className="flex flex-col items-start gap-(--s-1)">
          <span
            className={`text-t1 font-semibold tabular-nums ${
              differs ? "text-primary" : "text-foreground"
            }`}
          >
            {formatKpiValue(entry.metric, entry.customerValue, lang)}
          </span>
          {hasRule && differs && (
            <span className="rounded-md bg-emerald-600/10 px-(--s-15) py-(--s-05) text-t-2 font-medium text-emerald-600 dark:text-emerald-400">
              {t.pricingApplied}
            </span>
          )}
          {!hasRule && (
            <span className="rounded-md bg-muted px-(--s-15) py-(--s-05) text-t-2 font-medium text-muted-foreground">
              {t.pricingUnchanged}
            </span>
          )}
        </div>
      </td>
    </tr>
  );
}

export function PricingVerificationTable({
  verification,
}: {
  verification: ClientPricingVerification;
}) {
  const { lang, strings: t } = useDashboardLang();

  return (
    <section className="flex flex-col gap-(--s-4) rounded-lg border border-border bg-card p-(--s-4)">
      <div className="flex flex-col gap-(--s-1)">
        <h2 className="text-t1 font-semibold">{t.pricingClientTitle}</h2>
        <p className="text-t-2 text-muted-foreground">
          {verification.clientName} — {verification.clientId}
        </p>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-t-1">
          <thead>
            <tr className="border-b border-border text-t-2 text-muted-foreground">
              <th className="px-(--s-3) py-(--s-2) font-medium text-start">{t.pricingMetric}</th>
              <th className="px-(--s-3) py-(--s-2) font-medium text-start">{t.pricingRawValue}</th>
              <th className="px-(--s-3) py-(--s-2) font-medium text-start">{t.pricingRule}</th>
              <th className="px-(--s-3) py-(--s-2) font-medium text-start">{t.pricingCustomerValue}</th>
            </tr>
          </thead>
          <tbody>
            {PRICABLE_METRICS.map((metric) => {
              const entry = verification.priced.find((p) => p.metric === metric);
              if (!entry) return null;
              return <PricedRow key={metric} entry={entry} lang={lang} strings={t} />;
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}