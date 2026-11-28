import { Region, RegionHeader } from "@/components/ui/region";
import { StateBlock } from "@/components/ui/state-block";

export interface FeatureSectionProps {
  /** عنوان بخش، مثلا "نمودارها". */
  title: string;
  /** توضیح کوتاه زیر عنوان. */
  description?: string;
  /** پیام وضعیت خالی — هیچ داده‌ی ساختگی در این بخش رندر نمی‌شود. */
  emptyState: string;
}

/**
 * Presentational shell for a feature surface that is gated behind a
 * Package feature flag. It renders only a titled section with an honest
 * empty state — it never fabricates charts, metrics, or export content.
 * The page decides whether to mount it based on the server-resolved
 * feature entitlements (lib/package-features.ts); this component has no
 * knowledge of packages, access, or the database.
 *
 * `data-slot` stays on the outer element because it is a stable hook, while
 * the heading band and the empty state come from the approved primitives so
 * this surface cannot drift from the rest of the product's states.
 */
export function FeatureSection({
  title,
  description,
  emptyState,
}: FeatureSectionProps) {
  return (
    <div data-slot="feature-section">
      <Region variant="surface">
        <RegionHeader
          headingLevel={2}
          title={title}
          description={description}
        />
        <StateBlock description={emptyState} role={null} />
      </Region>
    </div>
  );
}