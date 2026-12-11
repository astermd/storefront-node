import { PageView } from '../emr/page-view';
import { SessionEventGateway } from '../emr/session-event-gateway';
import { Boundary } from './boundary';
import { BoundaryTimer } from './boundary-timer';

/**
 * `[20.9]` over the session-event boundary.
 *
 * The page type is logged and the path is not: a product path names the product, and on this
 * storefront that is a prescription.
 */
export class InstrumentedSessionEventGateway implements SessionEventGateway {
  constructor(
    private readonly inner: SessionEventGateway,
    private readonly timer: BoundaryTimer,
  ) {}

  async pageView(session: string, page: PageView): Promise<void> {
    await this.timer.measure(Boundary.SessionEvent, () => this.inner.pageView(session, page), undefined, {
      operation: 'page_view',
      session,
      page_type: page.type,
    });
  }

  async identityVerificationInitiated(session: string): Promise<void> {
    await this.timer.measure(Boundary.SessionEvent, () => this.inner.identityVerificationInitiated(session), undefined, {
      operation: 'identity_verification_initiated',
      session,
    });
  }
}
