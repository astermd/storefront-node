import { Injectable } from '@nestjs/common';
import { AbandonmentConfig, loadAbandonmentConfig } from '../../config/abandonment';
import { AppConfig, loadAppConfig } from '../../config/app';
import { ConsentConfig, loadConsentConfig } from '../../config/consent';
import { CrossSellsConfig, crossSellsConfig } from '../../config/cross-sells';
import { funnelSteps } from '../../config/funnel';
import type { UpsellsConfig } from '../../config/upsells.example';
import { IntakeConfig, loadIntakeConfig } from '../../config/intake';
import { loadPaymentConfig, PaymentConfig } from '../../config/payment';
import { loadRetentionConfig, RetentionConfig } from '../../config/retention';
import { loadVerificationConfig, VerificationConfig } from '../../config/verification';

/**
 * The deployment's `config/upsells.ts`, a gitignored copy of `config/upsells.example.ts`. No copy
 * means no upsells; any other failure loading it is a broken copy and is raised.
 */
function loadUpsellsConfig(): UpsellsConfig {
  try {
    // A deployment's own file that may not exist, so it cannot be a static import.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../../config/upsells') as { upsellsConfig?: UpsellsConfig };
    return mod.upsellsConfig ?? { upsells: {} };
  } catch (e) {
    const missing = (e as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND' && String((e as Error).message).includes('config/upsells');
    if (missing) return { upsells: {} };
    throw e;
  }
}

/**
 * Thin wrapper over the typed `config/*.ts` modules, resolved once. One getter per `config/*.ts`
 * file, added as each owning phase lands (payment, consent, ...).
 */
@Injectable()
export class ConfigService {
  readonly app: AppConfig;
  readonly funnel: typeof funnelSteps;
  readonly verification: VerificationConfig;
  readonly intake: IntakeConfig;
  readonly consent: ConsentConfig;
  readonly payment: PaymentConfig;
  readonly crossSells: CrossSellsConfig;
  readonly upsells: UpsellsConfig;
  readonly abandonment: AbandonmentConfig;
  readonly retention: RetentionConfig;

  constructor() {
    this.app = loadAppConfig(process.env);
    this.funnel = funnelSteps;
    this.verification = loadVerificationConfig(process.env);
    this.intake = loadIntakeConfig(process.env);
    this.consent = loadConsentConfig();
    this.payment = loadPaymentConfig(process.env);
    this.crossSells = crossSellsConfig;
    this.upsells = loadUpsellsConfig();
    this.abandonment = loadAbandonmentConfig(process.env);
    this.retention = loadRetentionConfig(process.env);
  }

  /** Direct-key reads by dotted path, with a fallback. Checkout needs only these two paths so far. */
  get(path: 'payment.currency' | 'payment.attempt_stale_after_seconds', fallback: string | number): string | number {
    if (path === 'payment.currency') return this.payment.currency ?? fallback;
    if (path === 'payment.attempt_stale_after_seconds') return this.payment.attemptStaleAfterSeconds ?? fallback;
    return fallback;
  }
}
