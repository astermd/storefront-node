import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient } from '@prisma/client';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { CatalogProvider } from '../../src/catalog/catalog-provider';
import { NullCheckoutEventReporter } from '../../src/checkout/null-checkout-event-reporter';
import { Totals } from '../../src/checkout/totals';
import { CHECKOUT_EVENT_REPORTER, DATABASE_CONNECTION, PAYMENT_ADAPTER, SESSION_GATEWAY } from '../../src/core/tokens';
import { AdapterCapabilities, SCOPE_LINE_ITEM, STRATEGY_TOKENIZATION, SURFACE_THEME_FIELDS } from '../../src/payment/adapter-capabilities';
import { CaptureOutcome } from '../../src/payment/capture-outcome';
import { OrderSearchResult } from '../../src/payment/order-search-result';
import { PaymentAdapter } from '../../src/payment/payment-adapter';
import { PlacementOutcome } from '../../src/payment/placement-outcome';
import { PromotionQuote } from '../../src/payment/promotion-quote';
import { FakeCatalogProvider } from '../support/fake-catalog-provider';
import { FakeSessionGateway } from '../support/fake-session-gateway';
import { createTestApp } from '../support/test-app';

const PRODUCT_SLUG = 'test-rx-item';
const EMR_PRODUCT_ID = '6a1c28245f315cee0e41c346';

/** Declines every order: the detail events are what is under test, and they fire before the charge. */
class DecliningAdapter implements PaymentAdapter {
  capabilities(): AdapterCapabilities {
    return new AdapterCapabilities('test-stub', false, SCOPE_LINE_ITEM, STRATEGY_TOKENIZATION, SURFACE_THEME_FIELDS, [], [], 'Test stub adapter.', false, false, false, false, []);
  }

  async place(): Promise<PlacementOutcome> {
    return PlacementOutcome.declined(null, 'Your card was declined by your bank.', 'card_declined');
  }

  async resume(reference: string): Promise<PlacementOutcome> {
    return PlacementOutcome.declined(reference, 'Not exercised here.', 'unsupported');
  }

  async quotePromotion(_order: unknown, code: string): Promise<PromotionQuote> {
    return PromotionQuote.rejected(code, 'unsupported');
  }

  async searchOrders(): Promise<OrderSearchResult> {
    return OrderSearchResult.unsupported();
  }

  async capture(): Promise<CaptureOutcome> {
    return CaptureOutcome.unsupported();
  }

  async ping(): Promise<{ ok: boolean; detail: string }> {
    return { ok: true, detail: 'stub' };
  }
}

class RecordingReporter extends NullCheckoutEventReporter {
  calls: Array<{ event: string; session: string | null; totalCents: number; productId: string | null; paymentMethod?: string }> = [];

  override async addedShippingInfo(session: string | null, totals: Totals, productId: string | null): Promise<void> {
    this.calls.push({ event: 'added_shipping_info', session, totalCents: totals.totalCents, productId });
  }

  override async addedPaymentInfo(session: string | null, totals: Totals, productId: string | null, paymentMethod: string): Promise<void> {
    this.calls.push({ event: 'added_payment_info', session, totalCents: totals.totalCents, productId, paymentMethod });
  }

  named(event: string) {
    return this.calls.filter((call) => call.event === event);
  }
}

