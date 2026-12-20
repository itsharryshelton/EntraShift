/**
 * Bulk CSV import dialog with a line-level validation error table.
 *
 *  - File chooser: the native file input is hidden behind a secondary
 *    "Choose file…" button, with the chosen file's name and size beside it.
 *    The file is read with `file.text()` into the editable textarea.
 *  - The textarea grows with its content (`field-sizing: content`) between a
 *    minimum and maximum height (see UserDiscovery.css).
 *  - Failures stay inside the dialog: an empty/oversized CSV is a field error
 *    on the textarea (focused), and file or request failures go to the
 *    Modal's error slot. Partial imports show the rejected rows here, so no
 *    toast is raised behind the dialog.
 */
import { useRef, useState } from 'react';
import { Upload, FileWarning, CheckCircle2, FileText, FolderOpen } from 'lucide-react';
import { Banner, Badge, Button, DataGrid, Icon, Modal, useToast, type Column } from '../../components';
import { migrationUsers as usersApi, describeError, type ImportResult } from '../../lib/api';
import { formatBytes } from '../../lib/format';

export const CSV_TEMPLATE =
  'SourceEmail,TargetEmail,MigrateExchange,MigrateOneDrive,AutoCreateTarget\n' +
  'userA@source.com,userA@dest.com,true,true,false\n' +
  'userB@source.com,,true,false,true';

/** The Worker refuses CSV bodies over 1 MB (and more than 1000 rows). */
export const MAX_CSV_BYTES = 1024 * 1024;

const TEXTAREA_ID = 'csv-import-text';
const FIELD_ERROR_ID = 'csv-import-error';

export function CsvImportModal({
  onClose,
  onImported,
  onDone,
}: {
  onClose: () => void;
  /** Some rows were accepted (refresh the queue count). */
  onImported: () => void;
  /** Everything was accepted (close the dialog). */
  onDone: () => void;
}) {
  const toast = useToast();
  const fileInput = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  /** Bumped per chosen file so a slow read never overwrites a newer choice. */
  const readSeq = useRef(0);
  const [csv, setCsv] = useState('');
  const [file, setFile] = useState<{ name: string; size: number } | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const onFile = async (chosen: File) => {
    const seq = ++readSeq.current;
    setError(null);
    setFieldError(null);
    if (chosen.size > MAX_CSV_BYTES) {
      setFile(null);
      setError(
        `${chosen.name} is ${formatBytes(chosen.size)}. Split it into files under 1 MB and import them one at a time.`,
      );
      return;
    }
    try {
      const text = await chosen.text();
      if (seq !== readSeq.current) return;
      setCsv(text);
      setFile({ name: chosen.name, size: chosen.size });
      setResult(null);
    } catch {
      if (seq !== readSeq.current) return;
      setFile(null);
      setError(`${chosen.name} could not be read. Check that it is a text CSV file.`);
    }
  };

  const failField = (message: string) => {
    setFieldError(message);
    textarea.current?.focus();
  };

  const submit = async () => {
    if (submitting) return;
    if (!csv.trim()) {
      failField('Paste CSV content or choose a file first.');
      return;
    }
    if (new Blob([csv]).size > MAX_CSV_BYTES) {
      failField('The CSV is larger than 1 MB. Split it into smaller imports.');
      return;
    }
    setSubmitting(true);
    setResult(null);
    setError(null);
    try {
      const res = await usersApi.importCsv(csv);
      setResult(res);
      if (res.accepted > 0) onImported();
      if (res.rejected.length === 0) {
        toast.success(`${res.accepted} row${res.accepted === 1 ? '' : 's'} imported to the migration queue.`);
        onDone();
      }
    } catch (e) {
      setError(describeError(e, 'The import failed. Nothing was queued.'));
    } finally {
      setSubmitting(false);
    }
  };

  const rejectCols: Column<ImportResult['rejected'][number]>[] = [
    {
      key: 'line',
      header: 'Line',
      width: '72px',
      align: 'end',
      sortValue: (r) => r.line,
      cell: (r) => r.line,
    },
    { key: 'reason', header: 'Reason', cell: (r) => r.reason },
    { key: 'raw', header: 'Row', mono: true, cell: (r) => r.raw || '—' },
  ];

  return (
    <Modal
      open
      onClose={onClose}
      dismissable={!submitting}
      wide
      title="Bulk CSV import"
      onSubmit={() => void submit()}
      error={error}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={submitting}>
            Close
          </Button>
          <Button
            type="submit"
            variant="primary"
            leftIcon={Upload}
            loading={submitting}
            loadingLabel="Validating…"
          >
            Validate & import
          </Button>
        </>
      }
    >
      <Banner tone="info" title="Expected columns">
        <span className="mono text-xs">
          SourceEmail, TargetEmail, MigrateExchange, MigrateOneDrive, AutoCreateTarget
        </span>{' '}
        — malformed rows, duplicate source addresses and unresolvable targets are
        rejected with line numbers. Valid rows are queued even when others fail.
      </Banner>

      <div className="ud-import">
        <div className="ud-file">
          <input
            ref={fileInput}
            type="file"
            accept=".csv,text/csv"
            hidden
            data-testid="csv-file-input"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void onFile(f);
              e.target.value = ''; // allow re-choosing the same file after editing it
            }}
          />
          <Button
            variant="secondary"
            size="sm"
            leftIcon={FolderOpen}
            onClick={() => fileInput.current?.click()}
            disabled={submitting}
          >
            Choose file…
          </Button>
          <span className="ud-file__name" aria-live="polite">
            {file ? (
              <>
                <Icon icon={FileText} size={16} />
                <span className="ud-file__label">{file.name}</span>
                <span className="muted tabular-nums">· {formatBytes(file.size)}</span>
              </>
            ) : (
              <span className="muted">No file chosen. Up to 1 MB and 1,000 rows.</span>
            )}
          </span>
          <Button variant="ghost" size="sm" onClick={() => setCsv(CSV_TEMPLATE)} disabled={submitting}>
            Insert sample
          </Button>
        </div>

        <div className="field">
          <label className="field__label" htmlFor={TEXTAREA_ID}>
            CSV content
          </label>
          <textarea
            ref={textarea}
            id={TEXTAREA_ID}
            data-autofocus
            className="input mono ud-csv"
            value={csv}
            onChange={(e) => {
              setCsv(e.target.value);
              setFieldError(null);
            }}
            placeholder={CSV_TEMPLATE}
            spellCheck={false}
            aria-invalid={Boolean(fieldError)}
            aria-describedby={fieldError ? FIELD_ERROR_ID : undefined}
          />
          {fieldError && (
            <span className="field__error" id={FIELD_ERROR_ID}>
              {fieldError}
            </span>
          )}
        </div>
      </div>

      <div aria-live="polite">
        {result && (
          <div className="ud-import__result">
            <div className="row gap-3">
              <Badge variant={result.accepted ? 'success' : 'neutral'} icon={CheckCircle2}>
                {result.accepted} accepted
              </Badge>
              <Badge variant={result.rejected.length ? 'error' : 'neutral'} icon={FileWarning}>
                {result.rejected.length} rejected
              </Badge>
            </div>
            {result.rejected.length > 0 && (
              <>
                <p className="text-sm muted">
                  Fix the flagged lines and import them again. Accepted rows are already in the queue.
                </p>
                <DataGrid
                  columns={rejectCols}
                  rows={result.rejected}
                  rowKey={(r, i) => `${r.line}-${i}`}
                  caption="Rejected CSV rows"
                  defaultSort={{ key: 'line', dir: 'asc' }}
                />
              </>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
