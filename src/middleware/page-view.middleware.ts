import { Inject, Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { PageType } from '@astermd-hq/sdk';
import { PRODUCT_CATALOG, SESSION_EVENT_GATEWAY } from '../core/tokens';
import type { ProductCatalog } from '../domain/product-catalog';
import { PageView } from '../emr/page-view';
import type { SessionEventGateway } from '../emr/session-event-gateway';
import { ConfigService } from '../support/config';
import { OperatorLog } from '../support/operator-log';
import { addTrace } from './trace';

/** `/products/{slug}/`, the one core route whose path names an EMR product. */
const PRODUCT_PATH = /^\/products\/([^/]+)\/$/;

/** The funnel's core routes by path prefix, matched in order. */
const FUNNEL_PREFIXES: Array<[string, PageType]> = [
  ['/intake/', PageType.Intake],
  // Identity verification and the eligibility stop are both part of the questionnaire as the
  // visitor experiences it.
  ['/verify/', PageType.Intake],
  ['/not-eligible/', PageType.Intake],
  ['/checkout/', PageType.Checkout],
  ['/upsell/', PageType.Upsell],
  ['/thank-you/', PageType.ThankYou],
];

const PAGE_TYPES = new Set<string>(Object.values(PageType));

/**
 * Reports every page a visitor is shown as a `page_view` session event.
 *
 * "Shown" is decided from the response, not the request: a GET answered with a 2xx HTML page. A
 * redirect is not a page — the page it leads to reports itself — and neither is an error page, a
 * JSON sub-action or the sitemap. The page's title is read from the `<title>` the theme rendered, so
 * it is whatever the visitor's tab says rather than a second opinion about it.
 *
 * It sits inside `AttributionMiddleware`, which is what puts the analytics session on the request;
 * a request with none reports nothing, since inventing an identifier is forbidden outright
 * (`[20.8]`).
 *
 * **The page type comes from the path**, because this pipeline runs outside routing and has no
 * route to ask. The funnel's own steps are core routes and are classified here; the deployment's
 * content pages are listed in `app.session.pageTypes`, which is checked first, so a client adding an
 * about page classifies it in config rather than in code. Anything unlisted is `other`, which the
 * API accepts.
 *
 * Nothing here may cost the visitor their page (`[20.1]`): the event is sent once the response has
 * finished and is never awaited, and a failure while building it is logged by class alone.
 *
 * Pinned slot 6 of 10 — inside `attribution`, outside everything that can redirect, so it sees the final
 * response, including the step guard's redirects it then ignores.
 */
@Injectable()
export class PageViewMiddleware implements NestMiddleware {
  private readonly pageTypes: Record<string, string>;

  constructor(
    @Inject(SESSION_EVENT_GATEWAY) private readonly events: SessionEventGateway,
    @Inject(PRODUCT_CATALOG) private readonly catalog: ProductCatalog,
    private readonly log: OperatorLog,
    config: ConfigService,
  ) {
    this.pageTypes = config.app.session.pageTypes ?? {};
  }

  use(req: Request, res: Response, next: NextFunction): void {
    addTrace(res, 'pageView');

    if (req.method !== 'GET') {
      next();
      return;
    }

    // The rendered body is captured on its way out, for its `<title>`. Only the last chunk handed
    // to `end()` is kept: `res.render()` sends a page as a single chunk.
    let body: unknown = null;
    const originalEnd = res.end.bind(res);
    res.end = ((...args: Parameters<Response['end']>) => {
      const chunk = args[0];
      if (typeof chunk === 'string' || Buffer.isBuffer(chunk)) body = chunk;
      return originalEnd(...args);
    }) as Response['end'];

    res.on('finish', () => {
      const session = (req as { sessionUuid?: string | null }).sessionUuid;
      if (typeof session !== 'string' || session === '' || !PageViewMiddleware.isPage(res)) return;

      const unreported = (error: unknown): void =>
        this.log.warning('page_view.unreported', { exception: error instanceof Error ? error.constructor.name : 'unknown' });

      try {
        this.events.pageView(session, this.describe(req, body)).catch(unreported);
      } catch (error) {
        unreported(error);
      }
    });

    next();
  }

  /** The page type for a served path; public so the mapping can be asserted without a request. */
  classify(path: string): PageType {
    const configured = this.pageTypes[path];
    if (typeof configured === 'string' && PAGE_TYPES.has(configured)) return configured as PageType;

    if (PRODUCT_PATH.test(path)) return PageType.Product;

    for (const [prefix, type] of FUNNEL_PREFIXES) {
      if (path.startsWith(prefix)) return type;
    }

    return PageType.Other;
  }

  private static isPage(res: Response): boolean {
    const status = res.statusCode;
    const type = String(res.getHeader('Content-Type') ?? '').toLowerCase();

    return status >= 200 && status < 300 && type.includes('text/html');
  }

  private describe(req: Request, body: unknown): PageView {
    const path = req.originalUrl.split('?')[0];
    const type = this.classify(path);
    const referrer = (req.get('Referer') ?? '').trim();

    return new PageView(
      type,
      path,
      `${req.protocol}://${req.get('host') ?? ''}${req.originalUrl}`,
      PageViewMiddleware.title(body),
      referrer === '' ? null : referrer,
      type === PageType.Product ? this.productId(path) : null,
    );
  }

  private productId(path: string): string | null {
    const match = PRODUCT_PATH.exec(path);
    if (match === null) return null;

    let slug: string;
    try {
      slug = decodeURIComponent(match[1]);
    } catch {
      return null;
    }

    const id = this.catalog.product(slug)?.emr_product_id ?? null;
    return id === null || id === '' ? null : String(id);
  }

  private static title(body: unknown): string | null {
    const html = Buffer.isBuffer(body) ? body.toString('utf8') : typeof body === 'string' ? body : '';
    const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    if (match === null) return null;

    const title = PageViewMiddleware.decodeEntities(match[1]).replace(/\s+/g, ' ').trim();
    return title === '' ? null : title;
  }

  /** The handful of entities a rendered `<title>` actually carries; EJS escapes with exactly these. */
  private static decodeEntities(text: string): string {
    return text
      .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
      .replace(/&#x([\da-f]+);/gi, (_, code: string) => String.fromCodePoint(parseInt(code, 16)))
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
  }
}
