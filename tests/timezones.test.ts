import assert from "node:assert/strict";
import test from "node:test";
import { detectedBrowserTimezone, isValidTimezone, timezoneLabel, timezoneOptions } from "../lib/time/timezones.ts";

test("timezone choices retain exact valid saved aliases and UTC without accepting free text or offsets", () => {
  for (const value of ["America/Chicago", "US/Eastern", "Etc/UTC", "UTC"]) {
    assert.equal(isValidTimezone(value), true);
    assert.equal(timezoneOptions(value).filter(option => option.value === value).length, 1);
  }
  for (const value of ["", "Central time", "Invalid/BrowserFixture", "+02:00", " America/Chicago", "America/Chicago\n", null]) {
    assert.equal(isValidTimezone(value), false);
  }
  assert.equal(timezoneLabel("America/Argentina/Buenos_Aires"), "Buenos Aires — America / Argentina");
  assert.match(timezoneLabel("UTC"), /Coordinated Universal Time/);
});

test("one supported Intl catalog supplies choices while saved legacy identifiers remain separate", context => {
  context.mock.method(Intl, "supportedValuesOf", () => ["Europe/London", "America/New_York", "Europe/London"]);
  const choices = timezoneOptions("US/Eastern");
  assert.deepEqual(new Set(choices.map(option => option.value)), new Set(["Europe/London", "America/New_York", "UTC", "US/Eastern"]));
  assert.equal(choices.filter(option => option.value === "Europe/London").length, 1);
  assert.ok(choices.some(option => option.value === "America/New_York" && option.label === "New York — America"));
  assert.ok(!choices.some(option => option.value === "America/Chicago"), "A supported runtime uses its catalog, rather than merging an invented catalog.");
});

test("missing or broken supported-values capability uses valid common choices and the exact saved timezone", context => {
  context.mock.method(Intl, "supportedValuesOf", () => { throw new TypeError("Unsupported capability"); });
  const choices = timezoneOptions("Asia/Kathmandu");
  assert.ok(choices.some(option => option.value === "America/Chicago"));
  assert.ok(choices.some(option => option.value === "Asia/Kathmandu"));
  assert.ok(choices.every(option => isValidTimezone(option.value)));
  assert.ok(!timezoneOptions("Invalid/BrowserFixture").some(option => option.value === "Invalid/BrowserFixture"));
  assert.deepEqual(choices, timezoneOptions("Asia/Kathmandu", false), "SSR and the first browser render use the same explicit fallback.");
});

test("browser detection preserves a valid exact value, and unavailable or invalid evidence stays empty", context => {
  const DateTimeFormat = Intl.DateTimeFormat;
  let detected: unknown = "US/Eastern", unavailable = false;
  context.mock.method(Intl, "DateTimeFormat", function(locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
    if (options?.timeZone) return new DateTimeFormat(locales, options);
    if (unavailable) throw new Error("No browser timezone available");
    return { resolvedOptions: () => ({ timeZone: detected }) } as Intl.DateTimeFormat;
  });
  assert.equal(detectedBrowserTimezone(), "US/Eastern");
  detected = "UTC"; assert.equal(detectedBrowserTimezone(), "UTC");
  detected = "Invalid/BrowserFixture"; assert.equal(detectedBrowserTimezone(), "");
  detected = undefined; assert.equal(detectedBrowserTimezone(), "");
  unavailable = true; assert.equal(detectedBrowserTimezone(), "", "Failure must not silently choose UTC or the server's timezone.");
});
