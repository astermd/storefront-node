import { createHash } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import type { Request } from 'express';
import { CHECKOUT_EVENT_REPORTER, EMR_VERIFICATION_GATEWAY, ORDER_RECORDER, PAYMENT_ADAPTER, PRODUCT_CATALOG } from '../core/tokens';
import { Cart } from '../domain/cart';
import { CartLine } from '../domain/cart-line';
import { CartOutcome } from '../domain/cart-outcome';
import { CartRules } from '../domain/cart-rules';
import { ProductCatalog, ProductVariant } from '../domain/product-catalog';
import { NullVerificationGateway } from '../emr/null-verification-gateway';
import { VerificationGateway } from '../emr/verification-gateway';
import { TeleformSource } from '../forms/teleform-source';
import { AnswerSet } from '../forms/answer-set';
import { Definition } from '../forms/definition';
import { FlowDefinition } from '../funnel/flow-definition';
import { FurthestStep } from '../funnel/furthest-step';
import { CartStoreFactory } from '../journey/cart-store-factory';
import { JourneyState } from '../journey/journey-state';
import { JourneyStoreFactory } from '../journey/journey-store-factory';
import { CardDescriptor } from '../payment/card-descriptor';
import { OrderEnvelope } from '../payment/order-envelope';
import { OrderLine } from '../payment/order-line';
import { PaymentAdapter } from '../payment/payment-adapter';
import { PaymentCredential } from '../payment/payment-credential';
import { PaymentDescriptor } from '../payment/payment-descriptor';
import { PlacementOutcome } from '../payment/placement-outcome';
import { SettlementMode, SettlementModeValue } from '../payment/settlement-mode';
import { VariantPlans } from '../domain/variant-plans';
import { CardScrubber } from '../support/card-scrubber';
import { ConfigService } from '../support/config';
import { DatabaseRateLimiter } from '../support/database-rate-limiter';
import { OperatorLog } from '../support/operator-log';
import { RequestContext } from '../support/request-context';
import { Upsells } from '../upsell/upsells';
import { BuyerDetails } from './buyer-details';
import { BuyerValidator } from './buyer-validator';
import { CardNumber } from './card-number';
import { CheckoutAttempt } from './checkout-attempt';
import { CheckoutAttemptRepository, CheckoutAttemptTakenOver } from '../repository/checkout-attempt-repository';
import { CheckoutEventReporter } from './checkout-event-reporter';
import { CheckoutResult } from './checkout-result';
import { CheckoutBumpViewModel, CheckoutLineViewModel, CheckoutPlanViewModel, CheckoutSubscriptionViewModel, CheckoutViewModel } from './checkout-view-model';
import { ConsentRecord } from './consent-record';
import { Consents } from './consents';
import { IdempotencyKey } from './idempotency-key';
import { LeadConsentSync } from './lead-consent-sync';
import { OrderBumps } from './order-bumps';
import { OrderRecorder } from './order-recorder';
import { PostChargeGuard } from './post-charge-guard';
import { Prefill } from './prefill';
import { Promotion } from './promotion';
import { SettlementPolicy } from './settlement-policy';
import { Totals } from './totals';

/** Local event-name vocabulary for `JourneyState.emrEvents`'s dedup marker — inert while `CHECKOUT_EVENT_REPORTER` is Null-only. */
const CHECKOUT_VISITED_EVENT = 'checkout_visited';
const ORDER_DECLINED_EVENT = 'order_declined';
const ADDED_SHIPPING_INFO_EVENT = 'added_shipping_info';
const ADDED_PAYMENT_INFO_EVENT = 'added_payment_info';

/**
 * The fields that make up the shipping half of the form: complete and well-formed, they are what
 * `added_shipping_info` reports. Contact details are not among them — they belong to the buyer, not
 * to where the order goes.
 */
const SHIPPING_FIELDS = ['first_name', 'last_name', 'address_line', 'city', 'territory', 'postal_code'];

/**
 * The checkout page's whole decision
 * surface: what to render, and what happens when it is submitted.
 *
 * The **order of operations inside `submit()` is the specification's, not a convenience**, and
 * getting it wrong is silent. In order: refuse a flood before anything costs money (`[13.8]`);
 * re-price a stored discount code against the cart actually in hand (`[13.11]`, `[14.6b]`); validate
 * the buyer (`[13.5]`) and record the consents (`[26.5]`); re-run the geo gate against the freshly
 * submitted territory (`[13.6]`, `[13.7]`); store the buyer *before* the provider call (`[13.30]`);
 * claim the idempotency key (`[13.37]`); assemble one envelope for the whole cart (`[13.19]`); mark
 * the attempt sent; place it; and only then, on success, run `[13.32]`'s sequence.
 *
 * **Past the charge that reverses completely.** Once `PaymentAdapter.place()` has returned, the
 * money may have moved, and from that point no failure of ours may reach the buyer as a failure —
 * every write after the call runs inside `PostChargeGuard.run()`.
 *
 * **The card passes through and is never kept.** It arrives as a `PaymentCredential` and is handed
 * to the adapter, and that is the end of it — nothing here writes it anywhere, and no field of
 * `JourneyState` carries it past this request.
 */
@Injectable()
export class CheckoutService {
  static readonly CONSENT_REQUIRED = 'Please agree to this to continue.';
  static readonly CORRECTIONS_NEEDED = 'Please correct the highlighted fields and try again.';
  static readonly RATE_LIMITED_NOTICE = 'Too many checkout attempts from this connection. Please wait a few minutes and try again.';
  static readonly IN_FLIGHT_NOTICE = 'Your order is being processed. Please wait a moment before submitting again.';
  static readonly CONFIRMING_NOTICE =
    'Your payment is being confirmed. Please wait a moment and reload this page rather than submitting again — your card may already have been charged.';
  static readonly UNRECORDABLE_NOTICE = 'We could not start your order just now. Please try again in a moment.';
  static readonly PROMOTION_DROPPED_NOTICE = 'Your discount code no longer applies to your order, so it has been removed. Please review your total.';
  static readonly PROMOTION_REPRICED_NOTICE = 'Your order changed, so your discount has been recalculated. Please review your total before paying.';
  static readonly UNAVAILABLE_LINE = 'One of the items in your order is not available for purchase right now. Please remove it and try again.';
  /**
   * Where a payment waiting on the buyer's bank is finished (`[14.22]`). Also the address the
   * provider sends the buyer back to after a redirect-style verification, which is why it is a GET:
   * that return is a browser navigation, and the page it lands on decides from journey state alone,
   * never from what the URL carries.
   */
  static readonly CONFIRM_PATH = '/checkout/confirm/';
  /** Shown over the provider's verification step while it runs. */
  static readonly VERIFY_NOTICE = 'Your bank asked to verify this payment. Please complete the verification to finish your order.';
  /** The verification step ended without the payment: nothing was charged. */
  static readonly VERIFICATION_FAILED_NOTICE = 'Your bank could not verify this payment, so nothing was charged. Please try again or use a different card.';
  /**
   * A sub-action arrived while a payment is waiting on verification. Refused rather than applied:
   * the payment the bank is verifying is for the order as it stood, and changing the order under it
   * would finish a payment for a cart that no longer exists.
   */
  static readonly PAYMENT_PENDING_NOTICE = 'Please finish verifying your payment before changing your order.';
  /**
   * A challenge from an adapter that cannot finish one on the page (it declares no client action,
   * `[14.22]`) must never be reported as a placed order.
   */
  static readonly PENDING_ACTION_NOTICE =
    'Your payment could not be completed: your bank asked for an extra verification step this checkout cannot yet handle. Please try a different card, or contact support quoting reference %s.';

