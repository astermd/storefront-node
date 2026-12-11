import { EventEmitter } from 'node:events';
import { PageType, SessionEvent } from '@astermd-hq/sdk';
import { EmrCartGateway } from '../../src/emr/emr-cart-gateway';
import { EmrSessionEventGateway } from '../../src/emr/emr-session-event-gateway';
import { PageView } from '../../src/emr/page-view';
import { SessionEventGateway } from '../../src/emr/session-event-gateway';
import { PageViewMiddleware } from '../../src/middleware/page-view.middleware';
import { apiError, capturedLog, fakeClients, response } from '../support/fake-emr-client';

const SESSION = 'sess-1';
const PRODUCT_ID = '6a1c28245f315cee0e41c346';

describe('PageView', () => {
  it('sends only the details it knows', () => {
    expect(new PageView(PageType.Cms, '/terms/', null, '', null, null).toPage()).toEqual({ type: 'cms', path: '/terms/' });
  });

  it('leaves out a product id the EMR would refuse the whole event for', () => {
    expect(new PageView(PageType.Product, '/products/x/', null, null, null, 'placeholder').toPage()).not.toHaveProperty('product_id');
    expect(new PageView(PageType.Product, '/products/x/', null, null, null, PRODUCT_ID).toPage().product_id).toBe(PRODUCT_ID);
  });
});

describe('EmrSessionEventGateway', () => {
  it('records a page view against the session', async () => {
    const create = jest.fn().mockResolvedValue(response({}));
    const gateway = new EmrSessionEventGateway(fakeClients({ sessionEvents: { create } }), capturedLog().log);

    await gateway.pageView(SESSION, new PageView(PageType.Home, '/', 'https://shop.test/', 'Home'));

    expect(create).toHaveBeenCalledWith({ session: SESSION, event: SessionEvent.PageView, page: { type: 'home', path: '/', url: 'https://shop.test/', title: 'Home' } });
  });

  it('records the start of identity verification', async () => {
    const create = jest.fn().mockResolvedValue(response({}));
    const gateway = new EmrSessionEventGateway(fakeClients({ sessionEvents: { create } }), capturedLog().log);

    await gateway.identityVerificationInitiated(SESSION);

    expect(create).toHaveBeenCalledWith({ session: SESSION, event: 'identity_verification_initiated' });
  });

  it('treats a repeat the EMR already holds as success, without logging a failure', async () => {
    const { log, lines } = capturedLog();
    const create = jest.fn().mockRejectedValue(apiError(304, ''));
    const gateway = new EmrSessionEventGateway(fakeClients({ sessionEvents: { create } }), log);

    await expect(gateway.identityVerificationInitiated(SESSION)).resolves.toBeUndefined();

    expect(lines).toEqual([]);
  });

  it('swallows a refusal and logs it by class and status, never by message', async () => {
    const { log, lines } = capturedLog();
    const create = jest.fn().mockRejectedValue(apiError(400, 'Semaglutide page refused'));
    const gateway = new EmrSessionEventGateway(fakeClients({ sessionEvents: { create } }), log);

    await expect(gateway.pageView(SESSION, new PageView(PageType.Product, '/products/x/'))).resolves.toBeUndefined();

    expect(lines[0]).toMatchObject({ event: 'session_event.request_failed', context: { event: 'page_view', status: 400 } });
    expect(JSON.stringify(lines)).not.toContain('Semaglutide');
  });
});

describe('EmrCartGateway cart total', () => {
  it('sends the cart total in dollars with the deployment currency on create and update', async () => {
    const create = jest.fn().mockResolvedValue(response({}));
    const update = jest.fn().mockResolvedValue(response({}));
    const gateway = new EmrCartGateway(fakeClients({ carts: { create, update } }), capturedLog().log, 'USD');
    const items = [{ productId: PRODUCT_ID, name: 'Tadalafil', qty: 1 }];

    await gateway.create(SESSION, items, 19900);
    await gateway.update(SESSION, items, 0);

    expect(create.mock.calls[0][0]).toMatchObject({ session: SESSION, cartTotal: 199, currency: 'USD' });
    expect(update.mock.calls[0][0]).toMatchObject({ session: SESSION, cartTotal: 0, currency: 'USD' });
  });
});

