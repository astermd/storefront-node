import { CheckoutViewModel } from '../../src/checkout/checkout-view-model';
import { Promotion } from '../../src/checkout/promotion';
import { Totals } from '../../src/checkout/totals';
import { CartOutcome } from '../../src/domain/cart-outcome';
import { AdapterCapabilities, SCOPE_ORDER_LEVEL, STRATEGY_TOKENIZATION, SURFACE_PROVIDER_HOSTED } from '../../src/payment/adapter-capabilities';
import { CheckoutController } from '../../src/routes/checkout/checkout.controller';

/** The promo actions answer a script with the re-priced summary, and a plain post with the 303 it always gave. */
describe('checkout promo actions', () => {
  const capabilities = new AdapterCapabilities('stripe', true, SCOPE_ORDER_LEVEL, STRATEGY_TOKENIZATION, SURFACE_PROVIDER_HOSTED, [], [], 'Tokenized.');

  function view(promotion: Promotion | null): CheckoutViewModel {
    const discount = promotion?.discountCents ?? 0;
    return new CheckoutViewModel(
      {},
      {},
      null,
      Totals.of(15000, promotion),
      [{ slug: 'sema', name: 'Sema', quantity: 1, unit_price_cents: 15000, line_total_cents: 15000, discount_cents: discount, total_cents: 15000 - discount, variant_name: null, image: null, is_free: false, is_child: false }],
      [],
      null,
      [],
      capabilities,
      promotion,
      'USD',
      1,
    );
  }

  function harness(outcome: CartOutcome, promotion: Promotion | null) {
    const flashes: string[] = [];
    const checkout = {
      rememberBuyer: jest.fn(),
      applyPromotion: jest.fn().mockResolvedValue(outcome),
      removePromotion: jest.fn(),
      view: jest.fn().mockResolvedValue(view(promotion)),
    };
    const carts = { get: () => ({ flash: (notice: string) => flashes.push(notice) }) };
    const controller = new CheckoutController(checkout as never, carts as never, {} as never, {} as never);

    const res = {
      statusCode: 0,
      body: undefined as unknown,
      headers: {} as Record<string, string>,
      location: '',
      status(code: number) { this.statusCode = code; return this; },
      set(name: string, value: string) { this.headers[name] = value; return this; },
      json(body: unknown) { this.body = body; return this; },
      redirect(code: number, location: string) { this.statusCode = code; this.location = location; },
    };

    return { controller, checkout, res, flashes };
  }

  const request = (accept: string) => ({ get: (name: string) => (name.toLowerCase() === 'accept' ? accept : undefined), headers: {}, ip: '203.0.113.7' });

  it('answers a script with the re-priced lines and totals, formatted, and flashes nothing', async () => {
    const { controller, res, flashes } = harness(CartOutcome.accepted('Discount code SAVE10 applied.'), new Promotion('SAVE10', 1000, 'c_1', { sema: 1000 }));

    await controller.promoApply({ discount_code: 'SAVE10' } as never, request('application/json') as never, res as never);

    expect(res.statusCode).toBe(200);
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(flashes).toEqual([]);
    expect(res.body).toMatchObject({
      accepted: true,
      applied: true,
      notice: 'Discount code SAVE10 applied.',
      promotion: { code: 'SAVE10' },
      lines: [{ slug: 'sema', line_total: '$150.00', discount_cents: 1000, total: '$140.00' }],
      totals: { subtotal: '$150.00', discount_cents: 1000, discount: '$10.00', total_cents: 14000, total: '$140.00' },
    });
  });

  it('says a refused code is not good news, while the summary still shows what is applied', async () => {
    const { controller, res } = harness(CartOutcome.rejected("That discount code isn't valid."), null);

    await controller.promoApply({ discount_code: 'NOPE' } as never, request('application/json') as never, res as never);

    expect(res.body).toMatchObject({ accepted: false, applied: false, notice: "That discount code isn't valid.", promotion: null });
  });

  it('answers a remove by script with the summary, and a plain post with a 303 and a flash', async () => {
    const removed = harness(CartOutcome.accepted(), null);
    await removed.controller.removePromo({} as never, request('application/json') as never, removed.res as never);
    expect(removed.checkout.removePromotion).toHaveBeenCalled();
    expect(removed.res.body).toMatchObject({ accepted: true, applied: false, totals: { total_cents: 15000 } });

    const plain = harness(CartOutcome.rejected('No.'), null);
    await plain.controller.promoApply({ discount_code: 'X' } as never, request('text/html') as never, plain.res as never);
    expect(plain.res.statusCode).toBe(303);
    expect(plain.res.location).toBe('/checkout/');
    expect(plain.flashes).toEqual(['No.']);
  });
});