  private static readonly PAYMENT_METHOD = 'card';
  private static readonly CHECKOUT_STEP = 'checkout';
  private static readonly DEFAULT_STALE_AFTER_SECONDS = 120;

  private readonly clock: () => string;

  constructor(
    private readonly cartStoreFactory: CartStoreFactory,
    private readonly journeyStoreFactory: JourneyStoreFactory,
    private readonly rules: CartRules,
    @Inject(PRODUCT_CATALOG) private readonly catalog: ProductCatalog,
    @Inject(PAYMENT_ADAPTER) private readonly adapter: PaymentAdapter,
    private readonly consents: Consents,
    private readonly bumps: OrderBumps,
    @Inject(EMR_VERIFICATION_GATEWAY) private readonly verification: VerificationGateway,
    private readonly attempts: CheckoutAttemptRepository,
    private readonly limiter: DatabaseRateLimiter,
    @Inject(ORDER_RECORDER) private readonly orders: OrderRecorder,
    @Inject(CHECKOUT_EVENT_REPORTER) private readonly events: CheckoutEventReporter,
    private readonly forms: TeleformSource,
    private readonly flow: FlowDefinition,
    private readonly config: ConfigService,
    private readonly log: OperatorLog,
    private readonly postCharge: PostChargeGuard,
    private readonly upsells: Upsells,
    private readonly settlement: SettlementPolicy,
    @Inject(REQUEST) private readonly request: Request,
    @Optional() clock?: () => string,
    @Optional() private readonly leadConsent?: LeadConsentSync,
  ) {
    this.clock = clock ?? (() => new Date().toISOString());
  }

  /**
   * Everything the page renders. `submitted`, when present, **overrides prefill entirely** rather
   * than merging under it (`[13.30]`) — an intake answer winning over a correction typed at checkout
   * would silently undo the correction the buyer is retrying with. `paymentChallenge` is what the
   * provider's script needs to run a verification step the payment is waiting on (`[14.22]`); never
   * stored.
   */
  async view(
    submitted: BuyerDetails | null = null,
    errors: Record<string, string> = {},
    notice: string | null = null,
    paymentChallenge: string | null = null,
  ): Promise<CheckoutViewModel> {
    const cartStore = this.cartStoreFactory.get();
    const journeyStore = this.journeyStoreFactory.get();
    const cart = cartStore.currentCart();
    const state = journeyStore.currentState();

    const [promotion, repriced] = await this.repricePromotion(cart, state);
    const totals = Totals.of(cart.subtotalCents(), promotion);

    const resolvedNotice = notice ?? repriced;

    let prefill = await this.prefill(cart, state);
    if (submitted !== null) {
      prefill = { ...prefill, ...submitted.toArray() };
      // Unticked, the submission carries no billing keys; a billing address remembered from an
      // earlier render must not re-tick the box the buyer just cleared.
      if (!submitted.billingDifferent) {
        prefill = Object.fromEntries(Object.entries(prefill).filter(([field]) => !field.startsWith('billing_')));
      }
    }

    if (state === null || !state.hasEmrEvent(CHECKOUT_VISITED_EVENT)) {
      await this.events.checkoutVisited(journeyStore.sessionUuid(), totals);
      state?.recordEmrEvent(CHECKOUT_VISITED_EVENT);
    }

    const plans = this.planViewModels(cart);
    const subscriptions = this.subscriptionViewModels(cart);
    const quote = this.quoteEnvelope(cart, state);
    const settlement = this.adapter.settlementFor?.(quote) ?? quote.settlement;

    // The page promises a hold on every order. An order whose subscription plan takes its first
    // payment at once would be told it is held, so only a cart holding a subscription is told
    // otherwise — and only when the money really is taken.
    const paymentNotice = subscriptions.length > 0 && !SettlementMode.isAuthorize(settlement) ? CheckoutViewModel.NOTICE_CHARGE : CheckoutViewModel.NOTICE_HOLD;

    return new CheckoutViewModel(
      prefill,
      errors,
      resolvedNotice,
      totals,
      this.lineViewModels(cart, promotion),
      this.bumpViewModels(cart, prefill.territory ?? ''),
      plans[0] ?? null,
      this.consents.definitions(),
      this.adapter.capabilities(),
      promotion,
      this.currency(),
      cart.itemCount(),
      plans,
      cart.rxLines().length > 1,
      paymentChallenge,
      subscriptions,
      paymentNotice,
      settlement,
    );
  }

