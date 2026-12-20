/**
 * CSV parse / serialise + the bulk-import validator (SoW Phase 2).
 *
 * Import format:
 *   SourceEmail,TargetEmail,MigrateExchange,MigrateOneDrive,AutoCreateTarget
 *   userA@source.com,userA@dest.com,true,true,false
 *   userB@source.com,,true,false,true
 *
 * Validation on upload (before any job is queued):
 *  - malformed rows rejected with line-level errors,
 *  - duplicate source addresses flagged,
 *  - unresolvable target addresses flagged (no TargetEmail AND AutoCreateTarget=false).
 */

import type { CsvImportRejection } from '@shared/contracts';

/* ------------------------------------------------------------------ *
 * Generic RFC-4180-ish parser / serialiser (used by exports too).
 * ------------------------------------------------------------------ */

/** One parsed CSV record with where it came from in the file. */
export interface CsvRecord {
  cells: string[];
  /** 1-based physical line the record starts on (blank lines and quoted newlines counted). */
  line: number;
  /** The record's original text, without its line ending. */
  raw: string;
}

/** Parse CSV text into rows of string cells. Handles quoted fields, escaped quotes, CRLF. */
export function parseCsv(text: string): string[][] {
  return parseCsvRecords(text).map((r) => r.cells);
}

/** Like parseCsv, but keeps each record's starting line number and original text. */
export function parseCsvRecords(text: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let line = 1; // physical line of the cursor
  let startLine = 1; // line the current record started on
  let startIdx = 0; // index the current record started at
  // Strip a UTF-8 BOM if present.
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (c === '\n' || (c === '\r' && text[i + 1] !== '\n')) line++;
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      const end = i;
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      records.push({ cells: row, line: startLine, raw: text.slice(startIdx, end) });
      line++;
      row = [];
      field = '';
      startLine = line;
      startIdx = i + 1;
    } else {
      field += c;
    }
  }
  // Final field/row if the file doesn't end with a newline.
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    records.push({ cells: row, line: startLine, raw: text.slice(startIdx) });
  }
  return records;
}

/** Leading characters a spreadsheet treats as the start of a formula (CSV/formula injection). */
const FORMULA_TRIGGER = /^[=+\-@\t\r]/;

/**
 * Serialise a header + rows into CSV text (quotes cells that need it). CRLF line endings.
 *
 * STRING cells that start with a formula trigger (`= + - @`, tab, CR) are neutralised with a
 * leading apostrophe so a hostile value (e.g. a source address `=HYPERLINK(...)@x.com` or a Graph
 * display name) cannot execute as a formula when an engineer opens an export in Excel. Numbers
 * are written as-is.
 */
