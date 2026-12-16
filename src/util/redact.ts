/** Shortens a VIN to its last four characters for logs, e.g. `…9999`. */
export function maskVin(vin: string): string {
  return `…${vin.slice(-4)}`;
}

/** Secrets shorter than this (the S-PIN) are only replaced where they stand alone. */
const SHORT_SECRET_LENGTH = 8;

/**
 * What follows the year in a timestamp the plugin logs. All of them come from
 * `Date.toISOString()`, e.g. `2026-12-20T10:20:26.000Z`; the milliseconds are optional for API
 * timestamps.
 */
const AFTER_ISO_YEAR = String.raw`-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z`;

/**
 * Replaces the given secrets (API keys, S-PIN, full VIN) in a log message.
 *
 * Long secrets are replaced wherever they occur. A short secret, the four-digit S-PIN, would also
 * match unrelated numbers, so it is replaced wherever no letter or digit touches it: alone, in
 * quotes, or next to punctuation as in `spin:1234` or `1:1234`. The one exception is the year of
 * an ISO timestamp, so an S-PIN such as `2026` does not hide dates. Only lookarounds decide this;
 * nothing else in the pattern consumes characters, so no other match can swallow part of the
 * secret.
 */
export function redact(
  message: string,
  secrets: readonly (string | undefined)[],
): string {
  let result = message;
  for (const secret of secrets) {
    if (!secret || secret.length < 4) {
      continue;
    }
    if (secret.length >= SHORT_SECRET_LENGTH) {
      result = result.split(secret).join("***");
      continue;
    }
    const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(
      `(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])(?!${AFTER_ISO_YEAR})`,
      "g",
    );
    result = result.replace(pattern, "***");
  }
  return result;
}
