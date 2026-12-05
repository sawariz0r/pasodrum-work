// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeBackend, type FakeBackendOptions } from '../../dev/fakeBackend';
import { WorkspaceProvider } from '../../matrix';
import type { Space } from '../../matrix';
import { avatarColor } from '../../ui';
import { createFakeStore, type FakeStoreOptions } from '../testing/fakeStore';
import { AppRoutes } from '../App';
import { initI18n, setLanguage } from '../i18n';
import { CompanyTile } from '../people/Face';
import { SpaceTile } from './SpaceSettings';
import { spaceColour, SpaceMark, swatches } from './shared';

initI18n();

const SWATCHES = swatches.map(([, hex]) => hex);
const PROBE = 'http://127.0.0.1/space-colour';

/** Values that are not a swatch. Several are fetched by Chrome when used as `background: var(--tile-bg)`. */
const UNSAFE = [
  `url(${PROBE})`,
  `url("${PROBE}")`,
  `URL(${PROBE})`,
  `#2F4A6D url(${PROBE})`,
  `  url(${PROBE})`,
  `image-set(url("${PROBE}") 1x)`,
  `\\75 rl(${PROBE})`,
  '#123456',
];

const nordlys = (colour?: string): Space => ({ id: '!nordlys', name: 'Nordlys', kind: 'client', ...(colour ? { colour } : {}) });

function isSwatch(value: string) {
  return SWATCHES.some((hex) => hex.toLowerCase() === value.toLowerCase());
}

function expectSafePaint(value: string, spaceId: string) {
  expect(value.toLowerCase()).not.toContain('url(');
  expect(value).not.toContain('127.0.0.1');
  expect(value).not.toContain('\\75');
  const derived = ['!nordlys', '!kumo', '!pasodrum'].some((id) => avatarColor(id).toLowerCase() === value.toLowerCase());
  expect(isSwatch(value) || value === '#0E7C66' || derived || value === avatarColor(spaceId)).toBe(true);
}

function renderApp(path: string, opts: FakeBackendOptions = {}) {
  const backend = createFakeBackend(opts);
  render(
    <MemoryRouter initialEntries={[path]}>
      <AppRoutes backend={backend} />
    </MemoryRouter>,
  );
  return { store: () => backend.stores.at(-1)! as ReturnType<typeof createFakeStore> };
}

const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));
const rail = () => screen.getByRole('navigation', { name: 'Workspaces and sections' });

function paint(store: ReturnType<typeof createFakeStore>, colour: string) {
  const snap = store.getSnapshot();
  act(() => {
    store.set({ spaces: snap.spaces.map((space) => (space.id === '!nordlys' ? { ...space, colour } : space)) });
  });
}

function tileStyle(node: HTMLElement) {
  return node.style.getPropertyValue('--tile-bg');
}

beforeEach(async () => {
  localStorage.clear();
  await setLanguage('en');
});
afterEach(cleanup);

describe('spaceColour', () => {
  it.each(SWATCHES)('keeps the swatch %s', (hex) => {
    expect(spaceColour(nordlys(hex))).toBe(hex);
  });

  it('derives a colour when the space has none', () => {
    expect(spaceColour(nordlys())).toBe(avatarColor('!nordlys'));
  });

  it.each(UNSAFE)('does not paint %j', (colour) => {
    expect(spaceColour(nordlys(colour))).toBe(avatarColor('!nordlys'));
  });

  it('keeps the workspace tile on its own colour', () => {
    expect(spaceColour({ id: '!pasodrum', name: 'Pasodrum', kind: 'workspace', colour: `url(${PROBE})` })).toBe('#0E7C66');
  });
});

describe('tiles painted from a space colour', () => {
  const storeOpts: FakeStoreOptions = { perspective: 'client' };

  function mount(node: (space: Space) => ReactNode, colour: string) {
    const store = createFakeStore(storeOpts);
    const space = nordlys(colour);
    const view = render(<WorkspaceProvider store={store}>{node(space)}</WorkspaceProvider>);
    return view.container.querySelector<HTMLElement>('[style]')!;
  }

  it('paints a swatch on the rail, the space mark, the company tile and the settings tile', () => {
    const space = nordlys('#9A3B3B');
    const store = createFakeStore(storeOpts);
    const view = render(
      <WorkspaceProvider store={store}>
        <SpaceMark space={space} />
        <CompanyTile space={space} size={18} />
        <SpaceTile space={space} size="title" />
      </WorkspaceProvider>,
    );
    const painted = [...view.container.querySelectorAll<HTMLElement>('[style]')].map(tileStyle);
    expect(painted).toEqual(['#9A3B3B', '#9A3B3B', '#9A3B3B']);
  });

  it.each(UNSAFE)('SpaceMark drops %j', (colour) => {
    expectSafePaint(tileStyle(mount((space) => <SpaceMark space={space} />, colour)), '!nordlys');
  });

  it.each(UNSAFE)('CompanyTile drops %j', (colour) => {
    expectSafePaint(tileStyle(mount((space) => <CompanyTile space={space} size={18} />, colour)), '!nordlys');
  });

  it.each(UNSAFE)('settings SpaceTile drops %j', (colour) => {
    expectSafePaint(tileStyle(mount((space) => <SpaceTile space={space} size="card" />, colour)), '!nordlys');
  });
});

describe('signed-in rail', () => {
  it('a client sees a safe tile when the space colour is a css url', async () => {
    const { store } = renderApp('/w/!nordlys/c/!project-updates', { perspective: 'client' });
    await flush();
    paint(store(), `#2F4A6D url(${PROBE})`);
    expectSafePaint(tileStyle(within(rail()).getByRole('link', { name: 'Nordlys, client space' })), '!nordlys');
  });

  it('an admin rail and the new-space tiles stay on a swatch or the derived colour', async () => {
    const { store } = renderApp('/w/!nordlys/c/!project-updates');
    await flush();
    const link = () => within(rail()).getByRole('link', { name: 'Nordlys, client space' });
    expect(tileStyle(link())).toBe('#2F4A6D');

    fireEvent.click(within(rail()).getByRole('button', { name: 'New client space' }));
    const created = screen.getByRole('dialog');
    expect(created.querySelectorAll('[style*="--tile-bg"]').length).toBeGreaterThan(0);
    fireEvent.click(within(created).getByRole('button', { name: 'Cancel' }));

    paint(store(), `url("${PROBE}")`);
    expectSafePaint(tileStyle(link()), '!nordlys');
    fireEvent.click(within(rail()).getByRole('button', { name: 'New client space' }));
    const again = screen.getByRole('dialog');
    const painted = [...again.querySelectorAll<HTMLElement>('[style*="--tile-bg"]')].map(tileStyle);
    expect(painted.length).toBeGreaterThan(0);
    for (const value of painted) expectSafePaint(value, '!nordlys');
  });
});