  /** One checkout submission, all the way to a placed order or a stated reason why not. */
  async submit(buyer: BuyerDetails, credential: PaymentCredential, consents: Record<string, unknown>, context: RequestContext | null = null): Promise<CheckoutResult> {
    const cartStore = this.cartStoreFactory.get();
    const journeyStore = this.journeyStoreFactory.get();
    const cart = cartStore.currentCart();
    const state = journeyStore.currentState();

    let totals = Totals.of(cart.subtotalCents(), Promotion.fromArray(state?.promotion ?? null));

    // 1. `[13.8]`: before anything costs money, and before the buyer's details are even looked at.
    if (!(await this.limiter.allow('checkout.submit', this.rateLimitIdentity(context)))) {
      this.log.info('checkout.rate_limited', {});
      return this.refusal(totals, CheckoutResult.REFUSED_RATE_LIMITED, CheckoutService.RATE_LIMITED_NOTICE);
    }

    // A payment this journey already sent is waiting on the buyer's bank (`[14.22]`). Another submit
    // cannot be a new attempt — the cart and buyer are the ones being verified — so the buyer is sent
    // back to finish the verification instead.
    if (state !== null && state.pendingPayment !== null) {
      return new CheckoutResult(PlacementOutcome.pendingAction(state.pendingPayment.reference, '', 'awaiting_verification'), totals, {}, null, CheckoutService.CONFIRM_PATH);
    }

    // The submission that arrives after the order it is for was already placed.
    const alreadyPlaced = cart.isEmpty() ? (state?.placedOrders ?? []) : [];
    if (alreadyPlaced.length > 0) {
      const reference = alreadyPlaced[alreadyPlaced.length - 1];
      this.log.info('checkout.already_placed', { reference });
      return new CheckoutResult(PlacementOutcome.placed(reference), totals, {}, null, this.onwardPath());
    }

    // 1b. `[13.11]`, `[14.6b]`: re-priced before validation, so every total below is the fresh one.
    const [promotion, repriced] = await this.repricePromotion(cart, state);
    totals = Totals.of(cart.subtotalCents(), promotion);

    if (repriced !== null) {
      return new CheckoutResult(PlacementOutcome.declined(null, repriced, 'promotion_repriced'), totals, {}, repriced);
    }

    // 2. `[13.5]` and `[26.5]`: both collected before either is reported.
    const errors = await BuyerValidator.validate(buyer, this.verification);
    const recorded = this.consents.record(consents);
    for (const key of recorded.missing) {
      errors[key] = CheckoutService.CONSENT_REQUIRED;
    }

    if (credential.kind === PaymentCredential.KIND_CARD) {
      const problem = CardNumber.problem(credential.number ?? '');
      if (problem !== null) errors.card_number = problem;
    }

    if (Object.keys(errors).length > 0) {
      return new CheckoutResult(PlacementOutcome.declined(null, CheckoutService.CORRECTIONS_NEEDED, 'validation_failed'), totals, errors);
    }

    // 3. `[13.6]`, `[13.7]`: re-run against the freshly submitted territory across every line.
    const geo = this.rules.applyTerritory(cart, buyer.territory);
    if (!geo.accepted) {
      return new CheckoutResult(PlacementOutcome.declined(null, geo.notice ?? '', 'geo_blocked'), totals, {}, geo.notice);
    }
    cartStore.save(cart);

    // 4. `[13.30]`: stored before the provider is called, so a decline still re-fills the form.
    state?.storeBuyer(buyer.toArray());
    if (state !== null) {
      state.consents = recorded.records.map((record) => record.toArray() as JourneyState['consents'][number]);
    }

    // 4a. The form validated, so both halves of it have been filled in. Reported here, before
    //     anything is charged, so the EMR hears the detail events ahead of the order event this
    //     request may send. The shipping one normally went out from the page as the address was
    //     completed; a buyer without JavaScript reaches this line first.
    await this.reportShippingInfo(cart, state, totals);
    await this.reportDetailOnce(state, ADDED_PAYMENT_INFO_EVENT, () =>
      this.events.addedPaymentInfo(journeyStore.sessionUuid(), totals, CheckoutService.productIdFor(cart), credential.kind),
    );

    // 5. `[13.37]`: the claim, and the sent marker below it, are the last two things that can fail
    //    before money moves.
    const key = IdempotencyKey.forSubmit(journeyStore.sessionUuid(), this.sessionKey(), cart, buyer.toArray());

    let claimedAt: string | null;
    try {
      claimedAt = await this.claim(key);
    } catch (error) {
      this.log.error('checkout.attempt_unrecordable', { reason: CardScrubber.scrub(error instanceof Error ? error.message : String(error)) });
      return this.refusal(totals, CheckoutResult.REFUSED_UNRECORDABLE, CheckoutService.UNRECORDABLE_NOTICE);
    }

    if (claimedAt === null) {
      return this.duplicate(key, totals);
    }

    // 6. `[13.19]`–`[13.23]`: one order for the whole cart.
    const lines = this.orderLines(cart);
    for (const line of lines) {
      if (line.isChargeable() || line.isFree()) continue;

      await this.releaseQuietly(key, claimedAt);
      this.log.error('checkout.priced_line_unmapped', { slug: line.slug });

      return new CheckoutResult(
        PlacementOutcome.declined(null, CheckoutService.UNAVAILABLE_LINE, 'priced_line_unmapped'),
        totals,
        {},
        CheckoutService.UNAVAILABLE_LINE,
      );
    }

    const envelope = this.envelopeFor(cart, state, buyer, totals, promotion, key, context, lines);

    // 6b. The provider has to be able to honour the settlement mode this order resolved to.
    if (SettlementMode.isAuthorize(envelope.settlement) && !this.adapter.capabilities().supportsAuthorizeCapture) {
      await this.releaseQuietly(key, claimedAt);
      this.log.error('checkout.settlement_unsupported', {
        provider: this.adapter.capabilities().providerCategory,
        settlement: envelope.settlement,
        anchor: envelope.anchorSlug,
      });

      return new CheckoutResult(PlacementOutcome.declined(null, CheckoutService.UNAVAILABLE_LINE, 'settlement_unsupported'), totals, {}, CheckoutService.UNAVAILABLE_LINE);
    }

    // 7. Written before the call rather than after it — the width of one network round trip is all
    //    it takes for a request that dies mid-charge to invite a stale-takeover replay.
    try {
      await this.attempts.markSent(key, claimedAt);
    } catch (error) {
      if (error instanceof CheckoutAttemptTakenOver) {
        this.log.warning('checkout.attempt_taken_over', {
          idempotency_key: key,
          session_uuid: journeyStore.sessionUuid(),
          amount_cents: totals.totalCents,
          reason: error.message,
        });
        return this.duplicate(key, totals);
      }

      this.log.error('checkout.attempt_unrecordable', { reason: CardScrubber.scrub(error instanceof Error ? error.message : String(error)) });
      await this.releaseQuietly(key, claimedAt);
      return this.refusal(totals, CheckoutResult.REFUSED_UNRECORDABLE, CheckoutService.UNRECORDABLE_NOTICE);
    }

    // 8. The adapter never throws for a provider-side outcome. Everything below this line is past
    //    the point of no return.
    const outcome = await this.adapter.place(envelope, credential);
    await this.settleAttempt(key, claimedAt, outcome, totals);

    if (outcome.state === PlacementOutcome.PENDING_ACTION && state !== null && outcome.reference !== null && this.adapter.capabilities().supportsClientAction) {
      // 9a. `[14.22]`: the provider can finish this on the page. The buyer is sent to the confirm
      //     step, which asks the provider for the challenge and renders it; the key stays claimed
      //     (settleAttempt kept it) so nothing can place this cart again while the bank is deciding.
      //     Only identifiers are kept — the client action is a secret and the confirm step asks for
      //     it again rather than reading it from anywhere.
      state.pendingPayment = { reference: outcome.reference, idempotency_key: key, claimed_at: claimedAt };
      state.wipePaymentCredential();
      this.log.info('checkout.payment_challenged', { reference: outcome.reference });

      return new CheckoutResult(outcome, totals, {}, null, CheckoutService.CONFIRM_PATH);
    }

    if (outcome.state === PlacementOutcome.PENDING_ACTION) {
      // 9b. The key is deliberately NOT released — the provider has already created an order.
      return this.stopped(
        state,
        totals,
        outcome,
        CheckoutService.PENDING_ACTION_NOTICE.replace('%s', outcome.reference ?? ''),
        CheckoutService.paymentDescriptor(credential, envelope.settlement, outcome, totals, false),
      );
    }

    if (!outcome.isPlaced()) {
      // 10. `[13.30]`: cart intact, buyer on checkout, the provider's own reason shown verbatim.
      //
      //     A provider that prices the discount code again at payment and finds it changed refuses
      //     with step 1b's raw status. The stored code is dropped, so the page shows the real total
      //     and the buyer applies the code again, rather than resubmitting a discount that will be
      //     refused the same way.
      if (outcome.rawStatus === 'promotion_repriced') {
        this.storePromotion(state, cart, null);
      }

      return this.stopped(state, totals, outcome, outcome.reason, CheckoutService.paymentDescriptor(credential, envelope.settlement, outcome, totals, false));
    }

    return this.placed(state, cart, envelope, outcome, credential, totals, recorded.records);
  }

