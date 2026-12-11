import { Injectable } from '@nestjs/common';
import { SessionEventGateway } from './session-event-gateway';

/**
 * The gateway used when EMR analytics sessions are switched off, including under the test suite,
 * which must never make an outbound call.
 */
@Injectable()
export class NullSessionEventGateway implements SessionEventGateway {
  async pageView(): Promise<void> {}

  async identityVerificationInitiated(): Promise<void> {}
}
