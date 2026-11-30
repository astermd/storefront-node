import { PaymentDescriptor } from '../payment/payment-descriptor';

/** The payment a treatments sync reports: a live descriptor, or its stored `toArray()` form. */
export type SyncedPayment = PaymentDescriptor | Record<string, unknown>;
import { Totals } from './totals';

/**
 * Reports checkout funnel events to the EMR — a port, not called directly from `CheckoutService`'s tests, so a
 * failure here can never become the buyer's problem (`[20.1]`); every call site wraps these in
 * `PostChargeGuard.run()` once the charge has happened, and the pre-charge `checkoutVisited()` call
 * degrades silently on its own.
 *
 * Bound to `EmrCheckoutEventReporter` in `CoreModule`; `NullCheckoutEventReporter` is the no-op
 * implementation.
 */
export interface CheckoutEventReporter {
  /**
   * The checkout page was reached. Recorded on render rather than on submit because every later
   * order event is an update, and the EMR answers an update for a session with no checkout record
   * with a 404: the funnel has to be opened here or every order event is lost.
   */
  checkoutVisited(sessionUuid: string | null, totals: Totals): Promise<void>;
  /**
   * The buyer finished the shipping half of the checkout form. The form is one page, so "finished"
   * is the address block becoming complete rather than a step being submitted; the caller decides
   * when that is and fires this once per journey.
   *
   * @param productId the EMR id of the product being checked out, or null when no line carries one
   */
  addedShippingInfo(sessionUuid: string | null, totals: Totals, productId: string | null): Promise<void>;
  /**
   * The buyer submitted their payment details, before the provider is asked to charge them.
   *
   * @param productId the EMR id of the product being checked out, or null when no line carries one
   * @param paymentMethod the credential's kind, as `PaymentCredential` names it
   */
  addedPaymentInfo(sessionUuid: string | null, totals: Totals, productId: string | null, paymentMethod: string): Promise<void>;
  orderPlaced(sessionUuid: string | null, totals: Totals, paymentMethod: string, references: string[], payment: PaymentDescriptor): Promise<void>;
  orderDeclined(sessionUuid: string | null, totals: Totals, paymentMethod: string, reference: string | null, reason: string, payment: PaymentDescriptor | null): Promise<void>;
  orderBump(sessionUuid: string | null, slug: string, accepted: boolean): Promise<void>;
  /** `[16.7]`: fired once per offer, the moment it is first shown. */
  upsellOffered(sessionUuid: string | null, slug: string, name: string): Promise<void>;
  upsellAccepted(sessionUuid: string | null, slug: string, name: string): Promise<void>;
  /** Covers both an outright decline and a charge the provider refused — `UpsellService` reports both this way. */
  upsellDeclined(sessionUuid: string | null, slug: string, name: string): Promise<void>;
  /** `[17.6]`: the funnel's final event, batching every reference the journey placed. */
  journeyCompleted(
    sessionUuid: string | null,
    placed: boolean,
    subtotalCents: number,
    paidTotalCents: number,
    paymentMethod: string | null,
    references: string[],
    opportunityId: string | null,
  ): Promise<void>;
  /** `[17.2]`: tells the EMR which of this journey's orders to sync as treatments. */
  treatmentsSynced(sessionUuid: string | null, references: string[], payment?: SyncedPayment | null): Promise<void>;
}