  /** Whether this journey has a payment waiting on the buyer's bank (`[14.22]`). */
  hasPendingPayment(): boolean {
    return (this.journeyStoreFactory.get().currentState()?.pendingPayment ?? null) !== null;
  }

  /**
   * Finishes a payment a challenge left pending, once the buyer has answered it (`[14.22]`).
   *
   * The provider decides, not the request: the reference comes from journey state, and
   * `PaymentAdapter.resume()` reads what became of it. Three answers, as at placement. Still waiting
   * is the challenge again, for the page to run. A decline took no money, so the key goes back and
   * the buyer is on checkout with the cart intact, exactly as after a decline at submit. A placement
   * runs the same post-charge sequence a submit runs (`placed()`).
   *
   * Nothing here re-prices or re-validates: the buyer was validated, their consents recorded and the
   * discount priced before the payment was sent. The one thing worth checking is that the cart is
   * still the one that was sent, and a cart that changed is recorded as charged anyway and logged for
   * a human, because the payment stands either way.
   */
  async resume(context: RequestContext | null = null): Promise<CheckoutResult> {
    const cartStore = this.cartStoreFactory.get();
    const journeyStore = this.journeyStoreFactory.get();
    const cart = cartStore.currentCart();
    const state = journeyStore.currentState();
    const promotion = Promotion.fromArray(state?.promotion ?? null);
    const totals = Totals.of(cart.subtotalCents(), promotion);
    const pending = state?.pendingPayment ?? null;

    if (state === null || pending === null) {
      // Nothing to finish: a reload after the order completed, or a provider redirect that arrived
      // after the page already finished it. The buyer goes where their journey says they belong.
      const placedAny = (state?.placedOrders ?? []).length > 0;

      return new CheckoutResult(
        PlacementOutcome.declined(null, '', 'nothing_pending'),
        totals,
        {},
        null,
        placedAny && cart.isEmpty() ? this.onwardPath() : this.flow.pathFor(CheckoutService.CHECKOUT_STEP),
      );
    }

    const outcome = await this.adapter.resume(pending.reference);

    if (outcome.state === PlacementOutcome.PENDING_ACTION) {
      return new CheckoutResult(outcome, totals, {}, CheckoutService.VERIFY_NOTICE, null, null, outcome.clientAction);
    }

    const key = pending.idempotency_key;
    const claimedAt = pending.claimed_at;
    state.pendingPayment = null;

    const buyer = BuyerDetails.fromStored(state.buyer);
    const envelope = this.envelopeFor(cart, state, buyer, totals, promotion, key, context);
    const credential = PaymentCredential.token(pending.reference);

    if (!outcome.isPlaced()) {
      // The bank refused, or the buyer abandoned the step: the provider took no money, so the key
      // goes back for a retry with another card, as a decline at placement does.
      await this.releaseQuietly(key, claimedAt);

      return this.stopped(state, totals, outcome, CheckoutService.VERIFICATION_FAILED_NOTICE, CheckoutService.paymentDescriptor(credential, envelope.settlement, outcome, totals, false));
    }

    await this.postCharge.run('record_outcome', outcome.reference, () => this.attempts.resolvePending(key, claimedAt, CheckoutAttempt.encodeOutcome(outcome)));

    if (IdempotencyKey.forSubmit(journeyStore.sessionUuid(), this.sessionKey(), cart, buyer.toArray()) !== key) {
      this.log.error('checkout.resume_cart_changed', {
        ...this.reconcilable(key, totals, outcome.reference, CheckoutAttemptRepository.STATE_COMPLETE),
        reason: 'the cart or buyer changed while the payment was being verified; the order is recorded against the cart as it is now',
      });
    }

    const consents = state.consents.map((stored) => ConsentRecord.fromArray(stored)).filter((record): record is ConsentRecord => record !== null);

    return this.placed(state, cart, envelope, outcome, credential, totals, consents);
  }

  /** Accepts or withdraws one order bump (`[27.1]`, `[27.11]`). */
  async toggleBump(slug: string): Promise<CartOutcome> {
    const cartStore = this.cartStoreFactory.get();
    const journeyStore = this.journeyStoreFactory.get();
    const cart = cartStore.currentCart();
    const state = journeyStore.currentState();

    if ((state?.pendingPayment ?? null) !== null) {
      return CartOutcome.rejected(CheckoutService.PAYMENT_PENDING_NOTICE);
    }

    if ((state?.acceptedBumps ?? []).includes(slug) && cart.has(slug)) {
      const outcome = this.rules.remove(cart, slug);
      if (outcome.accepted && state !== null) {
        state.acceptedBumps = state.acceptedBumps.filter((accepted) => accepted !== slug);
        cartStore.save(cart);
        await this.events.orderBump(journeyStore.sessionUuid(), slug, false);
      }
      return outcome;
    }

    const bump = this.bumps.offeredFor(cart, this.territoryFor(cart, state)).find((candidate) => candidate.slug === slug) ?? null;
    if (bump === null) {
      return CartOutcome.rejected(CartRules.UNKNOWN_PRODUCT);
    }

    const outcome = this.rules.add(cart, bump.slug, bump.variantId);
    if (!outcome.accepted) return outcome;

    // `[27.12]`: the reduced price applies to this line and does not alter the catalog.
    const line = cart.line(bump.slug);
    if (line !== null) {
      line.unitPriceCents = bump.priceCents();
    }

    if (state !== null && !state.acceptedBumps.includes(bump.slug)) {
      state.acceptedBumps.push(bump.slug);
    }
    cartStore.save(cart);

    await this.events.orderBump(journeyStore.sessionUuid(), bump.slug, true);

    return outcome;
  }

  /** Prices a discount code against the current cart and stores what the provider said (`[13.11]`, `[13.13]`). */
  async applyPromotion(code: string, context: RequestContext | null = null): Promise<CartOutcome> {
    // Nothing to apply, and nothing to say about it. Pressing Enter in any checkout field arrives
    // here too (the page's first submit button is the promo one, so no keystroke can place an
    // order), and a buyer who pressed it in the email box must not be told a code failed.
    if (code.trim() === '') {
      return CartOutcome.accepted();
    }

    if (!this.adapter.capabilities().supportsPromotions) {
      return CartOutcome.rejected('Discount codes are not available.');
    }

    if (this.hasPendingPayment()) {
      return CartOutcome.rejected(CheckoutService.PAYMENT_PENDING_NOTICE);
    }

    if (!(await this.limiter.allow('checkout.promo', this.rateLimitIdentity(context)))) {
      return CartOutcome.rejected(CheckoutService.RATE_LIMITED_NOTICE);
    }

    const cartStore = this.cartStoreFactory.get();
    const journeyStore = this.journeyStoreFactory.get();
    const cart = cartStore.currentCart();
    const state = journeyStore.currentState();
    const [promotion, refusal] = await this.quoteAgainst(cart, state, code);

    if (promotion === null) {
      return CartOutcome.rejected(refusal ?? 'That discount code could not be applied.');
    }

    this.storePromotion(state, cart, promotion);

    return CartOutcome.accepted(`Discount code ${promotion.code} applied.`);
  }

