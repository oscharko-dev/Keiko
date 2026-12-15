import { describe, expect, it, vi } from "vitest";
import {
  costClassLabel,
  formatBytes,
  formatBytesPrecise,
  formatClockTime,
  formatCount,
  formatDate,
  formatDateValue,
  formatMediumDateTime,
  formatShortDateTime,
  formatDurationCompact,
  formatMs,
  formatTokens,
  outcomeLabel,
  runStatusLabel,
  toDateString,
  toSafeIsoString,
  verificationStatusLabel,
} from "./format";

describe("format presenters", () => {
  it("formats duration decimals using the selected locale without changing legacy presenters", () => {
    expect(formatMs(1812, "de")).toBe("1,8 s");
    expect(formatMs(1812, "en")).toBe("1.8 s");
    expect(formatMs(1812)).toBe("1.8 s");
    expect(formatMs(60000000, "de")).toBe("1000m 0s");
  });

  it.each([undefined, "en", "de"])(
    "carries rounded durations across unit boundaries in %s",
    (locale) => {
      expect(formatMs(999.49, locale)).toBe("999 ms");
      expect(formatMs(999.5, locale)).toBe(locale === "de" ? "1,0 s" : "1.0 s");
      expect(formatMs(59_949, locale)).toBe(locale === "de" ? "59,9 s" : "59.9 s");
      for (const ms of [59_950, 59_970, 59_999, 60_000]) {
        expect(formatMs(ms, locale)).toBe("1m 0s");
      }
      expect(formatMs(119_950, locale)).toBe("2m 0s");
    },
  );

  it.each([undefined, "en", "de"])("uses whole milliseconds in %s", (locale) => {
    expect(formatMs(12.3456, locale)).toBe("12 ms");
    expect(formatMs(12.5, locale)).toBe("13 ms");
  });

  it("reuses one decimal formatter for byte and duration rows", ({ onTestFinished }) => {
    const NumberFormat = Intl.NumberFormat;
    const construct = vi
      .spyOn(Intl, "NumberFormat")
      .mockImplementation(function (locales, options) {
        return new NumberFormat(locales, options);
      });
    onTestFinished(() => construct.mockRestore());
    expect(formatBytes(1536, "fr-CA")).toBe("1,5 KB");
    expect(formatMs(1812, "fr-CA")).toBe("1,8 s");
    expect(formatBytes(2560, "fr-CA")).toBe("2,5 KB");
    expect(formatMs(2812, "fr-CA")).toBe("2,8 s");
    expect(construct).toHaveBeenCalledTimes(1);
  });

  it("formats byte and token counts for compact UI badges", () => {
    expect(formatBytes(999)).toBe("999 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(2 * 1024 * 1024)).toBe("2.0 MB");
    expect(formatBytes(1024 ** 3)).toBe("1.0 GB");
    expect(formatBytes(5 * 1024 ** 3)).toBe("5.0 GB");
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(1550)).toBe("1.6k");
  });

  it("guards formatBytes against zero, negative and non-finite inputs", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(-5)).toBe("0 B");
    expect(formatBytes(Number.NaN)).toBe("0 B");
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("0 B");
  });

  it("uses the requested locale for decimal separators", () => {
    expect(formatBytes(1536, "de-DE")).toBe("1,5 KB");
    expect(formatBytes(1024 ** 3, "de-DE")).toBe("1,0 GB");
  });

  it("formats bytes with higher precision for file size chips", () => {
    // Two decimals below magnitude 10; one at or above.
    expect(formatBytesPrecise(1024)).toBe("1.00 KB");
    expect(formatBytesPrecise(1536)).toBe("1.50 KB");
    expect(formatBytesPrecise(11 * 1024)).toBe("11.0 KB");
    expect(formatBytesPrecise(18)).toBe("18 B");
    expect(formatBytesPrecise(1024 ** 3)).toBe("1.00 GB");
    expect(formatBytesPrecise(0)).toBe("0 B");
    expect(formatBytesPrecise(-5)).toBe("0 B");
    expect(formatBytesPrecise(Number.NaN)).toBe("0 B");
  });

  it("formats durations across millisecond, second and minute ranges", () => {
    expect(formatMs(999)).toBe("999 ms");
    expect(formatMs(12_345)).toBe("12.3 s");
    expect(formatMs(125_000)).toBe("2m 5s");
  });

  it("formats compact whole-second durations with zero-padded minutes", () => {
    expect(formatDurationCompact(0)).toBe("0s");
    expect(formatDurationCompact(-5)).toBe("0s");
    expect(formatDurationCompact(Number.NaN)).toBe("0s");
    expect(formatDurationCompact(999)).toBe("1s");
    expect(formatDurationCompact(30_000)).toBe("30s");
    expect(formatDurationCompact(59_999)).toBe("1m 00s");
    expect(formatDurationCompact(65_000)).toBe("1m 05s");
    expect(formatDurationCompact(90_000)).toBe("1m 30s");
  });

  it("maps enum-like backend status values to user-facing labels", () => {
    expect(costClassLabel("low")).toBe("Low cost");
    expect(costClassLabel("medium")).toBe("Medium cost");
    expect(costClassLabel("high")).toBe("High cost");
    expect(costClassLabel("unknown")).toBe("Unknown cost");

    expect(runStatusLabel("dry-run")).toBe("Dry run");
    expect(runStatusLabel("fix-applied")).toBe("Fix applied");
    expect(runStatusLabel("investigation-only")).toBe("Investigation only");

    expect(verificationStatusLabel("timed-out")).toBe("Timed out");
    expect(verificationStatusLabel("resource-exceeded")).toBe("Resource exceeded");
    expect(verificationStatusLabel("cancelled")).toBe("Cancelled");
  });

  it("derives local display dates and stable UTC date keys", () => {
    const value = Date.parse("2026-06-15T23:30:00Z");

    expect(formatDate(value, "en")).toContain("2026");
    expect(toDateString(value)).toBe("2026-06-15");
    expect(toDateString("2026-06-16T01:00:00+02:00")).toBe("2026-06-15");
  });

  it("writes the same moment in the UI language and keeps a value that is no date harmless", () => {
    const value = Date.parse("2026-03-03T09:41:00Z");
    expect(formatDate(value, "de")).not.toBe(formatDate(value, "en"));
    expect(formatMediumDateTime(value, "de")).toMatch(/2026/u);
    expect(formatCount(1234, "de")).toBe("1.234");
    expect(formatCount(1234, "en")).toBe("1,234");
    expect(formatDate("not a date", "en")).toBe("not a date");
    expect(formatClockTime(Number.NaN, "en")).toBe("");
    // An older record without a timestamp reaches the formatter as undefined at run time.
    expect(formatShortDateTime(undefined as unknown as number, "de")).toBe("");
  });

  it("returns undefined for a value that is no date, so the caller picks how it reads", () => {
    // Local noon is 3 March in every time zone.
    const value = new Date(2026, 2, 3, 12).getTime();
    expect(formatDateValue(value, "de", "date")).toBe("3. März 2026");
    expect(formatDateValue(value, "en", "date")).toBe("Mar 3, 2026");
    expect(formatDateValue(value, "de", "date-time")).toBe(formatDate(value, "de"));
    expect(formatDateValue(Number.NaN, "de", "date")).toBeUndefined();
    expect(formatDateValue("not a date", "en", "date-time")).toBeUndefined();
  });

  it("converts valid epoch-ms/ISO values to an ISO string and fails closed on invalid ones", () => {
    // F3/F4 — new Date(x).toISOString() THROWS RangeError on an Invalid Date; toSafeIsoString
    // must never do that regardless of how malformed the input is.
    expect(toSafeIsoString(Date.parse("2026-06-15T23:30:00Z"))).toBe("2026-06-15T23:30:00.000Z");
    expect(toSafeIsoString("2026-06-15T23:30:00Z")).toBe("2026-06-15T23:30:00.000Z");
    expect(toSafeIsoString(Number.NaN)).toBeUndefined();
    expect(toSafeIsoString("not-a-date")).toBeUndefined();
    expect(() => toSafeIsoString(Number.NaN)).not.toThrow();
    expect(() => toSafeIsoString("not-a-date")).not.toThrow();
  });

  it("maps known outcomes and keeps unknown outcomes readable", () => {
    expect(outcomeLabel("fix-proposed")).toBe("Fix proposed (dry-run)");
    expect(outcomeLabel("limit-exceeded")).toBe("Limit exceeded");
    expect(outcomeLabel("custom-outcome")).toBe("Custom-outcome");
  });
});
