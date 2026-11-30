import { Inject, Injectable } from '@nestjs/common';
import { LEAD_GATEWAY } from '../core/tokens';
import { LeadGateway } from '../forms/lead-gateway';
import { LeadWriter } from '../forms/lead-writer';
import { JourneyState } from '../journey/journey-state';
import { OperatorLog } from '../support/operator-log';
import { BuyerDetails } from './buyer-details';
import { ConsentRecord } from './consent-record';
import { Consents } from './consents';

/**
 * Sends the checkout's email/SMS consent answers to the buyer's lead (opportunity) on the AsterMD
 * platform once an order is placed.
 *
 * The opportunity is the only record the sales API keeps consent on, as two booleans
 * (`marketing_consent`, `communication_consent`); which checkout consent feeds which is `emr_field`
 * in `config/consent.ts` (`Consents.leadFields()`).
 *
 * - A journey that already has a lead — the intake form created it — gets an update carrying the
 *   consent fields and nothing else, so names the intake collected are never overwritten by what
 *   was typed at checkout.
 * - A journey without one — a product with no intake form — gets a lead created from the checkout
 *   buyer through `LeadWriter.capture()`, so it carries the session, source and affiliate link like
 *   any other lead. The consent is then written again with an update: the sales service merges a
 *   create for an email it already has a lead for into that lead, and the merge does not carry
 *   consent across.
 *
 * Runs after the charge, so it never throws: a failure is logged by field name only — no names,
 * emails or answers — and the order stands.
 */
@Injectable()
export class LeadConsentSync {
  constructor(
    private readonly writer: LeadWriter,
    @Inject(LEAD_GATEWAY) private readonly gateway: LeadGateway,
    private readonly consents: Consents,
    private readonly log: OperatorLog,
  ) {}

  /** @param records the consents recorded against the order just placed */
  async sync(sessionUuid: string, state: JourneyState, buyer: BuyerDetails, records: ConsentRecord[]): Promise<void> {
    const fields = this.consents.leadFields(records);
    if (Object.keys(fields).length === 0 || !this.gateway.writes()) return;

    try {
      const existing = state.opportunityId;
      if (existing !== null) {
        await this.update(sessionUuid, existing, fields);
        return;
      }

      const outcome = await this.writer.capture(sessionUuid, state, {
        first_name: buyer.firstName,
        last_name: buyer.lastName,
        email: buyer.email,
        ...fields,
      });

      const created = outcome.opportunityId();
      if (created === null) {
        // LeadWriter has already logged a failed create; a buyer without a first name or email
        // never reaches one.
        this.log.warning('checkout.lead_consent_failed', { session: sessionUuid, operation: 'create', fields: Object.keys(fields) });
        return;
      }

      await this.update(sessionUuid, created, fields);
    } catch (error) {
      this.log.warning('checkout.lead_consent_failed', {
        session: sessionUuid,
        operation: 'exception',
        fields: Object.keys(fields),
        error: error instanceof Error ? error.constructor.name : typeof error,
      });
    }
  }

  private async update(sessionUuid: string, opportunityId: string, fields: Record<string, boolean>): Promise<void> {
    if (await this.gateway.update(opportunityId, fields)) return;

    this.log.warning('checkout.lead_consent_failed', {
      session: sessionUuid,
      operation: 'update',
      opportunity_id: opportunityId,
      fields: Object.keys(fields),
    });
  }
}
