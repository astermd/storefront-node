import { ApiError, SessionEvent } from '@astermd-hq/sdk';
import { OperatorLog } from '../support/operator-log';
import { EmrClientFactory } from './client-factory';
import { PageView } from './page-view';
import { SessionEventGateway } from './session-event-gateway';

/**
 * `SessionEventGateway` over the SDK's `sessionEvents()` resource.
 *
 * Failures are swallowed and logged by exception class and status code, never by message, for the
 * reason `EmrCartGateway` gives (`[20.6]`): a page title or path is the provider's to echo back, and
 * a product page's title is a prescription name.
 *
 * The EMR keeps one `identity_verification_initiated` per session and answers a repeat as success
 * (a 200 with null data, or a bodiless 304 from an older server), so neither is logged as a failure.
 */
export class EmrSessionEventGateway implements SessionEventGateway {
  /** A repeat answered by a server that predates the 200 for one. */
  private static readonly ALREADY_RECORDED = 304;

  constructor(
    private readonly clients: EmrClientFactory,
    private readonly log: OperatorLog,
  ) {}

  async pageView(session: string, page: PageView): Promise<void> {
    await this.send(session, SessionEvent.PageView, async () => {
      await this.clients.create().sessionEvents().create({ session, event: SessionEvent.PageView, page: page.toPage() });
    });
  }

  async identityVerificationInitiated(session: string): Promise<void> {
    await this.send(session, SessionEvent.IdentityVerificationInitiated, async () => {
      await this.clients.create().sessionEvents().create({ session, event: SessionEvent.IdentityVerificationInitiated });
    });
  }

  private async send(session: string, event: string, call: () => Promise<void>): Promise<void> {
    try {
      await call();
    } catch (e) {
      if (e instanceof ApiError && e.statusCode() === EmrSessionEventGateway.ALREADY_RECORDED) return;

      this.log.warning('session_event.request_failed', {
        session,
        event,
        exception: e instanceof Error ? e.constructor.name : 'unknown',
        status: e instanceof ApiError ? e.statusCode() : null,
      });
    }
  }
}
