/** The `?` help dialog listing every keyboard shortcut. Built on the shared Modal. */
import { Fragment } from 'react';
import { Modal } from '../components/Modal';
import { NAV_ITEMS } from './nav';

export function ShortcutsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Keyboard shortcuts"
      description="Shortcuts work anywhere except while you are typing in a field."
    >
      <div className="shortcuts">
        <section aria-labelledby="shortcuts-general">
          <h3 className="shortcuts__heading" id="shortcuts-general">
            General
          </h3>
          <dl className="shortcuts__list">
            <dt>
              <kbd>?</kbd>
            </dt>
            <dd>Show this list</dd>
            <dt>
              <kbd>/</kbd>
            </dt>
            <dd>Search this page (where it has a search field)</dd>
            <dt>
              <kbd>Esc</kbd>
            </dt>
            <dd>Close a dialog or the navigation menu</dd>
          </dl>
        </section>
        <section aria-labelledby="shortcuts-goto">
          <h3 className="shortcuts__heading" id="shortcuts-goto">
            Go to
          </h3>
          <dl className="shortcuts__list">
            {NAV_ITEMS.map((item) => (
              <Fragment key={item.to}>
                <dt>
                  <kbd>g</kbd> <span className="shortcuts__then">then</span> <kbd>{item.key}</kbd>
                </dt>
                <dd>{item.label}</dd>
              </Fragment>
            ))}
          </dl>
        </section>
      </div>
    </Modal>
  );
}
