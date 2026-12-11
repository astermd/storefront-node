import { ApiError, NotFoundError } from '@astermd-hq/sdk';
import { EmrClientFactory } from '../../src/emr/client-factory';
import { EmrCouponGateway } from '../../src/emr/emr-coupon-gateway';
import { NullCouponGateway } from '../../src/emr/null-coupon-gateway';
import { OrderLine } from '../../src/payment/order-line';
import { capturedLog, response } from '../support/fake-emr-client';

/**
 * Coupon gateway coverage: the EMR's `POST /coupons/validate` answers {discount_cents, coupon_id}, 404 for an unknown
 * code and 422 with a buyer-facing message for every other refusal. The client here is a stand-in
 * exposing the SDK 0.0.4 coupons resource (`validate({ code, items, email? })`).
 */
const line = () => new OrderLine('slug', 'Name', 'o', 'i', 1000, 2, 'otc', 'p1', 'v1', null);

function gateway(coupons: Record<string, jest.Mock> | null) {
  const captured = capturedLog();
  const client = coupons === null ? {} : { coupons: () => coupons };
  const clients = { create: () => client } as unknown as EmrClientFactory;

  return { gateway: new EmrCouponGateway(clients, captured.log), captured };
}

describe('EmrCouponGateway', () => {
  it('is unavailable when the installed SDK has no coupons resource, and refuses quietly', async () => {
    const { gateway: g } = gateway(null);

    expect(g.available()).toBe(false);
    const quote = await g.quote('SAVE10', [line()]);
    expect(quote.accepted).toBe(false);
    expect(quote.reason).toBe('unsupported');
  });

  it('prices a code, naming lines by EMR product and variant, and carries the coupon id as reference', async () => {
    const validate = jest.fn().mockResolvedValue(response({ discount_cents: 250, coupon_id: 'c_1' }));
    const { gateway: g } = gateway({ validate });

    expect(g.available()).toBe(true);
    const quote = await g.quote(' SAVE10 ', [line()]);

    expect(validate).toHaveBeenCalledWith({ code: 'SAVE10', items: [{ product_id: 'p1', variant_id: 'v1', quantity: 2 }] });
    expect(quote.accepted).toBe(true);
    expect(quote.discountCents).toBe(250);
    expect(quote.reference).toBe('c_1');
  });

  it('names a line sold on a plan by the plan alone', async () => {
    const validate = jest.fn().mockResolvedValue(response({ discount_cents: 100, coupon_id: 'c_1' }));
    const { gateway: g } = gateway({ validate });

    await g.quote('X', [new OrderLine('s', 'n', 'o', 'i', 1000, 1, 'otc', 'p1', 'v1', 'plan_9')]);

    expect(validate).toHaveBeenCalledWith({ code: 'X', items: [{ plan_id: 'plan_9', quantity: 1 }] });
  });

  it('names the buyer by a trimmed email, so a patient-only coupon can match', async () => {
    const validate = jest.fn().mockResolvedValue(response({ discount_cents: 100, coupon_id: 'c_1' }));
    const { gateway: g } = gateway({ validate });

    await g.quote('X', [line()], '  ada@example.com ');

    expect(validate).toHaveBeenCalledWith({ code: 'X', items: [{ product_id: 'p1', variant_id: 'v1', quantity: 2 }], email: 'ada@example.com' });
  });

  it.each([[null], [''], ['   '], ['ada@'], ['not an email']])('leaves the email out when it is %p', async (email) => {
    const validate = jest.fn().mockResolvedValue(response({ discount_cents: 100, coupon_id: 'c_1' }));
    const { gateway: g } = gateway({ validate });

    await g.quote('X', [line()], email);

    expect(validate.mock.calls[0][0]).not.toHaveProperty('email');
  });

  it('names the buyer by the journey opportunity as well, so a coupon limited to one patient is checked against them', async () => {
    const validate = jest.fn().mockResolvedValue(response({ discount_cents: 100, coupon_id: 'c_1' }));
    const { gateway: g } = gateway({ validate });

    await g.quote('X', [line()], null, '6a6c202cadc82ad3598f48af');

    expect(validate).toHaveBeenCalledWith({ code: 'X', items: [{ product_id: 'p1', variant_id: 'v1', quantity: 2 }], opportunityId: '6a6c202cadc82ad3598f48af' });
  });

  it.each([[null], [''], ['opp-123']])('leaves the opportunity out when it is %p', async (opportunityId) => {
    const validate = jest.fn().mockResolvedValue(response({ discount_cents: 100, coupon_id: 'c_1' }));
    const { gateway: g } = gateway({ validate });

    await g.quote('X', [line()], 'ada@example.com', opportunityId);

    expect(validate.mock.calls[0][0]).not.toHaveProperty('opportunityId');
  });

  it('splits the discount across the lines the EMR named, by line slug', async () => {
    const plan = new OrderLine('sema', 'Sema', 'o', 'i', 5000, 1, 'rx', null, null, 'plan_9');
    const validate = jest.fn().mockResolvedValue(
      response({
        discount_cents: 400,
        coupon_id: 'c_1',
        items: [
          { product_id: 'p1', variant_id: 'v1', discount_cents: 150 },
          { plan_id: 'plan_9', discount_cents: 250 },
        ],
      }),
    );
    const { gateway: g } = gateway({ validate });

    const quote = await g.quote('X', [line(), plan]);

    expect(quote.lineDiscounts).toEqual({ slug: 150, sema: 250 });
  });

  it.each([
    ['parts that do not add up', [{ product_id: 'p1', variant_id: 'v1', discount_cents: 90 }]],
    ['a line the cart does not have', [{ product_id: 'other', variant_id: 'v1', discount_cents: 100 }]],
    ['no breakdown', undefined],
  ])('keeps the total alone for %s', async (_label, items) => {
    const validate = jest.fn().mockResolvedValue(response({ discount_cents: 100, coupon_id: 'c_1', items }));
    const { gateway: g } = gateway({ validate });

    const quote = await g.quote('X', [line()]);

    expect(quote.accepted).toBe(true);
    expect(quote.discountCents).toBe(100);
    expect(quote.lineDiscounts).toEqual({});
  });

  it('refuses without calling the EMR when a line has no EMR ids, or the code or cart is empty', async () => {
    const validate = jest.fn();
    const { gateway: g } = gateway({ validate });

    expect((await g.quote('X', [new OrderLine('s', 'n', 'o', 'i', 1000, 1)])).reason).toBe('unsupported');
    expect((await g.quote('  ', [line()])).reason).toBe('unsupported');
    expect((await g.quote('X', [])).reason).toBe('unsupported');
    expect(validate).not.toHaveBeenCalled();
  });

  it('a 404 is an unknown code with a fixed notice', async () => {
    const { gateway: g } = gateway({ validate: jest.fn().mockRejectedValue(new NotFoundError('nope', 404, {})) });

    const quote = await g.quote('NOPE', [line()]);
    expect(quote.reason).toBe('unknown_code');
    expect(quote.notice).toBe("That discount code isn't valid.");
  });

  it('a 422 is shown with the EMR\'s own buyer-facing message', async () => {
    const { gateway: g } = gateway({ validate: jest.fn().mockRejectedValue(new ApiError('x', 422, { message: 'This code has expired.' })) });

    const quote = await g.quote('OLD', [line()]);
    expect(quote.reason).toBe('denied');
    expect(quote.notice).toBe('This code has expired.');
  });

  it('any other failure is unavailable, with no notice and no message in the log', async () => {
    const { gateway: g, captured } = gateway({ validate: jest.fn().mockRejectedValue(new ApiError('free text 4111', 500, {})) });

    const quote = await g.quote('X', [line()]);
    expect(quote.reason).toBe('unavailable');
    expect(quote.notice).toBeNull();
    expect(JSON.stringify(captured.lines)).not.toContain('free text');
    expect(captured.lines[0]).toMatchObject({ event: 'coupon.unavailable', context: { status: 500 } });
  });

  it('an unreadable answer is rejected and logged', async () => {
    const { gateway: g, captured } = gateway({ validate: jest.fn().mockResolvedValue(response({ discount_cents: '5' })) });

    expect((await g.quote('X', [line()])).reason).toBe('unreadable');
    expect(captured.lines[0].event).toBe('coupon.unreadable_quote');
  });
});

describe('NullCouponGateway', () => {
  it('is unavailable and rejects every code as unsupported', async () => {
    const g = new NullCouponGateway();

    expect(g.available()).toBe(false);
    expect((await g.quote('X', [line()])).reason).toBe('unsupported');
  });
});
