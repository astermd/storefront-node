/**
 * A stored promotion quote: the code and
 * the discount it earned, at the moment it was quoted.
 *
 * `reference` is the pricing system's own id for the code when it gave one
 * (`PromotionQuote.reference`), kept with the code so the order can name the discount the way that
 * system will look it up again.
 */
export class Promotion {
  constructor(
    public readonly code: string,
    public readonly discountCents: number,
    public readonly reference: string | null = null,
    /** Line slug → that line's share of the discount; empty when the provider gave only the total. */
    public readonly lineDiscounts: Record<string, number> = {},
  ) {}

  /** That line's share of the discount, or 0 when the provider gave only the total. */
  discountOn(slug: string): number {
    return this.lineDiscounts[slug] ?? 0;
  }

  toArray(): { code: string; discount_cents: number; reference?: string; line_discounts?: Record<string, number> } {
    const stored: { code: string; discount_cents: number; reference?: string; line_discounts?: Record<string, number> } = {
      code: this.code,
      discount_cents: this.discountCents,
    };
    if (this.reference !== null) {
      stored.reference = this.reference;
    }
    if (Object.keys(this.lineDiscounts).length > 0) {
      stored.line_discounts = this.lineDiscounts;
    }
    return stored;
  }

  /** Returns null on any shape mismatch rather than trusting an old/corrupt journey-state row. */
  static fromArray(stored: Record<string, unknown> | null | undefined): Promotion | null {
    if (stored === null || stored === undefined) return null;
    if (typeof stored.code !== 'string' || typeof stored.discount_cents !== 'number') return null;
    const reference = stored.reference;
    return new Promotion(
      stored.code,
      stored.discount_cents,
      typeof reference === 'string' && reference !== '' ? reference : null,
      Promotion.lineDiscounts(stored.line_discounts, stored.discount_cents),
    );
  }

  /** The stored breakdown, or none when it is not a breakdown of `total`: it is display only. */
  private static lineDiscounts(stored: unknown, total: number): Record<string, number> {
    if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return {};

    const lines: Record<string, number> = {};
    for (const [slug, cents] of Object.entries(stored)) {
      if (slug === '' || typeof cents !== 'number' || !Number.isInteger(cents) || cents < 0) return {};
      lines[slug] = cents;
    }

    return Object.values(lines).reduce((sum, cents) => sum + cents, 0) === total ? lines : {};
  }
}