/** `added_shipping_info` and `added_payment_info`: once per journey, from the page's beacon or from the submit. */
describe('Checkout funnel detail events', () => {
  let app: NestExpressApplication;
  let prisma: PrismaClient;
  let dbDir: string;
  let reporter: RecordingReporter;

  beforeAll(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'storefront-test-funnel-events-db-'));
    const url = `file:${join(dbDir, 'test.sqlite3')}`;

    execFileSync('npx', ['prisma', 'db', 'push', '--url', url, '--accept-data-loss'], { cwd: process.cwd(), stdio: 'ignore' });
    prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url }) });

    const catalog = new FakeCatalogProvider([
      {
        slug: PRODUCT_SLUG,
        name: 'Test Item',
        kind: 'otc',
        price_cents: 2500,
        emr_product_id: EMR_PRODUCT_ID,
        variants: [{ id: 'default', name: 'Standard', price_cents: 2500, provider: { offer_id: 'offer-1', product_id: 'product-1' } }],
      },
    ]);

    reporter = new RecordingReporter();

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(DATABASE_CONNECTION)
      .useValue(prisma)
      .overrideProvider(CatalogProvider)
      .useValue(catalog)
      .overrideProvider(PAYMENT_ADAPTER)
      .useValue(new DecliningAdapter())
      .overrideProvider(SESSION_GATEWAY)
      .useValue(new FakeSessionGateway())
      .overrideProvider(CHECKOUT_EVENT_REPORTER)
      .useValue(reporter)
      .compile();

    app = await createTestApp(moduleRef);
  });

  beforeEach(() => {
    reporter.calls = [];
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
    rmSync(dbDir, { recursive: true, force: true });
  });

  const SHIPPING = { first_name: 'Test', last_name: 'Test', address_line: '123 Main St', city: 'Springfield', territory: 'CA', postal_code: '90001' };
  const BUYER = { ...SHIPPING, email: 'test@example.com', phone: '5551234567', card_number: '4111111111111111', card_expiry: '12/30', card_cvc: '123', consents: { terms: '1' } };

  function csrfIn(html: string): string {
    const match = html.match(/name="_csrf" value="([^"]+)"/);
    if (!match) throw new Error('No CSRF token found in response body');
    return match[1];
  }

  async function checkoutWithCart(): Promise<{ agent: ReturnType<typeof request.agent>; csrf: string; html: string }> {
    const agent = request.agent(app.getHttpServer());
    const productPage = await agent.get(`/products/${PRODUCT_SLUG}/`);
    await agent.post('/cart/add').type('form').redirects(0).send({ _csrf: csrfIn(productPage.text), slug: PRODUCT_SLUG, quantity: 1 });
    const checkout = await agent.get('/checkout/');
    return { agent, csrf: csrfIn(checkout.text), html: checkout.text };
  }

  it('points the page at the shipping beacon', async () => {
    const { html } = await checkoutWithCart();
    expect(html).toContain('data-shipping-url="/checkout/shipping/"');
  });

  it('reports a completed address once, however many times the page sends it', async () => {
    const { agent, csrf } = await checkoutWithCart();

    const first = await agent.post('/checkout/shipping').type('form').send({ _csrf: csrf, ...SHIPPING });
    await agent.post('/checkout/shipping').type('form').send({ _csrf: csrf, ...SHIPPING, city: 'Shelbyville' });

    expect(first.status).toBe(204);
    expect(reporter.named('added_shipping_info')).toEqual([{ event: 'added_shipping_info', session: expect.any(String), totalCents: 2500, productId: EMR_PRODUCT_ID }]);
  });

  it('reports nothing for a half-typed address', async () => {
    const { agent, csrf } = await checkoutWithCart();

    const res = await agent.post('/checkout/shipping').type('form').send({ _csrf: csrf, ...SHIPPING, postal_code: '' });

    expect(res.status).toBe(204);
    expect(reporter.calls).toEqual([]);
  });

  it('reports both on a submit without the beacon, and neither again on a retry', async () => {
    const { agent, csrf } = await checkoutWithCart();

    await agent.post('/checkout').type('form').redirects(0).send({ _csrf: csrf, ...BUYER });
    await agent.post('/checkout').type('form').redirects(0).send({ _csrf: csrf, ...BUYER });

    expect(reporter.calls.map((call) => call.event)).toEqual(['added_shipping_info', 'added_payment_info']);
    expect(reporter.named('added_payment_info')[0]).toMatchObject({ paymentMethod: 'card', productId: EMR_PRODUCT_ID, totalCents: 2500 });
  });

  it('reports neither for a submit that fails validation', async () => {
    const { agent, csrf } = await checkoutWithCart();

    await agent.post('/checkout').type('form').redirects(0).send({ _csrf: csrf, ...BUYER, email: 'not-an-email' });

    expect(reporter.calls).toEqual([]);
  });
});
