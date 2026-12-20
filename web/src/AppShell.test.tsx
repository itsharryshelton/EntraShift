/**
 * Shell behaviour: route titles + focus, sidebar collapse persistence, the
 * drawer's modality, and global keyboard shortcuts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { AppShell, buildLabel } from './AppShell';
import { SIDEBAR_STORAGE_KEY } from './shell/sidebarPrefs';
import { navLabelFor } from './shell/nav';
import { composeTitle } from './lib/documentTitle';
import { resetThemeForTests } from './lib/theme';

vi.mock('./lib/session', () => ({
  useSession: () => ({
    state: { status: 'authenticated', me: { displayName: 'Ada Lovelace', upn: 'ada@contoso.com' } },
    reload: vi.fn(),
  }),
}));

vi.mock('./lib/api', async (orig) => ({
  ...(await orig<typeof import('./lib/api')>()),
  getAppInfo: vi.fn(async () => ({ projectName: 'Contoso', product: 'EntraShift' })),
  signOut: vi.fn(async () => undefined),
}));

/** Route stub with a way to change only the query string. */
function Page({ name }: { name: string }) {
  const navigate = useNavigate();
  return (
    <div>
      <h1>{name}</h1>
      <button type="button" onClick={() => navigate('?view=failed')}>
        Filter
      </button>
      <input aria-label="Notes" />
      <input type="search" aria-label="Search users" />
    </div>
  );
}

