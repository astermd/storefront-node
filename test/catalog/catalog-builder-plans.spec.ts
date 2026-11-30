import { CatalogBuilder } from '../../src/catalog/catalog-builder';
import { PlanRow, SubscriptionPlans } from '../../src/catalog/subscription-plans';
import { ThemeSyncCommand } from '../../src/console/theme-sync.command';

const PRODUCT_ID = '6a1c28245f315cee0e41c346';
const VARIANT_ID = '6a1c28245f315cee0e41c344';
const PLAN_ID = '6adf4668a103373c607b85a1';

function channel(provider: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    _id: 'chan1',
    name: 'Channel',
    payment_processor: { provider_category: provider },
    products: [
      {
        product: { status: 1, visibility: 'Public', _id: PRODUCT_ID, name: 'Tadalafil', type: 'prescription', variants: [{ _id: VARIANT_ID, name: '20mg', default_price: 49 }, { _id: 'v2', name: '10mg', default_price: 30 }] },
        product_mappings: [],
        add_ons: [],
      },
    ],
    subscriptions: [
      {
        plan_id: PLAN_ID,
        plan: {
          _id: PLAN_ID,
          name: 'tadalafil-monthly',
          display_name: 'Tadalafil — monthly',
          product_id: PRODUCT_ID,
          steps: [
            {
              step_id: 's1',
              type: 'shipment',
              schedule: { start_day: 0, recurrence: 'ongoing', interval_days: 30, occurrence_count: 1 },
              items_by_cycle: [{ items: [{ product_id: PRODUCT_ID, variant_id: VARIANT_ID, price_cents: 9900, quantity: 1 }] }],
            },
            {
              step_id: 'c1',
              type: 'charge',
              schedule: { start_day: 0, recurrence: 'ongoing', interval_days: 30, occurrence_count: 1 },
              amount_source: 'from_products',
              pays_for_step_ids: ['s1'],
            },
          ],
        },
      },
    ],
    ...extra,
  };
}

function row(overrides: Partial<PlanRow> = {}): PlanRow {
  return { plan_id: PLAN_ID, name: 'n', display_name: 'Display', description: '', product_id: PRODUCT_ID, variant_id: VARIANT_ID, first_payment_cents: 9900, allow_coupons: true, settlement: 'capture', ...overrides };
}

function variants(data: Record<string, unknown>, plans: PlanRow[]) {
  return Object.values(CatalogBuilder.build(data, 'USD', plans).products)[0].variants!;
}

describe('CatalogBuilder plans', () => {
  it('sells a variant on its plan at the plan\'s first payment, keeping its own price as list price', () => {
    const [onPlan, oneOff] = variants(channel('stripe'), [row()]);
    expect(onPlan.plan).toEqual({ id: PLAN_ID, name: 'Display', description: '', first_payment_cents: 9900, allow_coupons: true, settlement: 'capture' });
    expect(onPlan.plans).toEqual([onPlan.plan]);
    expect(onPlan.price_cents).toBe(9900);
    expect(onPlan.list_price_cents).toBe(4900);
    expect(oneOff.plan).toBeUndefined();
    expect(oneOff.price_cents).toBe(3000);
  });

  it('mirrors the first variant\'s plan price onto the product', () => {
    const product = Object.values(CatalogBuilder.build(channel('stripe'), 'USD', [row()]).products)[0];
    expect(product.price_cents).toBe(9900);
  });

  it('keeps every plan that sells a variant, lowest id first and the default, priced on the default', () => {
    const [v] = variants(channel('stripe'), [
      row({ plan_id: 'b'.repeat(24), first_payment_cents: 1, description: 'Every 3 months', settlement: 'authorize' }),
      row({ plan_id: 'a'.repeat(24), first_payment_cents: 2 }),
    ]);
    expect(v.plan?.id).toBe('a'.repeat(24));
    expect(v.plans?.map((plan) => plan.id)).toEqual(['a'.repeat(24), 'b'.repeat(24)]);
    expect(v.plans?.[1]).toMatchObject({ description: 'Every 3 months', settlement: 'authorize', first_payment_cents: 1 });
    expect(v.price_cents).toBe(2);
  });

  it("reads a plan's settlement from its first charge step", () => {
    const plan = (mode?: string) => ({ steps: [{ step_id: 'c1', type: 'charge', schedule: { start_day: 0 }, ...(mode ? { payment_mode: mode } : {}) }] });
    expect(SubscriptionPlans.settlement(plan('pre_auth'))).toBe('authorize');
    expect(SubscriptionPlans.settlement(plan('charge_now'))).toBe('capture');
    expect(SubscriptionPlans.settlement(plan())).toBe('capture');
    expect(SubscriptionPlans.settlement({ steps: [] })).toBe('capture');
  });

  it('skips a plan it cannot price', () => {
    const [v] = variants(channel('stripe'), [row({ first_payment_cents: -1 }), row({ first_payment_cents: 9.5 })]);
    expect(v.plan).toBeUndefined();
    expect(v.price_cents).toBe(4900);
  });

  it('is unchanged with no plans', () => {
    const [v] = variants(channel('stripe'), []);
    expect(v.plan).toBeUndefined();
    expect(v.price_cents).toBe(4900);
  });
});

