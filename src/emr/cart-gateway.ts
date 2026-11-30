import { CartMirrorResult } from './cart-mirror-result';

export interface CartMirrorItem {
  productId: string;
  /** Rides along only when the line has one — a variant-less line sends no key, never a blank one. */
  variantId?: string;
  name: string;
  qty: number;
}

/**
 * The storefront's view of the EMR's cart
 * resource: replace the remote cart for a session, and say which of the three outcomes happened.
 *
 * The total travels in integer cents like every other amount here; turning it into the decimal
 * dollars the EMR stores is the implementation's job, at the protocol boundary. It is the
 * storefront's own cart total, sent with every mirror so the EMR's copy of the cart never carries a
 * total from an earlier version of its items.
 */
export interface CartGateway {
  create(session: string, items: CartMirrorItem[], totalCents: number): Promise<CartMirrorResult>;
  update(session: string, items: CartMirrorItem[], totalCents: number): Promise<CartMirrorResult>;
}