  /** `[13.13]`: removing the code removes the discount, and nothing else. */
  removePromotion(): void {
    // The discount is part of the payment the bank is verifying.
    if (this.hasPendingPayment()) return;

    this.storePromotion(this.journeyStoreFactory.get().currentState(), null, null);
  }

  /** `[12.4]`, `[12.7]`: choosing a plan is what gives an Rx line a price. */
  choosePlan(slug: string, variantId: string): CartOutcome {
    if (this.hasPendingPayment()) {
      return CartOutcome.rejected(CheckoutService.PAYMENT_PENDING_NOTICE);
    }

    const cartStore = this.cartStoreFactory.get();
    const cart = cartStore.currentCart();
    const outcome = this.rules.chooseVariant(cart, slug, variantId);

    if (outcome.accepted) {
      cartStore.save(cart);
    }

    return outcome;
  }

  /**
   * Removes a line from the checkout's order summary, by the cart's own rule (`CartRules.remove()`):
   * an attachment the cart added for another product is refused with the cart's notice, and its
   * parent takes it with it. Added so a buyer who arrives with something they no longer
   * want is not sent away from checkout to drop it. An accepted order bump removed this way is no
   * longer counted as accepted.
   */
  removeLine(slug: string): CartOutcome {
    if (this.hasPendingPayment()) {
      return CartOutcome.rejected(CheckoutService.PAYMENT_PENDING_NOTICE);
    }

    const cartStore = this.cartStoreFactory.get();
    const cart = cartStore.currentCart();
    const outcome = this.rules.remove(cart, slug);

    if (outcome.accepted) {
      const state = this.journeyStoreFactory.get().currentState();
      if (state !== null) state.acceptedBumps = state.acceptedBumps.filter((accepted) => accepted !== slug);
      cartStore.save(cart);
    }

    return outcome;
  }

  /** `[12.4]`: choosing which subscription plan a line is sold on re-prices it. */
  chooseSubscription(slug: string, planId: string): CartOutcome {
    if (this.hasPendingPayment()) {
      return CartOutcome.rejected(CheckoutService.PAYMENT_PENDING_NOTICE);
    }

    const cartStore = this.cartStoreFactory.get();
    const cart = cartStore.currentCart();
    const outcome = this.rules.chooseSubscription(cart, slug, planId);

    if (outcome.accepted) {
      cartStore.save(cart);
    }

    return outcome;
  }

  /**
   * The page says the shipping half of the form is complete; report it once when the server agrees.
   *
   * Checked here rather than trusted, against the same rules the submit applies, so a request that
   * names a half-typed address reports nothing. The deliverability check is left out on purpose: it
   * is a round trip to the EMR, and this runs while the buyer is still typing.
   */
  async shippingInfoCompleted(buyer: BuyerDetails): Promise<void> {
    const cart = this.cartStoreFactory.get().currentCart();
    if (cart.isEmpty()) return;

    const errors = await BuyerValidator.validate(buyer, new NullVerificationGateway());
    if (SHIPPING_FIELDS.some((field) => errors[field] !== undefined)) return;

    const state = this.journeyStoreFactory.get().currentState();
    await this.reportShippingInfo(cart, state, Totals.of(cart.subtotalCents(), Promotion.fromArray(state?.promotion ?? null)));
  }

  private async reportShippingInfo(cart: Cart, state: JourneyState | null, totals: Totals): Promise<void> {
    await this.reportDetailOnce(state, ADDED_SHIPPING_INFO_EVENT, () =>
      this.events.addedShippingInfo(this.journeyStoreFactory.get().sessionUuid(), totals, CheckoutService.productIdFor(cart)),
    );
  }

  /**
   * Once per journey, through the deduplication `checkout_visited` uses and for the same reason: a
   * retried card or a re-typed address is the same step completed again, not a new one. The mark is
   * written whether or not the report reached the EMR, as the visit's is.
   */
  private async reportDetailOnce(state: JourneyState | null, event: string, report: () => Promise<void>): Promise<void> {
    if (state !== null && state.hasEmrEvent(event)) return;

    await report();
    state?.recordEmrEvent(event);
  }

  /**
   * The product a checkout is for, in the EMR's terms: the first prescription line, which is what
   * the visit was for, and otherwise the first line that carries an EMR id at all.
   */
  private static productIdFor(cart: Cart): string | null {
    let fallback: string | null = null;

    for (const line of cart.lines()) {
      if (line.emrProductId === null || line.emrProductId === '') continue;
      if (line.kind === 'rx' && !line.isChild()) return line.emrProductId;
      fallback ??= line.emrProductId;
    }

    return fallback;
  }

  /** Keeps what the buyer has typed, so a sub-action does not cost them the form (`[27.10]`). */
  rememberBuyer(buyer: BuyerDetails): void {
    // The stored buyer is the one the pending payment was sent for, and the order is finished
    // against it (`[14.22]`).
    if (this.hasPendingPayment()) return;

    this.journeyStoreFactory.get().currentState()?.storeBuyer(buyer.toArray());
  }

  /** `[13.32]`, in its own order. */
  private async placed(
    state: JourneyState | null,
    cart: Cart,
    envelope: OrderEnvelope,
    outcome: PlacementOutcome,
    credential: PaymentCredential,
    totals: Totals,
    consents: ConsentRecord[],
  ): Promise<CheckoutResult> {
    const reference = outcome.reference ?? '';
    const cartStore = this.cartStoreFactory.get();
    const journeyStore = this.journeyStoreFactory.get();
    const payment = CheckoutService.paymentDescriptor(credential, outcome.settlement, outcome, totals, true);

    // 2. Cleared in both the working copy and the durable one.
    await this.postCharge.run('clear_cart', reference, () => cartStore.save(new Cart()));

    if (state !== null) {
      // 3. `[13.17]`: dropped so it cannot bleed into the upsell flow.
      state.promotion = null;
      state.promotionQuotedAgainst = null;
      state.acceptedBumps = [];
      state.cartMirrored = false;

      // 4. What survives to pay for an upsell is the handle the provider issued, never the card.
      const reusable = outcome.reusableCredential;
      await this.postCharge.run('store_reusable_credential', reference, () => {
        if (reusable !== null && !reusable.isReusable()) return;
        state.storeReusableCredential(reusable);
      });

      // 5. `[16.1]`, `[16.2]`: the queue is built from what was just bought, once, here.
      state.upsellQueue = this.upsells.queueFor(CheckoutService.purchasedSlugs(cart));
      state.upsellCursor = 0;
      state.upsellOutcomes = {};
      state.upsellQuotes = {};

      // 6. The server-side half of the "order placed" signal.
      state.recordPlacedOrder(reference);
      // Kept for the receipt-time treatments sync, which re-reports these orders and would
      // otherwise overwrite the EMR's record of how they were paid with one that has no payment.
      state.paymentSummary = payment.toArray();

      // 7. `[21.7]`: paying for checkout is what completes it.
      FurthestStep.advance(state, CheckoutService.CHECKOUT_STEP);
    }

    await this.postCharge.run('record_order', reference, () => this.orders.record(envelope, outcome, credential, consents, this.adapter.capabilities().providerCategory));
    // The consent answers reach the buyer's lead on the platform, creating the lead when no intake
    // form did. After the order is recorded so a slow or failing platform call can never cost the
    // local record.
    const sessionUuid = journeyStore.sessionUuid();
    const leadConsent = this.leadConsent;
    if (leadConsent !== undefined && state !== null && sessionUuid !== null) {
      await this.postCharge.run('sync_lead_consent', reference, () => leadConsent.sync(sessionUuid, state, BuyerDetails.fromSubmitted(state.buyer), consents));
    }
    await this.postCharge.run('report_order_placed', reference, () =>
      this.events.orderPlaced(journeyStore.sessionUuid(), totals, CheckoutService.PAYMENT_METHOD, [reference], payment),
    );

    this.log.info('checkout.order_placed', { reference, anchor: envelope.anchorSlug });

    if (journeyStore.sessionUuid() === null) {
      this.log.info('checkout.placed_without_session', { reference });
    }

    return new CheckoutResult(outcome, totals, {}, null, this.onwardPath());
  }

