"use client";

import { useState, type ChangeEvent } from "react";
import { useRouter } from "next/navigation";
import type {
  DashboardKpiKey,
  PackageFeatures,
  PackagePricingDefaults,
  PricingMetric,
} from "@repo/shared";
import {
  DEFAULT_PACKAGE_FEATURES,
  DEFAULT_VISIBLE_KPIS,
  KPI_CATALOG,
  KPI_GROUPS,
  PRICABLE_METRICS,
} from "@repo/shared";
import { Button } from "@/components/ui/button";
import { useDashboardLang } from "@/components/layout/language-provider";
import {
  getAdminKpiTitle,
  KPI_GROUP_LABELS_EN,
  tpl,
} from "@/lib/i18n/strings";
import {
  createPackage,
  updatePackage,
} from "@/app/(dashboard)/admin/packages/actions";
import type { PackageSettingsInput } from "@/lib/package-admin";

interface PackageFormProps {
  mode: "create" | "edit";
  packageId?: string;
  initial?: PackageSettingsInput | null;
  onCancel: () => void;
  onDone: () => void;
}

type PricingDraft = Record<PricingMetric, {
  percentageMarkup: string;
  fixedMarkup: string;
  minimumCustomerValue: string;
}>;

type SaveState =
  | { status: "idle" }
  | { status: "saving" }
  | { status: "success" }
  | { status: "error"; message: string };

