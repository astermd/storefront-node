/**
 * One configured consent control
 * (`[26.3]`, `[26.8]`).
 *
 * `links` duplicates the hrefs already inside `html` on purpose: a deploy-time check that every
 * legal document resolves (`[26.9]`) needs them as data, and parsing them back out of markup would
 * break the moment someone writes an href with single quotes.
 *
 * `emrField` names the opportunity field the answer is stored in on the AsterMD platform
 * (`marketing_consent` or `communication_consent`), or null for a consent that stays local
 * (`LeadConsentSync`). It routes the answer and is not part of the copy, so it does not enter the
 * version hash.
 */
export class ConsentDefinition {
  constructor(
    public readonly key: string,
    public readonly label: string,
    public readonly html: string,
    public readonly blocking: boolean,
    public readonly links: string[],
    public readonly emrField: string | null = null,
  ) {}
}