describe('CatalogBuilder plan-only products', () => {
  const SUB_ID = 'sub01xxxxxxxxxxxxxxxxxxxxx';

  /** A `subscriptions[]` row as Channel Details returns it: the plan's product embedded beside the plan. */
  function subscriptionRow(product: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      plan_id: 'plan-a',
      type: 'subscription',
      product: {
        status: 1,
        visibility: 'Public',
        _id: SUB_ID,
        name: 'Subscription Product',
        type: 'subscription',
        variants: [
          { _id: 'variantA', name: '1mg', default_price: 100 },
          { _id: 'variantB', name: '2mg', default_price: 120 },
        ],
        ...product,
      },
      product_mappings: [],
    };
  }

  function subRow(planId: string, variantId: string, cents: number): PlanRow {
    return row({ plan_id: planId, product_id: SUB_ID, variant_id: variantId, first_payment_cents: cents });
  }

  function build(products: unknown[], subscriptions: unknown[], plans: PlanRow[] = []) {
    return CatalogBuilder.build({ _id: 'chan01', name: 'Channel', products, subscriptions }, 'USD', plans).products;
  }

  it('builds a product sold only through a plan with only its planned variants', () => {
    const products = build([], [subscriptionRow()], [subRow('plan-a', 'variantA', 10000)]);

    expect(Object.keys(products)).toEqual(['sub01x-subscription-product']);
    const product = products['sub01x-subscription-product'];
    expect(product.emr_product_id).toBe(SUB_ID);
    // The channel never offered 2mg one-off.
    expect(product.variants!.map((v) => v.id)).toEqual(['variantA']);
    expect(product.variants![0].plan?.id).toBe('plan-a');
    expect(product.price_cents).toBe(10000);
  });

  it('builds a product the channel also lists once, from its listing', () => {
    const listed = { product: (subscriptionRow().product as Record<string, unknown>), product_mappings: [], add_ons: [] };

    const products = build([listed], [subscriptionRow()], [subRow('plan-a', 'variantA', 10000)]);

    expect(Object.keys(products)).toHaveLength(1);
    expect(products['sub01x-subscription-product'].variants!.map((v) => v.id)).toEqual(['variantA', 'variantB']);
  });

  it('builds an unlisted product several plans sell once', () => {
    const products = build([], [subscriptionRow(), subscriptionRow()], [subRow('plan-a', 'variantA', 10000), subRow('plan-b', 'variantB', 12000)]);

    expect(Object.keys(products)).toHaveLength(1);
    expect(products['sub01x-subscription-product'].variants!.map((v) => v.id)).toEqual(['variantA', 'variantB']);
  });

  it('does not build an unlisted product with no usable plan', () => {
    // No plans is what the sync passes for a provider that takes none.
    expect(build([], [subscriptionRow()])).toEqual({});
  });

  it('does not build an unlisted product that is inactive or not public', () => {
    for (const product of [{ status: 0 }, { visibility: 'Private' }]) {
      expect(build([], [subscriptionRow(product)], [subRow('plan-a', 'variantA', 10000)])).toEqual({});
    }
  });
});

describe('ThemeSyncCommand.sellablePlans', () => {
  it('sells plans on a Stripe channel', () => {
    expect(ThemeSyncCommand.PLAN_PROVIDERS).toEqual(['stripe']);
    const plans = ThemeSyncCommand.sellablePlans(channel('stripe'));
    expect(plans).toEqual(SubscriptionPlans.fromChannelDetails(channel('stripe')));
    const [v] = variants(channel('stripe'), plans);
    expect([v.plan?.id, v.price_cents, v.list_price_cents]).toEqual([PLAN_ID, 9900, 4900]);
  });

  it('sells everything one-off on a CRM channel, with the same data', () => {
    expect(ThemeSyncCommand.sellablePlans(channel('vrio'))).toEqual([]);
    expect(ThemeSyncCommand.sellablePlans(channel('checkout_champ'))).toEqual([]);
    expect(ThemeSyncCommand.sellablePlans({ subscriptions: channel('stripe').subscriptions })).toEqual([]);
    expect(variants(channel('vrio'), ThemeSyncCommand.sellablePlans(channel('vrio')))[0].plan).toBeUndefined();
  });
});
