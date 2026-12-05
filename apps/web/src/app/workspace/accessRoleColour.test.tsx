// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeBackend } from '../../dev/fakeBackend';
import { AppRoutes } from '../App';
import { initI18n, setLanguage } from '../i18n';
import { RoleChip } from './PeoplePane';

initI18n();

const SWATCHES = ['#0F766E', '#B45309', '#1D4ED8', '#7E22CE', '#BE185D', '#475569'];
const isSwatch = (colour: string) => SWATCHES.some((hex) => hex.toLowerCase() === colour.toLowerCase());

const PROBES = [
  'url(http://127.0.0.1:9/designers)',
  'url("http://127.0.0.1:9/translators")',
  '#0F766E url(http://127.0.0.1:9/kumo)',
];

function painted(root: ParentNode): string[] {
  return [...root.querySelectorAll<HTMLElement>('*')].flatMap((el) => {
    const style = el.getAttribute('style') ?? '';
    const dot = el.style.getPropertyValue('--dot');
    const background = el.style.background || el.style.backgroundImage || el.style.backgroundColor;
    return [style, dot, background].filter(Boolean);
  });
}

function assertNoRequest(root: ParentNode) {
  for (const value of painted(root)) {
    expect(value).not.toMatch(/url\s*\(/i);
    expect(value).not.toContain('127.0.0.1');
    expect(value).not.toContain('evil.test');
  }
}

function renderApp() {
  const backend = createFakeBackend();
  render(
    <MemoryRouter initialEntries={['/w/!pasodrum/c/!design']}>
      <AppRoutes backend={backend} />
    </MemoryRouter>,
  );
  return { store: () => backend.stores.at(-1)! };
}

const flush = () => act(async () => {});
const sidebar = () => screen.getByRole('complementary', { name: 'Pasodrum navigation' });
const openMenu = (el: HTMLElement) => fireEvent.keyDown(el, { key: 'Enter' });
const composerFocused = () => waitFor(() => expect(document.activeElement?.getAttribute('contenteditable')).toBe('true'));

beforeEach(async () => {
  localStorage.clear();
  await setLanguage('en');
});
afterEach(cleanup);

describe('access role colour on screen', () => {
  it('paints a swatch on the people-list chip', () => {
    const { container } = render(<RoleChip role={{ id: 'role-translators', name: 'Translators', colour: '#B45309', channels: [], spaces: [] }} />);
    const dot = container.querySelector<HTMLElement>('[style]')!;
    expect(isSwatch(dot.style.getPropertyValue('--dot'))).toBe(true);
    expect(dot.style.getPropertyValue('--dot').toLowerCase()).toBe('#b45309');
  });

  it('never paints a CSS url() on the people-list chip', () => {
    for (const colour of PROBES) {
      const { container, unmount } = render(<RoleChip role={{ id: 'role-1', name: 'Probe', colour, channels: [], spaces: [] }} />);
      assertNoRequest(container);
      const dot = container.querySelector<HTMLElement>('[style]');
      expect(dot, colour).toBeTruthy();
      expect(isSwatch(dot!.style.getPropertyValue('--dot')), colour).toBe(true);
      unmount();
    }
  });

  it('keeps a stored swatch on the people list, the access editor and the invite dialog', async () => {
    renderApp();
    await composerFocused();
    openMenu(within(sidebar()).getByRole('button', { name: 'Pasodrum' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Workspace settings' }));
    await flush();
    const people = screen.getByRole('dialog', { name: 'People' });
    const chip = within(people).getAllByText('Translators')[0]!.parentElement!;
    expect(chip.querySelector<HTMLElement>('[style]')!.style.getPropertyValue('--dot').toLowerCase()).toBe('#b45309');

    fireEvent.click(within(people).getByRole('button', { name: /Access/ }));
    await flush();
    const access = screen.getByRole('dialog', { name: 'Access' });
    const roles = within(access).getByRole('list', { name: 'Roles' });
    expect(within(roles).getByText('Translators').parentElement!.querySelector<HTMLElement>('[style]')!.style.getPropertyValue('--dot').toLowerCase()).toBe('#b45309');
    const name = within(access).getByRole('textbox', { name: 'Name' });
    expect(name.parentElement!.querySelector<HTMLElement>('[style]')!.style.getPropertyValue('--dot').toLowerCase()).toBe('#1d4ed8');

    fireEvent.click(within(access).getByRole('button', { name: 'Close' }));
    await flush();
    openMenu(within(sidebar()).getByRole('button', { name: 'Pasodrum' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Add people' }));
    await flush();
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Add people' })).getByRole('button', { name: 'External' }));
    const invite = screen.getByRole('dialog', { name: 'Add people' });
    const role = within(invite).getByRole('button', { name: 'Translators' });
    expect(role.querySelector<HTMLElement>('[style]')!.style.background.toLowerCase()).toContain('#b45309');
  });

  it('does not paint a CSS url() from a saved role on the people list, the access editor or the invite dialog', async () => {
    const { store } = renderApp();
    await act(() =>
      store().saveAccessRole({ id: 'role-translators', name: 'Translators', colour: PROBES[1]!, channels: ['!launch-site'], spaces: ['!kumo'] }),
    );
    await act(() => store().saveAccessRole({ id: 'role-nordlys-designers', name: 'Nordlys designers', colour: PROBES[0]!, channels: ['!design'], spaces: ['!nordlys'] }));
    await act(() => store().saveAccessRole({ id: 'role-kumo-build', name: 'Kumo build', colour: PROBES[2]!, channels: [], spaces: [] }));
    await composerFocused();
    openMenu(within(sidebar()).getByRole('button', { name: 'Pasodrum' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Workspace settings' }));
    await flush();
    const people = screen.getByRole('dialog', { name: 'People' });
    assertNoRequest(people);
    fireEvent.click(within(people).getByRole('button', { name: 'More for Lea Aune' }));
    await flush();
    assertNoRequest(document.body);

    fireEvent.click(within(people).getByRole('button', { name: /Access/ }));
    await flush();
    const access = screen.getByRole('dialog', { name: 'Access' });
    assertNoRequest(access);
    for (const dot of access.querySelectorAll<HTMLElement>('[style]')) {
      const colour = dot.style.getPropertyValue('--dot');
      if (colour) expect(isSwatch(colour)).toBe(true);
    }

    fireEvent.click(within(access).getByRole('button', { name: 'Close' }));
    await flush();
    openMenu(within(sidebar()).getByRole('button', { name: 'Pasodrum' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Add people' }));
    await flush();
    const invite = screen.getByRole('dialog', { name: 'Add people' });
    fireEvent.click(within(invite).getByRole('button', { name: 'External' }));
    assertNoRequest(invite);
    for (const name of ['Translators', 'Nordlys designers', 'Kumo build']) {
      const background = within(invite).getByRole('button', { name }).querySelector<HTMLElement>('[style]')!.style.background;
      expect(isSwatch(background)).toBe(true);
    }
  });
});