function renderShell(route = '/') {
  return render(
    <MemoryRouter initialEntries={[route]}>
      <Routes>
        <Route element={<AppShell />}>
          <Route index element={<Page name="Dashboard" />} />
          <Route path="/monitor" element={<Page name="Migration Monitor" />} />
          <Route path="/reports" element={<Page name="Reports" />} />
          <Route path="/settings" element={<Page name="Settings" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

/** matchMedia that reports drawer width (max-width: 1023px) when `drawer` is true. */
function mockViewport({ drawer }: { drawer: boolean }) {
  window.matchMedia = ((query: string) => ({
    matches: drawer && query.includes('max-width: 1023px'),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

const originalMatchMedia = window.matchMedia;
const main = () => document.getElementById('main')!;

beforeEach(() => {
  localStorage.clear();
  resetThemeForTests();
  mockViewport({ drawer: false });
});
afterEach(() => {
  window.matchMedia = originalMatchMedia;
  resetThemeForTests();
  localStorage.clear();
});

describe('page titles', () => {
  it('derives the label from the nav, including nested paths', () => {
    expect(navLabelFor('/')).toBe('Dashboard');
    expect(navLabelFor('/monitor')).toBe('Migration Monitor');
    expect(navLabelFor('/monitor/')).toBe('Migration Monitor');
    expect(navLabelFor('/reports/abc')).toBe('Reports');
    expect(navLabelFor('/nope')).toBeNull();
  });

  it('composes "<page> · <project> · EntraShift", dropping parts that add nothing', () => {
    expect(composeTitle('Reports', 'Contoso', 'EntraShift')).toBe('Reports · Contoso · EntraShift');
    expect(composeTitle('Reports', 'EntraShift', 'EntraShift')).toBe('Reports · EntraShift');
    expect(composeTitle(null, 'Contoso', 'EntraShift')).toBe('Contoso · EntraShift');
  });

  it('sets the tab title on route change, keeping the project name once it loads', async () => {
    const user = userEvent.setup();
    renderShell('/');
    await waitFor(() => expect(document.title).toBe('Dashboard · Contoso · EntraShift'));
    await user.click(screen.getByRole('link', { name: 'Reports' }));
    expect(document.title).toBe('Reports · Contoso · EntraShift');
  });
});

describe('route focus', () => {
  it('does not steal focus on first load', () => {
    renderShell('/');
    expect(main()).not.toHaveFocus();
  });

  it('moves focus to #main when the pathname changes', async () => {
    const user = userEvent.setup();
    renderShell('/');
    await user.click(screen.getByRole('link', { name: 'Reports' }));
    expect(screen.getByRole('heading', { name: 'Reports' })).toBeInTheDocument();
    expect(main()).toHaveFocus();
  });

  it('leaves focus alone when only the query string changes', async () => {
    const user = userEvent.setup();
    renderShell('/monitor');
    const filter = screen.getByRole('button', { name: 'Filter' });
    await user.click(filter);
    expect(filter).toHaveFocus();
  });
});

describe('sidebar', () => {
  it('groups the workflow as a numbered list', () => {
    renderShell('/');
    const migrate = screen.getByRole('list', { name: 'Migrate' });
    expect(migrate.tagName).toBe('OL');
    expect(migrate.querySelectorAll('li')).toHaveLength(4);
    expect(screen.getByRole('list', { name: 'Review' })).toBeInTheDocument();
  });

  it('persists the user collapse across reloads', async () => {
    const user = userEvent.setup();
    const { container, unmount } = renderShell('/');
    expect(container.querySelector('.app-shell--rail')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Collapse sidebar' }));
    expect(localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe('collapsed');
    expect(container.querySelector('.app-shell--rail')).not.toBeNull();
    // Rail links keep their accessible names (the label becomes the tooltip).
    expect(screen.getByRole('link', { name: 'Migration Monitor' })).toBeInTheDocument();
    unmount();

    const again = renderShell('/');
    expect(again.container.querySelector('.app-shell--rail')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Expand sidebar' }));
    expect(localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBeNull();
    expect(again.container.querySelector('.app-shell--rail')).toBeNull();
  });

  it('is a modal dialog in drawer mode: rest of the shell inert, focus on the first link, Esc restores', async () => {
    mockViewport({ drawer: true });
    const user = userEvent.setup();
    const { container } = renderShell('/');
    const toggle = screen.getByRole('button', { name: 'Open navigation' });
    expect(screen.queryByRole('dialog')).toBeNull();

    await user.click(toggle);
    const drawer = screen.getByRole('dialog', { name: 'Navigation' });
    expect(drawer).toHaveAttribute('aria-modal', 'true');
    expect(container.querySelector('.main-col')).toHaveAttribute('inert');
    expect(screen.getByRole('link', { name: 'Dashboard' })).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(container.querySelector('.main-col')).not.toHaveAttribute('inert');
    expect(toggle).toHaveFocus();
  });

  it('never applies the rail in drawer mode, even when collapsed', () => {
    localStorage.setItem(SIDEBAR_STORAGE_KEY, 'collapsed');
    mockViewport({ drawer: true });
    const { container } = renderShell('/');
    expect(container.querySelector('.app-shell--rail')).toBeNull();
  });

  it('shows the build string in the footer', () => {
    expect(buildLabel({ VITE_APP_VERSION: '0.1.0', VITE_BUILD_ID: 'abc1234', VITE_APP_ENV: '' })).toBe(
      'v0.1.0 · abc1234',
    );
    expect(buildLabel({})).toBe('');
  });
});

describe('keyboard shortcuts', () => {
  it('g then a key navigates', async () => {
    const user = userEvent.setup();
    renderShell('/');
    await user.keyboard('go');
    expect(screen.getByRole('heading', { name: 'Migration Monitor' })).toBeInTheDocument();
    await user.keyboard('gs');
    expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument();
  });

  it('is ignored while typing in a field', async () => {
    const user = userEvent.setup();
    renderShell('/');
    const notes = screen.getByRole('textbox', { name: 'Notes' });
    await user.click(notes);
    await user.keyboard('go?/');
    expect(notes).toHaveValue('go?/');
    expect(screen.getByRole('heading', { name: 'Dashboard' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('is ignored with modifier keys', async () => {
    const user = userEvent.setup();
    renderShell('/');
    await user.keyboard('{Control>}g{/Control}o');
    expect(screen.getByRole('heading', { name: 'Dashboard' })).toBeInTheDocument();
  });

  it('/ focuses the page search field', async () => {
    const user = userEvent.setup();
    renderShell('/');
    await user.keyboard('/');
    expect(screen.getByRole('searchbox', { name: 'Search users' })).toHaveFocus();
  });

  it('? opens the shortcuts dialog; shortcuts pause while it is open', async () => {
    const user = userEvent.setup();
    renderShell('/');
    await user.keyboard('?');
    const dialog = screen.getByRole('dialog', { name: 'Keyboard shortcuts' });
    expect(dialog).toHaveTextContent('Migration Monitor');
    await user.keyboard('go');
    expect(screen.getByRole('heading', { name: 'Dashboard' })).toBeInTheDocument();
    await act(async () => {
      await user.keyboard('{Escape}');
    });
    expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();
  });
});