  /**
   * How this order was paid for, for the reporting boundary. **The settlement is the argument, not
   * `outcome.settlement`** — a decline carries none, so reading it off the outcome would report
   * every refused authorization as an attempt to charge.
   */
  private static paymentDescriptor(
    credential: PaymentCredential,
    settlement: SettlementModeValue,
    outcome: PlacementOutcome,
    totals: Totals,
    held: boolean,
  ): PaymentDescriptor {
    const authorize = SettlementMode.isAuthorize(settlement);

    return new PaymentDescriptor(
      PaymentDescriptor.TYPE_CREDIT_CARD,
      authorize,
      outcome.preAuthQa,
      held && authorize ? totals.totalCents : null,
      CardDescriptor.fromCredential(credential, outcome.providerCardBrand, outcome.providerCardExpiry, outcome.providerCardLastFour),
    );
  }

  /** A decline or a challenge: the buyer stays on checkout with the cart untouched, and the card they typed is forgotten (`[15.8]`). */
  private async stopped(state: JourneyState | null, totals: Totals, outcome: PlacementOutcome, notice: string | null, payment: PaymentDescriptor | null = null): Promise<CheckoutResult> {
    state?.wipePaymentCredential();
    state?.recordEmrEvent(ORDER_DECLINED_EVENT);

    const journeyStore = this.journeyStoreFactory.get();
    await this.postCharge.run('report_order_declined', outcome.reference, () =>
      this.events.orderDeclined(journeyStore.sessionUuid(), totals, CheckoutService.PAYMENT_METHOD, outcome.reference, outcome.reason ?? outcome.rawStatus ?? '', payment),
    );

    return new CheckoutResult(outcome, totals, {}, notice === null ? null : (CardScrubber.scrub(notice) as string));
  }

  /** Someone else holds this key. */
  private async duplicate(key: string, totals: Totals): Promise<CheckoutResult> {
    const row = await this.attempts.outcomeFor(key);
    const attempt = row === null ? null : CheckoutAttempt.fromRow(row);

    if (attempt !== null && attempt.isComplete() && attempt.outcome !== null) {
      const stored = attempt.outcome;
      this.log.info('checkout.duplicate_replayed', { ...this.reconcilable(key, totals, stored.reference, CheckoutAttemptRepository.STATE_COMPLETE), replayed_state: stored.state });

      const notice = stored.isPlaced() ? null : stored.state === PlacementOutcome.PENDING_ACTION ? CheckoutService.PENDING_ACTION_NOTICE.replace('%s', stored.reference ?? '') : stored.reason;

      return new CheckoutResult(stored, totals, {}, notice, stored.isPlaced() ? this.onwardPath() : null);
    }

    if (attempt !== null && attempt.isSent()) {
      this.log.warning('checkout.duplicate_confirming', this.reconcilable(key, totals, attempt.outcome?.reference ?? null, CheckoutAttemptRepository.STATE_SENT));
      return this.refusal(totals, CheckoutResult.REFUSED_IN_FLIGHT, CheckoutService.CONFIRMING_NOTICE);
    }

    this.log.info('checkout.duplicate_in_flight', this.reconcilable(key, totals, null, attempt?.state ?? 'absent'));
    return this.refusal(totals, CheckoutResult.REFUSED_IN_FLIGHT, CheckoutService.IN_FLIGHT_NOTICE);
  }

  /** Records what the provider said against the attempt, in the one way that is safe for the outcome in hand. */
  private async settleAttempt(key: string, claimedAt: string, outcome: PlacementOutcome, totals: Totals): Promise<void> {
    if (CheckoutAttempt.releasesKey(outcome)) {
      await this.releaseQuietly(key, claimedAt);
      return;
    }

    if (!outcome.isPlaced() && outcome.state !== PlacementOutcome.PENDING_ACTION) {
      this.log.error('checkout.attempt_unresolved', {
        ...this.reconcilable(key, totals, outcome.reference, CheckoutAttemptRepository.STATE_SENT),
        raw_status: outcome.rawStatus,
        reason: 'the provider never answered, so the key is kept and no outcome is stored',
      });
      return;
    }

    await this.postCharge.run('record_outcome', outcome.reference, () => this.attempts.recordOutcome(key, CheckoutAttempt.encodeOutcome(outcome)));
  }

  private reconcilable(key: string, totals: Totals, reference: string | null, attemptState: string): Record<string, unknown> {
    return {
      idempotency_key: key,
      session_uuid: this.journeyStoreFactory.get().sessionUuid(),
      amount_cents: totals.totalCents,
      reference,
      attempt_state: attemptState,
    };
  }

  /** Gives the key back without letting a failed attempt to do so become the failure the buyer sees. */
  private async releaseQuietly(key: string, claimedAt: string): Promise<void> {
    try {
      await this.attempts.release(key, claimedAt);
    } catch (error) {
      this.log.error('checkout.attempt_not_released', { reason: CardScrubber.scrub(error instanceof Error ? error.message : String(error)) });
    }
  }

  /** Claims the key, taking over a claim old enough to have been abandoned. Only a `claimed` row is ever eligible, however old it is. */
  private async claim(key: string): Promise<string | null> {
    const now = this.clock();

    if (await this.attempts.claim(key, this.sessionKey(), now)) {
      return now;
    }

    const row = await this.attempts.outcomeFor(key);
    if (row === null || row.state !== CheckoutAttemptRepository.STATE_CLAIMED) {
      return null;
    }

    const age = (Date.parse(now) - Date.parse(row.createdAt)) / 1000;
    if (age < this.staleAfterSeconds()) {
      return null;
    }

    if (!(await this.attempts.renewClaim(key, this.sessionKey(), now, row.createdAt))) {
      return null;
    }

    this.log.warning('checkout.stale_attempt_reclaimed', { idempotency_key: key, session_uuid: this.journeyStoreFactory.get().sessionUuid(), age_seconds: age });

    return now;
  }

  /** A refusal the buyer cannot fix by editing the form. */
  private refusal(totals: Totals, because: string, notice: string): CheckoutResult {
    return new CheckoutResult(PlacementOutcome.declined(null, notice, because), totals, {}, notice, null, because);
  }

