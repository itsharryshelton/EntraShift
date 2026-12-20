/**
 * Focus the first invalid field after a failed submit. Screen readers read a
 * field's error (via aria-describedby) when focus reaches it, so this replaces
 * live-region error announcements (see Input).
 */
import { useCallback, useEffect, useState } from 'react';

const INVALID = '[aria-invalid="true"]';

/** Focus (and scroll to) the first `[aria-invalid="true"]` in `root`. Returns it, or null. */
export function focusFirstInvalid(root: ParentNode = document): HTMLElement | null {
  const el = root.querySelector<HTMLElement>(INVALID);
  if (!el) return null;
  el.focus();
  return el;
}

/**
 * Returns `request(root?)`: call it in a submit handler right after setting
 * the error state. Focus moves after React has rendered the new aria-invalid
 * attributes (an effect after the commit), not before.
 *
 *   const focusInvalid = useFocusFirstInvalid();
 *   const submit = () => { const errs = validate(); setErrors(errs); if (hasErrors) focusInvalid(formRef.current); };
 */
export function useFocusFirstInvalid(): (root?: ParentNode | null) => void {
  const [request, setRequest] = useState<{ root: ParentNode | null } | null>(null);

  useEffect(() => {
    if (request) focusFirstInvalid(request.root ?? document);
  }, [request]);

  // A new object per call, so repeated failed submits each move focus.
  return useCallback((root?: ParentNode | null) => setRequest({ root: root ?? null }), []);
}
