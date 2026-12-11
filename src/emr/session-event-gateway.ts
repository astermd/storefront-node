import { PageView } from './page-view';

/**
 * The browsing events only the storefront can see: which page a visitor opened, and that they
 * started identity verification.
 *
 * An interface for the reason `SessionGateway` is one — a deployment with EMR analytics off binds
 * `NullSessionEventGateway` and every caller stays the same. Neither method rejects: these are
 * tracking calls, and nothing on the page may depend on whether they landed (`[20.1]`). Callers do
 * not await them on the request path.
 */
export interface SessionEventGateway {
  pageView(session: string, page: PageView): Promise<void>;

  /**
   * The visitor opened the identity-verification step. The only verification event a client sends:
   * the EMR records `identity_verification_inprogress` and `_completed` itself.
   */
  identityVerificationInitiated(session: string): Promise<void>;
}