  /** Where a placed order sends the buyer: the upsell step when the flow declares one, the receipt otherwise. */
  private onwardPath(): string {
    for (const step of ['upsell', 'receipt']) {
      if (this.flow.allSteps()[step] !== undefined) {
        return this.flow.pathFor(step);
      }
    }
    return this.flow.pathFor(FlowDefinition.ENTRY_STEP);
  }

  /** The cart as provider-neutral order lines. */
  private orderLines(cart: Cart): OrderLine[] {
    return cart.lines().map((line) => {
      const variant = this.variantFor(line.slug, line.variantId);
      const provider: { offer_id?: string; product_id?: string; variant_id?: string } = variant?.provider ?? {};
      return new OrderLine(
        line.slug,
        line.name,
        provider.offer_id ?? null,
        provider.product_id ?? null,
        line.unitPriceCents,
        line.quantity,
        line.kind,
        // The EMR's own ids, from the line and the catalog variant it was priced from. A variant's id
        // is the product's own for a product without variants, which is how the EMR names one.
        line.emrProductId,
        CheckoutService.text(variant?.id) ?? line.variantId,
        // The plan the buyer chose for the variant, or its default, when the variant is sold on one —
        // the same plan the line's price and settlement came from (`VariantPlans`).
        CheckoutService.text(VariantPlans.chosen(variant, line.planId)?.id),
        CheckoutService.text(provider.variant_id),
      );
    });
  }

  /** A non-empty string, or null. */
  private static text(value: unknown): string | null {
    return typeof value === 'string' && value !== '' ? value : null;
  }

  /** The chosen variant, or the first one when nothing was chosen. */
  private variantFor(slug: string, variantId: string | null): ProductVariant | null {
    return VariantPlans.variant(this.catalog.product(slug), variantId);
  }

  /** The promotion that may be shown and charged against the cart in hand. */
  private async repricePromotion(cart: Cart, state: JourneyState | null): Promise<[Promotion | null, string | null]> {
    const stored = Promotion.fromArray(state?.promotion ?? null);
    if (stored === null || state === null) {
      return [stored, null];
    }

    const scope = CheckoutService.promotionScope(this.orderLines(cart));
    if (state.promotionQuotedAgainst === scope) {
      return [stored, null];
    }

    const [fresh] = await this.quoteAgainst(cart, state, stored.code);

    if (fresh === null) {
      this.storePromotion(state, cart, null);
      this.log.info('checkout.promotion_dropped', { code: stored.code });
      return [null, CheckoutService.PROMOTION_DROPPED_NOTICE];
    }

    this.storePromotion(state, cart, fresh);

    if (fresh.discountCents === stored.discountCents) {
      return [fresh, null];
    }

    this.log.info('checkout.promotion_repriced', { code: fresh.code, was_discount_cents: stored.discountCents, now_discount_cents: fresh.discountCents });

    return [fresh, CheckoutService.PROMOTION_REPRICED_NOTICE];
  }

  /**
   * One read-only quote of a code against one cart: the promotion, or null with the provider's own
   * reason for the refusal when it gave one fit to show the buyer.
   */
  private async quoteAgainst(cart: Cart, state: JourneyState | null, code: string): Promise<[Promotion | null, string | null]> {
    if (!this.adapter.capabilities().supportsPromotions) return [null, null];

    const quote = await this.adapter.quotePromotion(this.quoteEnvelope(cart, state), code);

    if (!quote.accepted) {
      this.log.info('checkout.promotion_rejected', { reason: quote.reason });
      return [null, quote.notice];
    }

    if (quote.discountCents > cart.subtotalCents()) {
      this.log.warning('checkout.promotion_exceeds_cart', { code: quote.code, discount_cents: quote.discountCents, subtotal_cents: cart.subtotalCents() });
      return [null, null];
    }

    return [new Promotion(quote.code, quote.discountCents, quote.reference, quote.lineDiscounts), null];
  }

  /** Stores a promotion together with the cart it is an answer about, or clears both. */
  private storePromotion(state: JourneyState | null, cart: Cart | null, promotion: Promotion | null): void {
    if (state === null) return;

    state.promotion = promotion?.toArray() ?? null;
    state.promotionQuotedAgainst = promotion === null || cart === null ? null : CheckoutService.promotionScope(this.orderLines(cart));
  }

  /** A digest of exactly what a quote is computed from. */
  private static promotionScope(lines: OrderLine[]): string {
    const material = lines
      .filter((line) => line.isChargeable())
      .map((line) => {
        const entry: Array<string | number | null | { variant: string }> = [line.providerOffer, line.providerItem, line.unitPriceCents, line.quantity];
        // A line sold on a plan is quoted by its plan, so a re-sync that moves the variant to another
        // plan has to invalidate the quote. Appended only when present, so a deployment that sells no
        // plans keeps the digests it already stored.
        if (line.planId !== null) entry.push(line.planId);
        // The provider's variant is quoted with the line too; appended only when present for the same reason.
        if (line.providerVariant !== null) entry.push({ variant: line.providerVariant });
        return entry;
      });
    return createHash('sha256').update(JSON.stringify(material)).digest('hex');
  }

  /**
   * `[13.19]`–`[13.23]`: one envelope for the whole cart. Shared by the submit that charges the cart
   * and by the request that finishes a payment a challenge left pending (`resume()`), so the order
   * recorded for a verified payment is assembled exactly as the one that was sent for verification.
   */
  private envelopeFor(
    cart: Cart,
    state: JourneyState | null,
    buyer: BuyerDetails,
    totals: Totals,
    promotion: Promotion | null,
    key: string,
    context: RequestContext | null,
    lines: OrderLine[] = this.orderLines(cart),
  ): OrderEnvelope {
    return new OrderEnvelope(
      lines,
      buyer.toBuyer(),
      totals.subtotalCents,
      totals.discountCents,
      totals.totalCents,
      this.currency(),
      promotion?.code ?? null,
      state?.attribution?.params ?? {},
      this.journeyStoreFactory.get().sessionUuid(),
      context?.clientIp ?? null,
      context?.userAgent ?? null,
      key,
      CheckoutService.anchorSlug(cart),
      // Resolved from the cart about to be charged; a line on a subscription plan settles as its
      // plan says.
      this.settlement.forLines(...cart.lines()),
      promotion?.reference ?? null,
      false,
      state?.opportunityId ?? null,
    );
  }

  /** A cheap envelope for pricing a discount code, and for asking the adapter how it will settle the cart before the page is rendered. */
  private quoteEnvelope(cart: Cart, state: JourneyState | null): OrderEnvelope {
    const buyer = BuyerDetails.fromStored(state?.buyer ?? {});
    const totals = Totals.of(cart.subtotalCents(), null);

    return new OrderEnvelope(
      this.orderLines(cart),
      buyer.toBuyer(),
      totals.subtotalCents,
      0,
      totals.totalCents,
      this.currency(),
      null,
      {},
      this.journeyStoreFactory.get().sessionUuid(),
      null,
      null,
      '',
      CheckoutService.anchorSlug(cart),
      // As envelopeFor() resolves it, so the page is set up for the settlement the submit will ask for.
      this.settlement.forLines(...cart.lines()),
      null,
      false,
      state?.opportunityId ?? null,
    );
  }

