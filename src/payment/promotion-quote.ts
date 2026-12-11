/**
 * What the provider said about one
 * discount code, quoted against the cart about to be charged.
 */
export class PromotionQuote {
  private constructor(
    public readonly code: string,
    public readonly accepted: boolean,
    public readonly discountCents: number,
    public readonly reason: string | null,
    /** The provider's own explanation of a refusal, set only from text known to be about the code — shown to the buyer as given. */
    public readonly notice: string | null = null,
    /** The pricing system's own id for the code, for a provider whose order names the discount by it rather than by the code. */
    public readonly reference: string | null = null,
    /** Line slug → that line's share of the discount, when the provider gave one that adds up to the total. */
    public readonly lineDiscounts: Record<string, number> = {},
  ) {}

  static accepted(code: string, discountCents: number, reference: string | null = null, lineDiscounts: Record<string, number> = {}): PromotionQuote {
    return new PromotionQuote(code, true, Math.max(0, discountCents), null, null, reference, lineDiscounts);
  }

  static rejected(code: string, reason: string, notice: string | null = null): PromotionQuote {
    return new PromotionQuote(code, false, 0, reason, notice);
  }
}
