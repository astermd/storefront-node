import { Body, Controller, Get, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { BuyerDetails } from '../../checkout/buyer-details';
import { CheckoutResult } from '../../checkout/checkout-result';
import { CheckoutService } from '../../checkout/checkout.service';
import { CheckoutViewModel } from '../../checkout/checkout-view-model';
import { CartMirror } from '../../emr/cart-mirror';
import { CartStoreFactory } from '../../journey/cart-store-factory';
import { JourneyStoreFactory } from '../../journey/journey-store-factory';
import { PaymentCredential } from '../../payment/payment-credential';
import { formatMoney } from '../../support/format-money';
import { RequestContext } from '../../support/request-context';
import { ApplyPromoDto } from './dto/apply-promo.dto';
import { BuyerContactFieldsDto } from './dto/buyer-contact-fields.dto';
import { ChoosePlanDto } from './dto/choose-plan.dto';
import { ChooseSubscriptionDto } from './dto/choose-subscription.dto';
import { RemoveLineDto } from './dto/remove-line.dto';
import { SubmitCheckoutDto } from './dto/submit-checkout.dto';
import { ToggleBumpDto } from './dto/toggle-bump.dto';

const TOO_MANY_REQUESTS = 429;
const NO_CONTENT = 204;
const CHECKOUT_PATH = '/checkout/';

/**
 * Thin by construction:
 * every method reads the posted body, hands the decision to `CheckoutService`, and either renders
 * the view model or redirects. No rule is evaluated here.
 *
 * **Every sub-action is a native form post that carries the whole form** (`[27.10]`): a bump toggle,
 * a promo apply, a promo remove and a plan switch each repost the buyer's typed contact details,
 * store them in journey state on the way through, and answer with a **303 See Other** back to
 * `/checkout/`.
 *
 * The two promo actions also answer a script: a request that accepts `application/json` gets the
 * re-priced summary as JSON instead of the 303 (`pricing()`), so a code applies without a reload.
 *
 * `submit()` is the one method that does not always redirect. A decline, a geo block and a failed
 * validation all re-render the page at 200 with the cart intact and the form re-filled (`[13.30]`,
 * `[13.7]`) — **never the card**.
 */
@Controller('checkout')
export class CheckoutController {
  constructor(
    private readonly checkout: CheckoutService,
    private readonly cartStoreFactory: CartStoreFactory,
    private readonly mirror: CartMirror,
    private readonly journeyStoreFactory: JourneyStoreFactory,
  ) {}

  @Get()
  async show(@Req() req: Request, @Res() res: Response): Promise<void> {
    // A payment waiting on the buyer's bank is finished on the confirm step, so a reload or a back
    // button lands there rather than on a form that would only be refused (`[14.22]`).
    if (this.checkout.hasPendingPayment()) {
      res.redirect(303, CheckoutService.CONFIRM_PATH);
      return;
    }

    await this.render(res, await this.checkout.view());
  }

  /**
   * `[14.22]`: finishes a payment a verification step left pending.
   *
   * A GET because the provider's redirect back from the bank is a browser navigation, and the page's
   * own script arrives the same way once the in-page step closes. Nothing it carries is read — the
   * service decides from journey state alone — so a forged visit can at most finish the visitor's own
   * payment, which the bank has already ruled on. Only reached by an adapter that declares
   * `supportsClientAction`; for any other there is never a pending payment, so it redirects away.
   */
  @Get('confirm')
  async confirm(@Req() req: Request, @Res() res: Response): Promise<void> {
    const result = await this.checkout.resume(RequestContext.fromRequest(req));

    if (result.redirectTo !== null) {
      res.redirect(303, result.redirectTo);
      return;
    }

    await this.render(res, await this.checkout.view(null, result.errors, result.notice, result.paymentChallenge));
  }

  /** `[13.5]`, `[13.30]`, `[13.32]`, `[13.37]`. */
  @Post()
  async submit(@Body() body: SubmitCheckoutDto, @Req() req: Request, @Res() res: Response): Promise<void> {
    const buyer = BuyerDetails.fromSubmitted(body as unknown as Record<string, unknown>);

    const result = await this.checkout.submit(buyer, CheckoutController.credentialFrom(body), body.consents ?? {}, RequestContext.fromRequest(req));

    if (result.redirectTo !== null) {
      res.redirect(303, result.redirectTo);
      return;
    }

    // Nest defaults every @Post() handler's status to 201, even with a raw @Res() — and
    // `res.render()` never overrides whatever status is already set. Every non-redirect outcome
    // here is a page render, not a resource creation, so it must say so explicitly.
    res.status(result.refusedBecause === CheckoutResult.REFUSED_RATE_LIMITED ? TOO_MANY_REQUESTS : 200);

    await this.render(res, await this.checkout.view(buyer, result.errors, result.notice));
  }

  /**
   * The page's signal that the shipping half of the form is complete, so the EMR hears
   * `added_shipping_info` while the buyer is still on the page. Without JavaScript the submit
   * reports it instead.
   *
   * A beacon, so it answers `204` whatever happened: the buyer is mid-form and nothing here is
   * theirs to act on. The body is the shipping fields alone and is never remembered as the buyer —
   * it carries no contact details, and storing it would blank the ones already typed.
   */
  @Post('shipping')
  async shippingInfo(@Body() body: BuyerContactFieldsDto, @Res() res: Response): Promise<void> {
    await this.checkout.shippingInfoCompleted(BuyerDetails.fromSubmitted(body as unknown as Record<string, unknown>));
    res.status(NO_CONTENT).end();
  }

  /** `[27.10]`, `[27.11]`: the summary changes, the typed form does not. */
  @Post('bump')
  async bump(@Body() body: ToggleBumpDto, @Res() res: Response): Promise<void> {
    this.checkout.rememberBuyer(BuyerDetails.fromSubmitted(body as unknown as Record<string, unknown>));

    const outcome = await this.checkout.toggleBump(body.bump_slug ?? '');
    if (outcome.notice !== null) {
      this.cartStoreFactory.get().flash(outcome.notice);
    }

    res.redirect(303, CHECKOUT_PATH);
  }

  /** `[13.11]`: the provider prices the code; this only records the answer. */
  @Post('promo')
  async promoApply(@Body() body: ApplyPromoDto, @Req() req: Request, @Res() res: Response): Promise<void> {
    this.checkout.rememberBuyer(BuyerDetails.fromSubmitted(body as unknown as Record<string, unknown>));

    const outcome = await this.checkout.applyPromotion(body.discount_code ?? '', RequestContext.fromRequest(req));

    if (CheckoutController.wantsJson(req)) {
      CheckoutController.pricing(res, await this.checkout.view(), outcome.accepted, outcome.notice);
      return;
    }

    if (outcome.notice !== null) {
      this.cartStoreFactory.get().flash(outcome.notice);
    }

    res.redirect(303, CHECKOUT_PATH);
  }

  /** `[13.13]`: removing the code removes the discount, and nothing else. */
  @Post('promo/remove')
  async removePromo(@Body() body: ApplyPromoDto, @Req() req: Request, @Res() res: Response): Promise<void> {
    this.checkout.rememberBuyer(BuyerDetails.fromSubmitted(body as unknown as Record<string, unknown>));
    this.checkout.removePromotion();

    if (CheckoutController.wantsJson(req)) {
      CheckoutController.pricing(res, await this.checkout.view(), true, null);
      return;
    }

    res.redirect(303, CHECKOUT_PATH);
  }

  /**
   * `[12.4]`, `[12.7]`: switching the plan re-prices the Rx line it names.
   *
   * An order may carry several prescriptions (`[8.0f]`), so each picker's radio posts
   * `plan[<slug>]=<variant>` and names its own line. The older `slug` + `variant_id` pair is still
   * read when `plan` is absent, so a submission from before that keeps working.
   */
  @Post('plan')
  plan(@Body() body: ChoosePlanDto, @Res() res: Response): void {
    this.checkout.rememberBuyer(BuyerDetails.fromSubmitted(body as unknown as Record<string, unknown>));

    let slug = body.slug ?? '';
    let variantId = body.variant_id ?? '';
    const planEntries = body.plan && typeof body.plan === 'object' ? Object.entries(body.plan) : [];
    if (planEntries.length === 1) {
      [slug, variantId] = planEntries[0];
    }

    const outcome = this.checkout.choosePlan(slug, variantId);
    if (outcome.notice !== null) {
      this.cartStoreFactory.get().flash(outcome.notice);
    }

    res.redirect(303, CHECKOUT_PATH);
  }

  /**
   * `[12.4]`: switching the subscription plan re-prices the line it names. Each button posts
   * `subscription[<slug>]=<plan>` for the same reason the variant picker posts `plan[<slug>]`: with
   * several lines on plans, only the button clicked is submitted, and it says which line it is for.
   */
  /**
   * Removes a line from the order summary. The button belongs to the checkout form, so what the
   * buyer typed is posted with it and kept, as for every other sub-action (`[27.10]`). The EMR's
   * copy of the cart is updated as `/cart/remove` updates it; an emptied cart is sent on by the
   * checkout step's own guard.
   */
  @Post('remove')
  async removeLine(@Body() body: RemoveLineDto, @Req() req: Request, @Res() res: Response): Promise<void> {
    this.checkout.rememberBuyer(BuyerDetails.fromSubmitted(body as unknown as Record<string, unknown>));

    const outcome = this.checkout.removeLine(body.remove_slug ?? '');
    const store = this.cartStoreFactory.get();
    if (outcome.notice !== null) {
      store.flash(outcome.notice);
    }

    if (outcome.accepted) {
      const sessionUuid = (req as { sessionUuid?: string | null }).sessionUuid ?? null;
      await this.mirror.mirror(sessionUuid, store.currentCart(), this.journeyStoreFactory.get().currentState());
    }

    res.redirect(303, CHECKOUT_PATH);
  }

  @Post('subscription')
  subscription(@Body() body: ChooseSubscriptionDto, @Res() res: Response): void {
    this.checkout.rememberBuyer(BuyerDetails.fromSubmitted(body as unknown as Record<string, unknown>));

    const entries = body.subscription && typeof body.subscription === 'object' ? Object.entries(body.subscription) : [];
    const [slug, planId] = entries.length === 1 ? [String(entries[0][0]), String(entries[0][1])] : ['', ''];

    const outcome = this.checkout.chooseSubscription(slug, planId);
    if (outcome.notice !== null) {
      this.cartStoreFactory.get().flash(outcome.notice);
    }

    res.redirect(303, CHECKOUT_PATH);
  }

  /** A script asking for the answer as data rather than a page to go to. */
  private static wantsJson(req: Request): boolean {
    return (req.get('accept') ?? '').includes('application/json');
  }

  /**
   * The summary a discount code changes, as JSON. Every figure is formatted as the page renders it,
   * so the script only puts text in place. `accepted` says whether `notice` is good news; `applied`
   * says whether a code is on the order now (a refused second code can leave the first applied).
   */
  private static pricing(res: Response, view: CheckoutViewModel, accepted: boolean, notice: string | null): void {
    const totals = view.totals;

    res
      .status(200)
      .set('Cache-Control', 'no-store')
      .json({
        accepted,
        applied: view.promotion !== null,
        notice: notice ?? view.notice,
        promotion: view.promotion === null ? null : { code: view.promotion.code },
        lines: view.lines.map((line) => ({
          slug: line.slug,
          name: line.name,
          quantity: line.quantity,
          line_total_cents: line.line_total_cents,
          line_total: formatMoney(line.line_total_cents),
          discount_cents: line.discount_cents,
          discount: formatMoney(line.discount_cents),
          total_cents: line.total_cents,
          total: line.is_free ? 'Free' : formatMoney(line.total_cents),
        })),
        totals: {
          currency: view.currency,
          subtotal_cents: totals.subtotalCents,
          subtotal: formatMoney(totals.subtotalCents),
          discount_cents: totals.discountCents,
          discount: formatMoney(totals.discountCents),
          total_cents: totals.totalCents,
          total: formatMoney(totals.totalCents),
        },
      });
  }

  private async render(res: Response, view: CheckoutViewModel): Promise<void> {
    res.render('pages/checkout', { noindex: true, checkout: view });
  }

  /**
   * The card, straight from the body and nowhere else. The expiry arrives as one `MM / YY` box; a
   * two-digit year is expanded to four in this century. Nothing here validates the number — that
   * stays entirely the provider's to answer (`[13.28]`); `CardNumber.problem()` (called inside
   * `CheckoutService.submit()`, alongside the other corrections) refuses only a number of no issued
   * length.
   */
  private static credentialFrom(body: SubmitCheckoutDto): PaymentCredential {
    // `[15.1]`: a deployment whose provider hosts the card fields posts a token the provider's own
    // script minted, and no card at all. The field name is the storefront's, not the provider's, so
    // the template and this method stay provider-neutral.
    const token = (body.payment_token ?? '').toString().trim();
    if (token !== '') {
      return PaymentCredential.token(token);
    }

    const [month, year] = CheckoutController.expiry((body.card_expiry ?? '').toString());
    return PaymentCredential.card((body.card_number ?? '').toString(), month, year, (body.card_cvc ?? '').toString());
  }

  private static expiry(raw: string): [string, string] {
    const match = /^\s*(\d{1,2})\s*[/\-\s]\s*(\d{2}|\d{4})\s*$/.exec(raw);
    if (match === null) return ['', ''];

    const [, monthPart, yearPart] = match;
    const year = yearPart.length === 2 ? `${new Date().getFullYear().toString().slice(0, 2)}${yearPart}` : yearPart;

    return [monthPart.padStart(2, '0'), year];
  }
}