function numberOrNull(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function pricingFromDraft(draft: PricingDraft): PackagePricingDefaults {
  const defaults: PackagePricingDefaults = {};
  for (const metric of PRICABLE_METRICS) {
    const parts = draft[metric];
    const percentageMarkup = numberOrNull(parts.percentageMarkup);
    const fixedMarkup = numberOrNull(parts.fixedMarkup);
    const minimumCustomerValue = numberOrNull(parts.minimumCustomerValue);
    if (
      percentageMarkup !== null ||
      fixedMarkup !== null ||
      minimumCustomerValue !== null
    ) {
      defaults[metric] = {
        percentageMarkup: percentageMarkup !== null ? percentageMarkup / 100 : null,
        fixedMarkup,
        minimumCustomerValue,
      };
    }
  }
  return defaults;
}

function pricingToDraft(input: PackagePricingDefaults | undefined): PricingDraft {
  const draft = {} as PricingDraft;
  for (const metric of PRICABLE_METRICS) {
    const config = input?.[metric];
    draft[metric] = {
      percentageMarkup:
        config?.percentageMarkup !== null && config?.percentageMarkup !== undefined
          ? String(Math.round(config.percentageMarkup * 100))
          : "",
      fixedMarkup:
        config?.fixedMarkup !== null && config?.fixedMarkup !== undefined
          ? String(config.fixedMarkup)
          : "",
      minimumCustomerValue:
        config?.minimumCustomerValue !== null && config?.minimumCustomerValue !== undefined
          ? String(config.minimumCustomerValue)
          : "",
    };
  }
  return draft;
}

const inputClass =
  "h-9 w-full rounded-md border border-border bg-background px-(--s-3) text-t-1 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 outline-none";

export function PackageForm({
  mode,
  packageId,
  initial,
  onCancel,
  onDone,
}: PackageFormProps) {
  const router = useRouter();
  const { strings: t } = useDashboardLang();
  const [name, setName] = useState(initial?.name ?? "");
  const [code, setCode] = useState(initial?.code ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [collectionFrequency, setCollectionFrequency] = useState(
    initial ? String(initial.collectionFrequency) : "1"
  );
  const [maxAdAccounts, setMaxAdAccounts] = useState(
    initial?.maxAdAccounts !== null && initial?.maxAdAccounts !== undefined
      ? String(initial.maxAdAccounts)
      : ""
  );
  const [maxCampaigns, setMaxCampaigns] = useState(
    initial?.maxCampaigns !== null && initial?.maxCampaigns !== undefined
      ? String(initial.maxCampaigns)
      : ""
  );
  const [retentionDays, setRetentionDays] = useState(
    initial?.retentionDays !== null && initial?.retentionDays !== undefined
      ? String(initial.retentionDays)
      : ""
  );
  const [visibleKpis, setVisibleKpis] = useState<DashboardKpiKey[]>(
    initial ? [...initial.defaultVisibleKpis] : [...DEFAULT_VISIBLE_KPIS]
  );
  const [features, setFeatures] = useState<PackageFeatures>(
    initial ? { ...initial.features } : { ...DEFAULT_PACKAGE_FEATURES }
  );
  const [pricing, setPricing] = useState<PricingDraft>(() =>
    pricingToDraft(initial?.pricingDefaults)
  );
  const [saveState, setSaveState] = useState<SaveState>({ status: "idle" });

  const codeValid = code.trim().length > 0;
  const frequencyNumber = numberOrNull(collectionFrequency);
  const frequencyValid =
    frequencyNumber !== null &&
    Number.isInteger(frequencyNumber) &&
    frequencyNumber > 0;
  const canSave = codeValid && frequencyValid && saveState.status !== "saving";

  function setString(
    setter: (value: string) => void
  ): (event: ChangeEvent<HTMLInputElement>) => void {
    return (event) => {
      setter(event.target.value);
      setSaveState({ status: "idle" });
    };
  }

  function toggleKpi(key: DashboardKpiKey) {
    setVisibleKpis((current) =>
      current.includes(key)
        ? current.filter((k) => k !== key)
        : [...current, key]
    );
    setSaveState({ status: "idle" });
  }

  function toggleFeature(key: keyof PackageFeatures) {
    setFeatures((current) => ({ ...current, [key]: !current[key] }));
    setSaveState({ status: "idle" });
  }

  function setPricingField(
    metric: PricingMetric,
    field: keyof PricingDraft[PricingMetric]
  ): (event: ChangeEvent<HTMLInputElement>) => void {
    return (event) => {
      setPricing((current) => ({
        ...current,
        [metric]: { ...current[metric], [field]: event.target.value },
      }));
      setSaveState({ status: "idle" });
    };
  }

  async function handleSave() {
    if (!canSave) return;
    setSaveState({ status: "saving" });

    const input: PackageSettingsInput = {
      name: name.trim(),
      description: description.trim(),
      code: code.trim(),
      collectionFrequency: frequencyNumber as number,
      maxAdAccounts: numberOrNull(maxAdAccounts),
      maxCampaigns: numberOrNull(maxCampaigns),
      retentionDays: numberOrNull(retentionDays),
      defaultVisibleKpis: [...visibleKpis],
      features: { ...features },
      pricingDefaults: pricingFromDraft(pricing),
    };

    const result =
      mode === "create"
        ? await createPackage(input)
        : await updatePackage(packageId as string, input);

    if (result.ok) {
      setSaveState({ status: "success" });
      router.refresh();
      onDone();
    } else {
      setSaveState({ status: "error", message: result.error });
    }
  }

  return (
    <section className="flex flex-col gap-(--s-4) rounded-lg border border-border bg-card p-(--s-4)">
      <div className="flex items-center justify-between gap-(--s-2)">
        <h2 className="text-t1 font-semibold">
          {mode === "create"
            ? t.packageNew
            : tpl(t.pkgEditTitle, { name: initial?.name ?? "" })}
        </h2>
        <Button variant="ghost" size="sm" onClick={onCancel}>
          {t.clientCancel}
        </Button>
      </div>

      <div className="grid gap-(--s-4) lg:grid-cols-2">
        <div className="flex flex-col gap-(--s-2)">
          <label htmlFor="pkg-name" className="text-t-1 font-medium text-muted-foreground">
            {t.pkgNameLabel}
          </label>
          <input id="pkg-name" value={name} onChange={setString(setName)} className={inputClass} />
        </div>
        <div className="flex flex-col gap-(--s-2)">
          <label htmlFor="pkg-code" className="text-t-1 font-medium text-muted-foreground">
            {t.pkgCodeLabel}
          </label>
          <input
            id="pkg-code"
            value={code}
            onChange={setString(setCode)}
            placeholder={t.pkgCodePlaceholder}
            className={inputClass}
          />
          {!codeValid && (
            <p className="text-t-2 text-destructive">{t.pkgCodeRequired}</p>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-(--s-2)">
        <label htmlFor="pkg-description" className="text-t-1 font-medium text-muted-foreground">
          {t.pkgDescriptionLabel}
        </label>
        <input
          id="pkg-description"
          value={description}
          onChange={setString(setDescription)}
          className={inputClass}
        />
      </div>

      <div className="grid gap-(--s-4) sm:grid-cols-2 xl:grid-cols-4">
        <div className="flex flex-col gap-(--s-2)">
          <label htmlFor="pkg-frequency" className="text-t-1 font-medium text-muted-foreground">
            {t.pkgCollectionFrequency}
          </label>
          <input
            id="pkg-frequency"
            type="number"
            min="1"
            step="1"
            value={collectionFrequency}
            onChange={setString(setCollectionFrequency)}
            className={inputClass}
          />
        </div>
        <div className="flex flex-col gap-(--s-2)">
          <label htmlFor="pkg-max-accounts" className="text-t-1 font-medium text-muted-foreground">
            {t.pkgMaxAdAccounts}
          </label>
          <input
            id="pkg-max-accounts"
            type="number"
            min="0"
            step="1"
            value={maxAdAccounts}
            onChange={setString(setMaxAdAccounts)}
            placeholder={t.pkgUnlimitedPlaceholder}
            className={inputClass}
          />
        </div>
        <div className="flex flex-col gap-(--s-2)">
          <label htmlFor="pkg-max-campaigns" className="text-t-1 font-medium text-muted-foreground">
            {t.pkgMaxCampaigns}
          </label>
          <input
            id="pkg-max-campaigns"
            type="number"
            min="0"
            step="1"
            value={maxCampaigns}
            onChange={setString(setMaxCampaigns)}
            placeholder={t.pkgUnlimitedPlaceholder}
            className={inputClass}
          />
        </div>
        <div className="flex flex-col gap-(--s-2)">
          <label htmlFor="pkg-retention" className="text-t-1 font-medium text-muted-foreground">
            {t.pkgRetentionDays}
          </label>
          <input
            id="pkg-retention"
            type="number"
            min="0"
            step="1"
            value={retentionDays}
            onChange={setString(setRetentionDays)}
            placeholder={t.pkgUnlimitedPlaceholder}
            className={inputClass}
          />
        </div>
      </div>

      <div className="grid gap-(--s-4) lg:grid-cols-2">
        <fieldset className="flex flex-col gap-(--s-3) rounded-lg border border-border p-(--s-4)">
          <legend className="px-(--s-2) text-t-1 font-semibold">{t.pkgDefaultKpis}</legend>
          {KPI_GROUPS.map((group) => {
            const groupKpis = KPI_CATALOG.filter((def) => def.group === group.key);
            return (
              <div key={group.key} className="flex flex-col gap-(--s-15)">
                <p className="text-t-2 font-medium text-muted-foreground">
                  {KPI_GROUP_LABELS_EN[group.key]}
                </p>
                {groupKpis.map((definition) => (
                  <label
                    key={definition.key}
                    className="flex cursor-pointer items-center gap-(--s-2) text-t-1"
                  >
                    <input
                      type="checkbox"
                      checked={visibleKpis.includes(definition.key)}
                      onChange={() => toggleKpi(definition.key)}
                      className="size-4 rounded border-border accent-primary"
                    />
                    {getAdminKpiTitle(definition.key)}
                  </label>
                ))}
              </div>
            );
          })}
        </fieldset>

        <div className="flex flex-col gap-(--s-4)">
          <fieldset className="flex flex-col gap-(--s-2) rounded-lg border border-border p-(--s-4)">
            <legend className="px-(--s-2) text-t-1 font-semibold">{t.pkgFeatures}</legend>
            <label className="flex cursor-pointer items-center gap-(--s-2) text-t-1">
              <input
                type="checkbox"
                checked={features.charts}
                onChange={() => toggleFeature("charts")}
                className="size-4 rounded border-border accent-primary"
              />
              {t.featureCharts}
            </label>
            <label className="flex cursor-pointer items-center gap-(--s-2) text-t-1">
              <input
                type="checkbox"
                checked={features.dataExport}
                onChange={() => toggleFeature("dataExport")}
                className="size-4 rounded border-border accent-primary"
              />
              {t.featureDataExport}
            </label>
            <label className="flex cursor-pointer items-center gap-(--s-2) text-t-1">
              <input
                type="checkbox"
                checked={features.advancedReporting}
                onChange={() => toggleFeature("advancedReporting")}
                className="size-4 rounded border-border accent-primary"
              />
              {t.featureAdvancedReporting}
            </label>
          </fieldset>

          <fieldset className="flex flex-col gap-(--s-3) rounded-lg border border-border p-(--s-4)">
            <legend className="px-(--s-2) text-t-1 font-semibold">{t.pkgPricingDefaults}</legend>
            {PRICABLE_METRICS.map((metric) => (
              <div key={metric} className="flex flex-col gap-(--s-15)">
                <p className="text-t-2 font-medium text-muted-foreground">
                  {getAdminKpiTitle(metric)}
                </p>
                <div className="grid grid-cols-3 gap-(--s-2)">
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={pricing[metric].percentageMarkup}
                    onChange={setPricingField(metric, "percentageMarkup")}
                    placeholder={t.pkgPricingPercentagePlaceholder}
                    aria-label={tpl(t.pkgPricingPercentageAria, {
                      metric: getAdminKpiTitle(metric),
                    })}
                    className={inputClass}
                  />
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={pricing[metric].fixedMarkup}
                    onChange={setPricingField(metric, "fixedMarkup")}
                    placeholder={t.pkgPricingFixedPlaceholder}
                    aria-label={tpl(t.pkgPricingFixedAria, {
                      metric: getAdminKpiTitle(metric),
                    })}
                    className={inputClass}
                  />
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={pricing[metric].minimumCustomerValue}
                    onChange={setPricingField(metric, "minimumCustomerValue")}
                    placeholder={t.pkgPricingMinimumPlaceholder}
                    aria-label={tpl(t.pkgPricingMinimumAria, {
                      metric: getAdminKpiTitle(metric),
                    })}
                    className={inputClass}
                  />
                </div>
              </div>
            ))}
          </fieldset>
        </div>
      </div>

      <div className="flex items-center gap-(--s-3)">
        <Button onClick={handleSave} disabled={!canSave}>
          {saveState.status === "saving" ? t.clientCreateSaving : t.pkgSave}
        </Button>
        {saveState.status === "success" && (
          <p className="text-t-1 text-emerald-600">{t.pkgSaved}</p>
        )}
        {saveState.status === "error" && (
          <p className="text-t-1 text-destructive">{saveState.message}</p>
        )}
      </div>
    </section>
  );
}