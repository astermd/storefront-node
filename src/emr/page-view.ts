import type { PageType, SessionEventPage } from '@astermd-hq/sdk';

/** A MongoDB object id — the only `product_id` shape the EMR accepts on a page view. */
const OBJECT_ID = /^[a-f\d]{24}$/i;

/**
 * One page a visitor opened, as the EMR's `page_view` event describes it.
 *
 * `type` and `path` are required by the API and always present; the rest are left out of the
 * request when unknown rather than sent blank, because a blank `product_id` is a claim about a
 * product that does not exist.
 *
 * A `product_id` that is not a 24-hex object id is left out too: the EMR refuses the whole event
 * with a 400 for it, so a catalog line carrying a placeholder id would otherwise cost the page view
 * itself.
 */
export class PageView {
  constructor(
    readonly type: PageType,
    readonly path: string,
    readonly url: string | null = null,
    readonly title: string | null = null,
    readonly referrer: string | null = null,
    readonly productId: string | null = null,
  ) {}

  /** The page as the SDK sends it, with every unknown detail left out. */
  toPage(): SessionEventPage {
    const page: SessionEventPage = { type: this.type, path: this.path };

    if (this.url !== null && this.url !== '') page.url = this.url;
    if (this.title !== null && this.title !== '') page.title = this.title;
    if (this.referrer !== null && this.referrer !== '') page.referrer = this.referrer;
    if (this.productId !== null && OBJECT_ID.test(this.productId)) page.product_id = this.productId;

    return page;
  }
}