describe('PageViewMiddleware', () => {
  const catalog = { product: (slug: string) => (slug === 'tadala-tadalafil' ? { emr_product_id: PRODUCT_ID } : null) };
  const config = { app: { session: { pageTypes: { '/': 'home', '/terms/': 'cms', '/about/': 'not-a-type' } } } };

  function middleware(events: SessionEventGateway) {
    return new PageViewMiddleware(events, catalog as never, capturedLog().log, config as never);
  }

  const recording = () => {
    const pages: Array<[string, PageView]> = [];
    const gateway: SessionEventGateway = {
      pageView: async (session, page) => {
        pages.push([session, page]);
      },
      identityVerificationInitiated: async () => {},
    };
    return { gateway, pages };
  };

  /** Runs one request through the middleware and finishes it with the given response. */
  function run(mw: PageViewMiddleware, opts: { method?: string; path: string; session?: string | null; status?: number; type?: string; body?: string }) {
    const headers: Record<string, string> = {};
    const res = Object.assign(new EventEmitter(), {
      statusCode: opts.status ?? 200,
      getHeader: (name: string) => headers[name.toLowerCase()],
      append: () => res,
      end: () => res,
    });
    if (opts.type !== undefined) headers['content-type'] = opts.type;

    const req = {
      method: opts.method ?? 'GET',
      originalUrl: opts.path,
      protocol: 'https',
      sessionUuid: opts.session === undefined ? SESSION : opts.session,
      get: (name: string) => (name === 'host' ? 'shop.test' : name === 'Referer' ? 'https://ref.test/' : undefined),
    };

    mw.use(req as never, res as never, () => {});
    (res as unknown as { end: (chunk?: string) => void }).end(opts.body);
    res.emit('finish');
  }

  it.each([
    ['/', PageType.Home],
    ['/terms/', PageType.Cms],
    ['/products/tadala-tadalafil/', PageType.Product],
    ['/intake/medical/', PageType.Intake],
    ['/verify/', PageType.Intake],
    ['/not-eligible/', PageType.Intake],
    ['/checkout/', PageType.Checkout],
    ['/upsell/', PageType.Upsell],
    ['/thank-you/', PageType.ThankYou],
    ['/treatments/', PageType.Other],
    ['/about/', PageType.Other],
  ])('classifies %s as %s', (path, type) => {
    expect(middleware(recording().gateway).classify(path)).toBe(type);
  });

  it('reports a rendered page with its title, referrer and product id', () => {
    const r = recording();
    run(middleware(r.gateway), { path: '/products/tadala-tadalafil/?utm_source=x', type: 'text/html; charset=utf-8', body: '<html><head><title>Tadalafil &amp; you</title></head></html>' });

    expect(r.pages).toHaveLength(1);
    const [session, page] = r.pages[0];
    expect(session).toBe(SESSION);
    expect(page.toPage()).toEqual({
      type: 'product',
      path: '/products/tadala-tadalafil/',
      url: 'https://shop.test/products/tadala-tadalafil/?utm_source=x',
      title: 'Tadalafil & you',
      referrer: 'https://ref.test/',
      product_id: PRODUCT_ID,
    });
  });

  it.each([
    ['a redirect', { path: '/checkout/', status: 303, type: 'text/html' }],
    ['an error page', { path: '/nope/', status: 404, type: 'text/html' }],
    ['a JSON response', { path: '/checkout/address/suggest', type: 'application/json' }],
    ['a POST', { method: 'POST', path: '/checkout/', type: 'text/html' }],
    ['a request with no session', { path: '/', type: 'text/html', session: null }],
  ])('reports nothing for %s', (_label, opts) => {
    const r = recording();
    run(middleware(r.gateway), opts);

    expect(r.pages).toEqual([]);
  });
});
