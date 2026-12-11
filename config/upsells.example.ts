/**
 * Client-owned, not `src/` — a real deployment may
 * edit this file directly.
 *
 * Post-purchase upsells — offers presented *after* a successful charge, each placing its own
 * separate order against the instrument the provider already holds. Distinct from
 * `config/cross-sells.ts`'s checkout order bumps, which ride along on the main order.
 *
 * **Keyed by the upsell, not by the trigger** — the opposite arrangement to cross-sells, and the
 * reason is ordering: exactly one upsell is presented per step, so the offers have to be a
 * single ordered list rather than assembled from several trigger buckets.
 *
 * **This is the template, not the live file.** Copy it to `config/upsells.ts` and configure the
 * copy (`cp config/upsells.example.ts config/upsells.ts`). The copy is gitignored, like the synced
 * catalog whose slugs it names, so no commit or update overwrites it. With no `config/upsells.ts`
 * there are no upsells and the buyer goes from checkout straight to the receipt.
 *
 * The template is empty because an upsell is only valid against a catalog that holds the product
 * with a provider mapping, and no catalog ships with this repository.
 *
 * `image` may be omitted for the product's catalog image, or `false` for no image.
 */
export interface UpsellRow {
  slug: string;
  variant_id?: string | null;
  offer_after: string[];
  eyebrow?: string;
  headline?: string;
  body?: string;
  bullets?: string[];
  image?: string | false | null;
  price_cents_override?: number | null;
  accept_label?: string;
  decline_label?: string;
  footnote?: string;
}

export interface UpsellsConfig {
  upsells: Record<string, UpsellRow>;
}

export const upsellsConfig: UpsellsConfig = {
  upsells: {},
};
