import { PLACEHOLDER_IMAGE } from '../../src/catalog/catalog-builder';
import { ConfigService } from '../../src/support/config';
import { OperatorLog } from '../../src/support/operator-log';
import { Upsells } from '../../src/upsell/upsells';

/** Which picture an upsell shows, and where its rows come from. */
describe('Upsells', () => {
  const products: Record<string, Record<string, unknown>> = {
    pack: { slug: 'pack', name: 'Daily Pack', kind: 'otc', price_cents: 1999, image: '/media/pack.png', variants: [] },
    bare: { slug: 'bare', name: 'Bare', kind: 'otc', price_cents: 999, image: PLACEHOLDER_IMAGE, variants: [] },
  };
  const catalog = { product: (slug: string) => products[slug] ?? null };

  function upsells(rows: Record<string, Record<string, unknown>>): Upsells {
    return new Upsells({ upsells: { upsells: rows } } as unknown as ConfigService, catalog as never, new OperatorLog('/dev/null'));
  }

  it("falls back to the product's catalog image when the row names none", () => {
    expect(upsells({ a: { slug: 'pack', offer_after: ['x'] } }).resolve('a')?.image).toBe('/media/pack.png');
  });

  it('prefers the configured image, and shows none for false or for the catalog placeholder', () => {
    const set = upsells({
      configured: { slug: 'pack', offer_after: ['x'], image: '/assets/img/upsell.png' },
      none: { slug: 'pack', offer_after: ['x'], image: false },
      placeholder: { slug: 'bare', offer_after: ['x'] },
    });

    expect(set.resolve('configured')?.image).toBe('/assets/img/upsell.png');
    expect(set.resolve('none')?.image).toBeNull();
    expect(set.resolve('placeholder')?.image).toBeNull();
  });

  it('offers nothing when the deployment has no config/upsells.ts of its own', () => {
    expect(new ConfigService().upsells).toEqual({ upsells: {} });
  });
});
