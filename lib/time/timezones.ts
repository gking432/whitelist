export type TimezoneOption = Readonly<{ value: string; label: string }>;

// A common-zone fallback for runtimes without Intl.supportedValuesOf. These
// are choices, never inferred business settings or a replacement device default.
const commonTimezones = [
  "UTC", "Africa/Cairo", "Africa/Johannesburg", "Africa/Lagos", "America/Anchorage",
  "America/Argentina/Buenos_Aires", "America/Bogota", "America/Chicago", "America/Denver",
  "America/Halifax", "America/Los_Angeles", "America/Mexico_City", "America/New_York",
  "America/Phoenix", "America/Sao_Paulo", "America/St_Johns", "America/Toronto",
  "America/Vancouver", "Asia/Bangkok", "Asia/Dubai", "Asia/Hong_Kong", "Asia/Jakarta",
  "Asia/Jerusalem", "Asia/Karachi", "Asia/Kolkata", "Asia/Manila", "Asia/Seoul",
  "Asia/Shanghai", "Asia/Singapore", "Asia/Taipei", "Asia/Tokyo", "Australia/Adelaide",
  "Australia/Brisbane", "Australia/Darwin", "Australia/Perth", "Australia/Sydney",
  "Europe/Amsterdam", "Europe/Berlin", "Europe/Istanbul", "Europe/London", "Europe/Madrid",
  "Europe/Paris", "Europe/Rome", "Pacific/Auckland", "Pacific/Honolulu",
] as const;

/** Keep valid saved IANA identifiers and aliases exactly as the owner chose them. */
export function isValidTimezone(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 100 || !/^[A-Za-z][A-Za-z0-9._+-]*(?:\/[A-Za-z0-9._+-]+)*$/.test(value)) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: value }); return true; }
  catch { return false; }
}

/** A visible, editable suggestion only. Missing browser evidence stays empty. */
export function detectedBrowserTimezone(): string {
  try {
    const value = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return isValidTimezone(value) ? value : "";
  } catch { return ""; }
}

export function timezoneLabel(value: string): string {
  if (["UTC", "Etc/UTC", "Etc/UCT", "UCT", "Zulu", "Universal"].includes(value)) return `${value} — Coordinated Universal Time`;
  if (["GMT", "Etc/GMT", "Greenwich"].includes(value)) return `${value} — Greenwich Mean Time`;
  const parts = value.split("/").map(part => part.replaceAll("_", " "));
  return parts.length > 1 ? `${parts.at(-1)} — ${parts.slice(0, -1).join(" / ")}` : value;
}

/** The same source is reused by guest and authenticated onboarding controls. */
export function timezoneOptions(selectedValue = "", useSupportedValues = true): readonly TimezoneOption[] {
  let values: readonly string[] = commonTimezones;
  if (useSupportedValues) {
    try {
      const supported = Intl.supportedValuesOf("timeZone");
      if (supported.length) values = supported;
    } catch { /* Older runtimes retain the validated common-zone choices. */ }
  }
  const choices = new Set([...values, "UTC"].filter(isValidTimezone));
  if (isValidTimezone(selectedValue)) choices.add(selectedValue);
  return [...choices].map(value => ({ value, label: timezoneLabel(value) }))
    .sort((a, b) => a.label < b.label ? -1 : a.label > b.label ? 1 : 0);
}
