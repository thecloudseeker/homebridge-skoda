/** Shortens a VIN to its last four characters for logs, e.g. `…9999`. */
export function maskVin(vin: string): string {
  return `…${vin.slice(-4)}`;
}

/** Secrets shorter than this (the S-PIN) are only replaced where they stand alone. */
const SHORT_SECRET_LENGTH = 8;

/**
 * Replaces the given secrets (API keys, S-PIN, full VIN) in a log message. A short secret is only
 * replaced where it stands alone, so a four-digit S-PIN such as `2026` does not cut the year out of
 * a date or a timestamp.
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
    result = result.replace(
      new RegExp(`(?<![\\w:-])${escaped}(?![\\w:-])`, "g"),
      "***",
    );
  }
  return result;
}