export function serializeCsv(headers: string[], rows: Array<Array<string | number | boolean | null | undefined>>): string {
  const esc = (v: string | number | boolean | null | undefined): string => {
    let s = v === null || v === undefined ? '' : String(v);
    if (typeof v === 'string' && FORMULA_TRIGGER.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [headers.map(esc).join(','), ...rows.map((r) => r.map(esc).join(','))];
  return lines.join('\r\n') + '\r\n';
}

/* ------------------------------------------------------------------ *
 * Import validator.
 * ------------------------------------------------------------------ */

export interface CsvImportRow {
  sourceEmail: string;
  targetEmail: string | null;
  migrateExchange: boolean;
  migrateOneDrive: boolean;
  autoCreateTarget: boolean;
}

export interface CsvImportResult {
  accepted: CsvImportRow[];
  rejected: CsvImportRejection[];
}

/** Longest `raw` echoed back per rejected row (keeps the response bounded for junk input). */
export const MAX_RAW_ECHO = 500;

function clip(raw: string): string {
  return raw.length > MAX_RAW_ECHO ? `${raw.slice(0, MAX_RAW_ECHO)}…` : raw;
}

const EXPECTED_HEADERS = ['SourceEmail', 'TargetEmail', 'MigrateExchange', 'MigrateOneDrive', 'AutoCreateTarget'];
// Pragmatic email shape check — full RFC 5322 is not the goal; catching obvious typos is.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseBool(raw: string): boolean | null {
  const v = raw.trim().toLowerCase();
  if (['true', '1', 'yes', 'y'].includes(v)) return true;
  if (['false', '0', 'no', 'n', ''].includes(v)) return false;
  return null;
}

/**
 * Validate a bulk-import CSV. `existingSourceEmails` lets the caller flag rows that duplicate
 * addresses already in the migration queue (case-insensitive).
 */
export function validateImportCsv(text: string, opts: { existingSourceEmails?: string[] } = {}): CsvImportResult {
  const accepted: CsvImportRow[] = [];
  const rejected: CsvImportRejection[] = [];
  const seen = new Set<string>((opts.existingSourceEmails ?? []).map((e) => e.toLowerCase()));

  const rows = parseCsvRecords(text).filter((r) => r.cells.some((c) => c.trim() !== '')); // drop blank lines
  if (rows.length === 0) return { accepted, rejected: [{ line: 1, reason: 'File is empty', raw: '' }] };

  // Header check (case-insensitive, order-sensitive to keep the mapping unambiguous).
  const headerRow = rows[0]!;
  const header = headerRow.cells.map((h) => h.trim());
  const headerOk =
    header.length >= EXPECTED_HEADERS.length &&
    EXPECTED_HEADERS.every((h, i) => header[i]?.toLowerCase() === h.toLowerCase());
  if (!headerOk) {
    return {
      accepted,
      rejected: [{ line: headerRow.line, reason: `Header must be: ${EXPECTED_HEADERS.join(',')}`, raw: clip(headerRow.raw) }],
    };
  }

  for (let i = 1; i < rows.length; i++) {
    const { cells: cols, line, raw } = rows[i]!;
    const reject = (reason: string) => rejected.push({ line, reason, raw: clip(raw) });
    if (cols.length < EXPECTED_HEADERS.length) {
      reject(`Expected ${EXPECTED_HEADERS.length} columns, got ${cols.length}`);
      continue;
    }

    const sourceEmail = (cols[0] ?? '').trim();
    const targetEmailRaw = (cols[1] ?? '').trim();
    const migrateExchange = parseBool(cols[2] ?? '');
    const migrateOneDrive = parseBool(cols[3] ?? '');
    const autoCreateTarget = parseBool(cols[4] ?? '');

    if (!sourceEmail) {
      reject('SourceEmail is required');
      continue;
    }
    if (!EMAIL_RE.test(sourceEmail)) {
      reject(`Malformed SourceEmail: ${sourceEmail}`);
      continue;
    }
    if (migrateExchange === null || migrateOneDrive === null || autoCreateTarget === null) {
      reject('MigrateExchange/MigrateOneDrive/AutoCreateTarget must be true or false');
      continue;
    }
    if (targetEmailRaw && !EMAIL_RE.test(targetEmailRaw)) {
      reject(`Malformed TargetEmail: ${targetEmailRaw}`);
      continue;
    }
    if (!migrateExchange && !migrateOneDrive) {
      reject('At least one workload (Exchange or OneDrive) must be selected');
      continue;
    }
    // Unresolvable target: no explicit target AND not auto-creating one.
    if (!targetEmailRaw && !autoCreateTarget) {
      reject('Unresolvable target: provide TargetEmail or set AutoCreateTarget=true');
      continue;
    }
    const key = sourceEmail.toLowerCase();
    if (seen.has(key)) {
      reject(`Duplicate SourceEmail: ${sourceEmail}`);
      continue;
    }
    seen.add(key);

    accepted.push({
      sourceEmail,
      targetEmail: targetEmailRaw || null,
      migrateExchange,
      migrateOneDrive,
      autoCreateTarget,
    });
  }

  return { accepted, rejected };
}
