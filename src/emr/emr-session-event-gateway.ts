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
 */
export class EmrSessionEventGateway implements SessionEventGateway {
  constructor(
    private readonly clients: EmrClientFactory,
    private readonly log: OperatorLog,
  ) {}

  async pageView(session: string, page: PageView): Promise<void> {
    await this.send(session, SessionEvent.PageView, async () => {
      await this.clients.create().sessionEvents().create({ session, event: SessionEvent.PageView, page: page.toPage() });
    });
  }

  async beginIdentityVerification(session: string): Promise<void> {
    await this.send(session, SessionEvent.BeginIdentityVerification, async () => {
      await this.clients.create().sessionEvents().create({ session, event: SessionEvent.BeginIdentityVerification });
    });
  }

  private async send(session: string, event: string, call: () => Promise<void>): Promise<void> {
    try {
      await call();
    } catch (e) {
      this.log.warning('session_event.request_failed', {
        session,
        event,
        exception: e instanceof Error ? e.constructor.name : 'unknown',
        status: e instanceof ApiError ? e.statusCode() : null,
      });
    }
  }
}