  /**
   * The order's anchor: the first prescription added if there is one (`[8.0f]` allows several),
   * otherwise the first thing the buyer chose for themselves.
   */
  private static anchorSlug(cart: Cart): string {
    const rx = cart.rxLines()[0] ?? null;
    if (rx !== null) return rx.slug;

    for (const line of cart.lines()) {
      if (!line.isChild()) return line.slug;
    }

    return '';
  }

  /** Every slug this order contained, which is what the upsell queue is built from (`[16.1]`). */
  private static purchasedSlugs(cart: Cart): string[] {
    return cart.lines().map((line) => line.slug);
  }

  /** The checkout fields this visitor should not have to type again (`[13.5b]`). */
  private async prefill(cart: Cart, state: JourneyState | null): Promise<Record<string, string>> {
    const working = state?.buyer ?? {};
    const teleformId = this.teleformIdFor(cart);

    if (teleformId === null || state === null) {
      return Prefill.from(null, null, null, working);
    }

    let metadata = null;
    let definition: Definition | null = null;
    try {
      metadata = await this.forms.metadataFor(teleformId);
      if (metadata !== null) {
        definition = Definition.fromArray(await this.forms.definitionFor(teleformId));
      }
    } catch (error) {
      this.log.warning('checkout.prefill_unavailable', { reason: error instanceof Error ? error.message : String(error) });
    }

    return Prefill.from(metadata, definition, metadata === null ? null : AnswerSet.fromArray(state.answersFor(teleformId)), working);
  }

  /**
   * `[8.3]`: the first line that declares a questionnaire — the form whose stored answers can
   * prefill checkout. A cart with two or more prescriptions collects none on the storefront
   * (`[8.0i]`), so this only finds answers given before the second one was added.
   */
  private teleformIdFor(cart: Cart): string | null {
    for (const line of cart.lines()) {
      const id = this.catalog.product(line.slug)?.teleform_id;
      if (typeof id === 'string' && id !== '') return id;
    }
    return null;
  }

  /**
   * The cart in presentation shape, free attachments included at zero (`[7.14a]`). Each line carries
   * its share of the applied discount; the order is still charged the promotion's total.
   */
  private lineViewModels(cart: Cart, promotion: Promotion | null = null): CheckoutLineViewModel[] {
    return cart.lines().map((line) => {
      const product = this.catalog.product(line.slug);
      const variant = this.variantFor(line.slug, line.variantId);
      const discount = Math.min(line.lineTotalCents(), promotion?.discountOn(line.slug) ?? 0);

      return {
        slug: line.slug,
        name: line.name,
        quantity: line.quantity,
        unit_price_cents: line.unitPriceCents,
        line_total_cents: line.lineTotalCents(),
        discount_cents: discount,
        total_cents: line.lineTotalCents() - discount,
        variant_name: variant === null ? null : (variant.name ?? ''),
        image: typeof product?.image === 'string' ? product.image : null,
        is_free: line.unitPriceCents === 0,
        is_child: line.isChild(),
      };
    });
  }

  /** The offers this cart earns, in position order (§27). */
  private bumpViewModels(cart: Cart, territory: string): CheckoutBumpViewModel[] {
    return this.bumps.offeredFor(cart, territory).map((bump) => {
      const product = this.catalog.product(bump.slug);
      return {
        key: bump.key,
        slug: bump.slug,
        headline: bump.headline,
        body: bump.body,
        name: bump.name,
        price_cents: bump.priceCents(),
        catalog_price_cents: bump.catalogPriceCents,
        discounted: bump.priceCentsOverride !== null && bump.priceCentsOverride < bump.catalogPriceCents,
        image: typeof product?.image === 'string' ? product.image : null,
      };
    });
  }

  /**
   * One plan selector per Rx line, in cart order (`[8.0f]`); a prescription with no variants has
   * nothing to choose and gets none.
   */
  private planViewModels(cart: Cart): CheckoutPlanViewModel[] {
    const selectors: CheckoutPlanViewModel[] = [];
    for (const line of cart.rxLines()) {
      const selector = this.planViewModel(line);
      if (selector !== null) {
        selectors.push(selector);
      }
    }

    return selectors;
  }

  private planViewModel(line: CartLine): CheckoutPlanViewModel | null {
    const product = this.catalog.product(line.slug);
    const variants = product?.variants ?? [];
    if (variants.length === 0) return null;

    return {
      slug: line.slug,
      name: line.name,
      chosen: line.variantId,
      // A variant sold on a plan renews, so it must not be labelled as billed once; which plan is chosen beneath.
      options: variants.map((variant) => ({ id: variant.id, name: variant.name, price_cents: variant.price_cents, subscription: VariantPlans.of(variant).length > 0 })),
    };
  }

  /**
   * One subscription selector per line sold on a plan, in cart order: the plans its variant is sold
   * on, the one it is on marked chosen.
   *
   * Beside the variant selector rather than instead of it, so the dose is still chosen first and the
   * plans offered are always the chosen dose's. A prescription with no variant chosen yet gets none
   * until it has one (`[12.9]`); a non-prescription line is on its first variant until told
   * otherwise, which is the variant it is priced on, so it gets that one's.
   */
  private subscriptionViewModels(cart: Cart): CheckoutSubscriptionViewModel[] {
    const selectors: CheckoutSubscriptionViewModel[] = [];
    for (const line of cart.lines()) {
      if (line.isChild() || (line.kind === 'rx' && line.variantId === null)) continue;

      const variant = this.variantFor(line.slug, line.variantId);
      const plans = VariantPlans.of(variant);
      if (plans.length === 0) continue;

      selectors.push({
        slug: line.slug,
        name: line.name,
        variant_name: variant?.name ?? '',
        chosen: VariantPlans.chosen(variant, line.planId)?.id ?? null,
        options: plans.map((plan) => ({
          id: plan.id,
          name: plan.name ?? '',
          description: plan.description ?? '',
          price_cents: plan.first_payment_cents ?? 0,
        })),
      });
    }

    return selectors;
  }

  /** The territory the geo gate has already been applied with, or the one the buyer last told us. */
  private territoryFor(cart: Cart, state: JourneyState | null): string {
    return cart.shippingTerritory ?? state?.buyer.territory ?? '';
  }

  /** The identity the flood guard counts against — the client address when there is one (`[13.8]`, `[29.23]`). */
  private rateLimitIdentity(context: RequestContext | null): string {
    return context?.clientIp ?? `session:${this.sessionKey()}`;
  }

  /** The browser-scoped half of the idempotency key's material — the HTTP session id, not the analytics uuid. */
  private sessionKey(): string {
    return this.request.sessionID ?? '';
  }

  private currency(): string {
    return String(this.config.get('payment.currency', 'USD'));
  }

  private staleAfterSeconds(): number {
    const configured = this.config.get('payment.attempt_stale_after_seconds', CheckoutService.DEFAULT_STALE_AFTER_SECONDS);
    return typeof configured === 'number' && configured > 0 ? configured : CheckoutService.DEFAULT_STALE_AFTER_SECONDS;
  }
}
