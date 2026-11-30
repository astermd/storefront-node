import { loadConsentConfig } from '../../config/consent';
import { BuyerDetails } from '../../src/checkout/buyer-details';
import { ConsentRecord } from '../../src/checkout/consent-record';
import { Consents } from '../../src/checkout/consents';
import { LeadConsentSync } from '../../src/checkout/lead-consent-sync';
import { LeadGateway } from '../../src/forms/lead-gateway';
import { LeadWriter } from '../../src/forms/lead-writer';
import { NullLeadGateway } from '../../src/forms/null-lead-gateway';
import { RecordMapper } from '../../src/forms/record-mapper';
import { JourneyState } from '../../src/journey/journey-state';
import { capturedLog } from '../support/fake-emr-client';

class FakeLeadGateway implements LeadGateway {
  creates: Array<Record<string, unknown>> = [];
  updates: Array<[string, Record<string, unknown>]> = [];
  newId: string | null = 'opp-new';
  failUpdate = false;

  async create(payload: Record<string, unknown>): Promise<string | null> {
    this.creates.push(payload);
    return this.newId;
  }

  async update(opportunityId: string, payload: Record<string, unknown>): Promise<boolean> {
    this.updates.push([opportunityId, payload]);
    return !this.failUpdate;
  }

  writes(): boolean {
    return true;
  }
}

function consents(rows: Array<Record<string, unknown>>): Consents {
  return new Consents({ consent: { consents: rows } } as never, () => '2026-11-30T00:00:00Z');
}

const MAPPED = [
  { key: 'terms', html: 'Terms.', blocking: true },
  { key: 'marketing', html: 'Offers.', emr_field: 'marketing_consent' },
  { key: 'transactional_sms', html: 'Texts.', emr_field: 'communication_consent' },
];

const UNMAPPED = [
  { key: 'terms', html: 'Terms.', blocking: true },
  { key: 'marketing', html: 'Offers.' },
  { key: 'transactional_sms', html: 'Texts.' },
];

function records(set: Consents, marketing: boolean, sms: boolean): ConsentRecord[] {
  return set.record({ terms: 'on', ...(marketing ? { marketing: 'on' } : {}), ...(sms ? { transactional_sms: 'on' } : {}) }).records;
}

const buyer = BuyerDetails.fromSubmitted({ first_name: 'Test', last_name: 'Test', email: 'test@example.test', phone: '5551234567' });

describe('Consents lead fields', () => {
  it('ships marketing and SMS mapped to the lead, and terms kept local', () => {
    const set = new Consents({ consent: loadConsentConfig() } as never);
    const fields = Object.fromEntries(set.definitions().map((d) => [d.key, d.emrField]));

    expect(fields).toEqual({ terms: null, marketing: 'marketing_consent', transactional_sms: 'communication_consent' });
  });

  it('carries grants and declines for mapped consents only', () => {
    const set = consents(MAPPED);
    expect(set.leadFields(records(set, true, false))).toEqual({ marketing_consent: true, communication_consent: false });
  });

  it('refuses an unknown emr_field rather than silently sending nothing', () => {
    expect(() => consents([{ key: 'marketing', html: 'Offers.', emr_field: 'sms_consent' }])).toThrow(/marketing/);
  });

  it('does not change the recorded copy version for the emr_field', () => {
    expect(consents([{ key: 'marketing', html: 'Offers.' }]).version()).toBe(consents([{ key: 'marketing', html: 'Offers.', emr_field: 'marketing_consent' }]).version());
  });
});

describe('LeadConsentSync', () => {
  function sync(gateway: LeadGateway, rows: Array<Record<string, unknown>> = MAPPED) {
    const { log, lines } = capturedLog();
    const set = consents(rows);
    return { service: new LeadConsentSync(new LeadWriter(gateway, new RecordMapper(log), log), gateway, set, log), set, lines };
  }

  it('updates an existing lead with the consent fields only', async () => {
    const gateway = new FakeLeadGateway();
    const state = new JourneyState();
    state.opportunityId = 'opp-intake';
    const t = sync(gateway);

    await t.service.sync('sess-1', state, buyer, records(t.set, true, false));

    // Names the intake collected are never overwritten.
    expect(gateway.creates).toEqual([]);
    expect(gateway.updates).toEqual([['opp-intake', { marketing_consent: true, communication_consent: false }]]);
  });

  it('sends a decline as false rather than leaving it out', async () => {
    const gateway = new FakeLeadGateway();
    const state = new JourneyState();
    state.opportunityId = 'opp-intake';
    const t = sync(gateway);

    await t.service.sync('sess-1', state, buyer, records(t.set, false, false));

    expect(gateway.updates[0][1]).toEqual({ marketing_consent: false, communication_consent: false });
  });

  it('creates a lead from the buyer when there is none, then writes the consent again', async () => {
    const gateway = new FakeLeadGateway();
    gateway.newId = 'opp-checkout';
    const state = new JourneyState();
    const t = sync(gateway);

    await t.service.sync('sess-1', state, buyer, records(t.set, true, true));

    expect(gateway.creates).toHaveLength(1);
    expect(gateway.creates[0]).toMatchObject({ first_name: 'Test', last_name: 'Test', email: 'test@example.test', marketing_consent: true, communication_consent: true, sessions: ['sess-1'] });
    // A create merged into an existing lead for this email keeps no consent.
    expect(gateway.updates).toEqual([['opp-checkout', { marketing_consent: true, communication_consent: true }]]);
    expect(state.opportunityId).toBe('opp-checkout');
  });

  it('logs a failed create without personal data and sends no update', async () => {
    const gateway = new FakeLeadGateway();
    gateway.newId = null;
    const state = new JourneyState();
    const t = sync(gateway);

    await t.service.sync('sess-1', state, buyer, records(t.set, true, false));

    expect(gateway.updates).toEqual([]);
    expect(state.opportunityId).toBeNull();
    expect(t.lines.map((l) => l.event)).toContain('checkout.lead_consent_failed');
    expect(JSON.stringify(t.lines)).not.toContain('test@example.test');
  });

  it('logs a failed update and does not throw', async () => {
    const gateway = new FakeLeadGateway();
    gateway.failUpdate = true;
    const state = new JourneyState();
    state.opportunityId = 'opp-intake';
    const t = sync(gateway);

    await expect(t.service.sync('sess-1', state, buyer, records(t.set, true, false))).resolves.toBeUndefined();
    expect(t.lines).toContainEqual(expect.objectContaining({ event: 'checkout.lead_consent_failed', context: expect.objectContaining({ operation: 'update' }) }));
  });

  it('sends nothing when leads are not written', async () => {
    const state = new JourneyState();
    state.opportunityId = 'opp-intake';
    const gateway = new NullLeadGateway();
    const update = jest.spyOn(gateway, 'update');
    const t = sync(gateway);

    await t.service.sync('sess-1', state, buyer, records(t.set, true, true));

    expect(update).not.toHaveBeenCalled();
    expect(t.lines).toEqual([]);
  });

  it('sends nothing when no consent names an emr_field', async () => {
    const gateway = new FakeLeadGateway();
    const t = sync(gateway, UNMAPPED);

    await t.service.sync('sess-1', new JourneyState(), buyer, records(t.set, true, true));

    expect(gateway.creates).toEqual([]);
    expect(gateway.updates).toEqual([]);
  });
});
