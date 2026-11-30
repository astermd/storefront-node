import { createHash } from 'node:crypto';
import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '../support/config';
import { ConsentDefinition } from './consent-definition';
import { ConsentRecord } from './consent-record';

export interface ConsentConfigRow {
  key?: unknown;
  label?: unknown;
  html?: unknown;
  blocking?: unknown;
  links?: unknown;
  emr_field?: unknown;
}

export interface ConsentConfig {
  consents?: ConsentConfigRow[];
}

/**
 * The consent set a deployment shows at
 * checkout (§26).
 *
 * Consent is an explicit affirmative action (`[26.2]`): nothing here has a default of "granted",
 * and the template renders every control unchecked. A consent absent from the submitted body is a
 * decline, recorded as `false` rather than omitted — `[26.10]`.
 *
 * The version is a hash of the copy itself (`[26.7]`). A number someone has to remember to bump is
 * a number that will not get bumped; a hash makes editing a comma a new version automatically.
 */
@Injectable()
export class Consents {
  /**
   * The opportunity fields the sales API stores consent in. It has no SMS-only field:
   * `marketing_consent` covers promotional email and SMS, `communication_consent` operational and
   * care messages.
   */
  static readonly EMR_FIELDS: readonly string[] = ['marketing_consent', 'communication_consent'];

  private readonly definitionsList: ConsentDefinition[];
  private readonly versionHash: string;
  private readonly clock: () => string;

  constructor(config: ConfigService, @Optional() clock?: () => string) {
    this.definitionsList = Consents.parse(config.consent?.consents ?? []);
    this.versionHash = Consents.hash(this.definitionsList);
    this.clock = clock ?? (() => new Date().toISOString());
  }

  /** Builds a reduced set directly from already-resolved definitions, bypassing the config-reading constructor — see `except()`. */
  private static withDefinitions(definitions: ConsentDefinition[], clock: () => string): Consents {
    const reduced: Consents = Object.create(Consents.prototype) as Consents;
    Object.assign(reduced, { definitionsList: definitions, versionHash: Consents.hash(definitions), clock });
    return reduced;
  }

  private static parse(rows: ConsentConfigRow[]): ConsentDefinition[] {
    const definitions: ConsentDefinition[] = [];

    for (const row of rows) {
      const key = typeof row.key === 'string' ? row.key.trim() : '';
      if (key === '') continue;

      const links: string[] = [];
      if (Array.isArray(row.links)) {
        for (const link of row.links) {
          if (typeof link === 'string' && link !== '') links.push(link);
        }
      }

      // Refused loudly rather than dropped: a misspelt field would otherwise send nothing, and the
      // platform would go on holding whatever it held before while every order looked recorded.
      const emrField = row.emr_field ?? null;
      if (emrField !== null && (typeof emrField !== 'string' || !Consents.EMR_FIELDS.includes(emrField))) {
        throw new Error(`config/consent.ts: consent "${key}" has emr_field ${JSON.stringify(emrField)}; expected one of ${Consents.EMR_FIELDS.join(', ')}, or none.`);
      }

      definitions.push(
        new ConsentDefinition(
          key,
          typeof row.label === 'string' ? row.label : key,
          typeof row.html === 'string' ? row.html : '',
          row.blocking === true,
          links,
          emrField,
        ),
      );
    }

    return definitions;
  }

  definitions(): ConsentDefinition[] {
    return this.definitionsList;
  }

  version(): string {
    return this.versionHash;
  }

  /** The same set minus consents an intake form already collected (`[26.11]`). */
  except(keys: string[]): Consents {
    const remaining = this.definitionsList.filter((d) => !keys.includes(d.key));
    return Consents.withDefinitions(remaining, this.clock);
  }

  /**
   * Turns a submitted body into one record per configured consent, and names the blocking ones
   * that were not granted.
   */
  record(checked: Record<string, unknown>): { records: ConsentRecord[]; missing: string[] } {
    const at = this.clock();
    const records: ConsentRecord[] = [];
    const missing: string[] = [];

    for (const definition of this.definitionsList) {
      const raw = checked[definition.key];
      const granted = raw !== undefined && !['', '0', 'false', 'off'].includes(String(raw));

      if (definition.blocking && !granted) {
        missing.push(definition.key);
      }

      records.push(new ConsentRecord(definition.key, granted, this.versionHash, definition.html, at));
    }

    return { records, missing };
  }

  /**
   * The opportunity fields these records set: one boolean per record whose consent names an
   * `emr_field`, a decline included as `false` so a box left unticked clears a grant made on an
   * earlier journey.
   */
  leadFields(records: ConsentRecord[]): Record<string, boolean> {
    const fieldOf = new Map<string, string>();
    for (const definition of this.definitionsList) {
      if (definition.emrField !== null) fieldOf.set(definition.key, definition.emrField);
    }

    const fields: Record<string, boolean> = {};
    for (const record of records) {
      const field = fieldOf.get(record.key);
      // Two consents mapped to one field grant it if either does.
      if (field !== undefined) fields[field] = (fields[field] ?? false) || record.granted;
    }

    return fields;
  }

  private static hash(definitions: ConsentDefinition[]): string {
    let material = '';
    for (const definition of definitions) {
      material += `${definition.key}\0${definition.html}\0${definition.blocking ? '1' : '0'}\n`;
    }
    return createHash('sha256').update(material).digest('hex').slice(0, 16);
  }
}
