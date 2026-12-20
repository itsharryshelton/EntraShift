import { describe, expect, it } from 'vitest';
import {
  formatBytes,
  formatCount,
  formatDateTimeUtc,
  formatDateUtc,
  formatDuration,
  formatRelative,
  maskSecret,
  toPercent,
} from './format';
import { dayEndIso, dayStartIso, isEmailLike, isGuid, validateIntRange } from './validate';
import { filenameFromDisposition } from './download';

describe('format', () => {
  it('formats bytes with base-1024 units', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(4.5 * 1024 ** 3)).toBe('4.5 GB');
    expect(formatBytes(null)).toBe('—');
  });

  it('renders timestamps in UTC regardless of the local zone', () => {
    expect(formatDateTimeUtc('2026-07-09T14:32:05Z')).toBe('2026-07-09 14:32:05 UTC');
    expect(formatDateUtc('2026-07-09T23:59:59Z')).toBe('2026-07-09');
    expect(formatDateTimeUtc('not a date')).toBe('—');
  });

  it('formats relative times against an injected clock', () => {
    const now = Date.parse('2026-12-20T12:00:00Z');
    expect(formatRelative('2026-12-20T11:59:40Z', now)).toBe('just now');
    expect(formatRelative('2026-12-20T11:55:00Z', now)).toBe('5m ago');
    expect(formatRelative('2026-12-20T09:00:00Z', now)).toBe('3h ago');
    expect(formatRelative('2026-12-18T12:00:00Z', now)).toBe('2d ago');
    expect(formatRelative('2026-10-01T12:00:00Z', now)).toBe('2026-10-01');
    expect(formatRelative(new Date(now - 120_000), now)).toBe('2m ago');
    // Clock skew: a slightly-future timestamp is "just now", not negative.
    expect(formatRelative('2026-12-20T12:00:10Z', now)).toBe('just now');
  });

  it('formats durations', () => {
    expect(formatDuration(45)).toBe('45s');
    expect(formatDuration(725)).toBe('12m 05s');
    expect(formatDuration(4325)).toBe('1h 12m 05s');
    expect(formatDuration(null)).toBe('—');
    expect(formatDuration(-1)).toBe('—');
  });

  it('computes percentages only when the total is known', () => {
    expect(toPercent(50, 200)).toBe(25);
    expect(toPercent(250, 200)).toBe(100);
    expect(toPercent(5, null)).toBeNull();
    expect(toPercent(5, 0)).toBeNull();
    expect(toPercent(Number.NaN, 10)).toBeNull();
  });

  it('formats counts and masks secrets', () => {
    expect(formatCount(1242)).toBe('1,242');
    expect(maskSecret('abcdefgh1234')).toBe('••••••••1234');
    expect(maskSecret(null)).toBe('••••');
  });
});

describe('validate', () => {
  it('accepts only canonical GUIDs (regression: 36 dashes used to pass)', () => {
    expect(isGuid('72f988bf-86f1-41af-91ab-2d7cd011db47')).toBe(true);
    expect(isGuid(' 72F988BF-86F1-41AF-91AB-2D7CD011DB47 ')).toBe(true);
    expect(isGuid('-'.repeat(36))).toBe(false);
    expect(isGuid('72f988bf86f141af91ab2d7cd011db47aaaa')).toBe(false);
    expect(isGuid('72f988bf-86f1-41af-91ab-2d7cd011db4')).toBe(false);
  });

  it('checks email/UPN shape', () => {
    expect(isEmailLike('jane.doe@contoso.com')).toBe(true);
    expect(isEmailLike('jane@contoso')).toBe(false);
    expect(isEmailLike('jane doe@contoso.com')).toBe(false);
  });

  it('validates integer ranges', () => {
    expect(validateIntRange('5', 1, 10)).toBeNull();
    expect(validateIntRange('', 1, 10)).toMatch(/Enter a value/);
    expect(validateIntRange('2.5', 1, 10)).toMatch(/whole number/);
    expect(validateIntRange('25', 1, 20)).toMatch(/between 1 and 20/);
  });

  it('expands whole days to an inclusive UTC range', () => {
    expect(dayStartIso('2026-12-20')).toBe('2026-12-20T00:00:00.000Z');
    expect(dayEndIso('2026-12-20')).toBe('2026-12-20T23:59:59.999Z');
    expect(dayEndIso('20/12/2026')).toBeUndefined();
  });
});

describe('filenameFromDisposition', () => {
  it('reads quoted, bare and RFC 5987 filenames', () => {
    expect(filenameFromDisposition('attachment; filename="entrashift-audit.csv"')).toBe('entrashift-audit.csv');
    expect(filenameFromDisposition('attachment; filename=report.csv')).toBe('report.csv');
    expect(filenameFromDisposition("attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.csv")).toBe('résumé.csv');
  });
  it('strips path separators and returns null when absent', () => {
    expect(filenameFromDisposition('attachment; filename="../../etc/passwd"')).toBe('_.._etc_passwd');
    expect(filenameFromDisposition('attachment')).toBeNull();
    expect(filenameFromDisposition(null)).toBeNull();
  });
});
