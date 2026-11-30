/**
 * Injection tokens for every port. A controller or service depends on the interface behind one of
 * these tokens, never the concrete (Null or real) implementation directly.
 *
 * Two naming notes:
 * - `EMR_VERIFICATION_GATEWAY` and `IDENTITY_GATEWAY` are two distinct ports that both involve
 *   the word "verification" (`VerificationGateway` — email/address aid, gated by
 *   `app.features.emrVerifyEmail`/`emrVerifyAddress` — vs. `IdentityGateway` — KYC checks at
 *   `/verify/`, gated by `verification.enabled`). Naming them identically would invite a binding
 *   mix-up.
 * - `PAYMENT_ADAPTER` resolves through `AdapterRegistry` (a resolve-by-category-with-catch-to-Null
 *   factory), not a config-gated ternary like the other nine ports — see `payment/adapter-registry.ts`.
 */
export const SESSION_GATEWAY = Symbol('SessionGateway');
export const CART_GATEWAY = Symbol('CartGateway');
export const SESSION_EVENT_GATEWAY = Symbol('SessionEventGateway');
export const EMR_VERIFICATION_GATEWAY = Symbol('EmrVerificationGateway');
export const TELEFORM_GATEWAY = Symbol('TeleformGateway');
export const INTAKE_GATEWAY = Symbol('IntakeGateway');
export const INTAKE_UPLOADS = Symbol('IntakeUploads');
export const ADDRESS_AUTOFILL = Symbol('AddressAutofill');
export const COUPON_GATEWAY = Symbol('CouponGateway');
export const LEAD_GATEWAY = Symbol('LeadGateway');
export const IDENTITY_GATEWAY = Symbol('IdentityGateway');
export const PAYMENT_ADAPTER = Symbol('PaymentAdapter');
export const ORDER_RECORDER = Symbol('OrderRecorder');
export const CHECKOUT_EVENT_REPORTER = Symbol('CheckoutEventReporter');
/**
 * The same reporter for code that runs outside any request — the forward reconciliation sweep
 * behind `emr:reconcile`. Not request-scoped, so the console can build it: it reads no journey and
 * no request, and takes the user agent from the order row.
 */
export const SWEEP_CHECKOUT_EVENT_REPORTER = Symbol('SweepCheckoutEventReporter');

// Infrastructure tokens — not ports in the ports-and-adapters sense, but still bound once in
// CoreModule so nothing outside it constructs them directly.
export const DATABASE_CONNECTION = Symbol('DatabaseConnection');
export const EMR_CLIENT = Symbol('EmrClient');

/**
 * The `ProductCatalog` port — no Null counterpart (it's not an external
 * system that degrades, it's config-derived data that's foundational). Bound to `CatalogProvider`, which merges `config/products.generated.ts` and `config/products.overrides.ts`.
 */
export const PRODUCT_CATALOG = Symbol('ProductCatalog');

/**
 * `StepRouter` — bound to `FunnelRouter` in production. Kept as a token rather than
 * injecting the concrete class directly so `StepGuardMiddleware`'s branching can be tested against
 * a router that names any step, including ones the shipped table would never produce.
 */
export const STEP_ROUTER = Symbol('StepRouter');
