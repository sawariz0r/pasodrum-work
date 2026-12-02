// @vitest-environment happy-dom
// Mention avatars must not be requested unless the media helper accepts them.
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { createClient, MatrixEvent, Room, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Composer } from '../app/composer/Composer';
import { ComposerProvider } from '../app/composer/context';
import { MessageEditor } from '../app/composer/MessageEditor';
import { initI18n, setLanguage } from '../app/i18n';
import { createFakeStore } from '../app/testing/fakeStore';
import { DescriptionEditor } from '../features/boards/Description';
import { WorkspaceProvider } from './react';
import type { Message, Person, WorkspaceStore } from './types';

const ME = '@sofia:pasodrum.localhost';
const ATTACKER = '@aardvark:pasodrum.localhost';
const ROOM_ID = '!general:pasodrum.localhost';
const MXC = 'mxc://pasodrum.localhost/Abcd1234';
const ATTACKS = ['https://attacker.example/pixel', 'http://192.0.2.55/pixel', 'http://10.0.0.8/pixel', 'http://127.0.0.1:9/pixel'] as const;

const client: MatrixClient = createClient({
  baseUrl: 'https://pasodrum.localhost',
  userId: ME,
  deviceId: 'TESTDEVICE',
  accessToken: 'placeholder-token',
});

/** Same arguments as store.mediaUrl's thumbnail request (store.ts). Empty means "not a media reference". */
function homeserverThumbnail(ref: string): string {
  return client.mxcUrlToHttp(ref, 800, 600, 'scale', false, true, true) ?? '';
}

const accepted = new Map<string, string>();
let mediaSeq = 0;

function mediaUrl(ref: string, opts?: { thumbnail?: boolean }): Promise<string> {
  const http = opts?.thumbnail ? homeserverThumbnail(ref) : (client.mxcUrlToHttp(ref, undefined, undefined, undefined, false, true, true) ?? '');
  if (!http) return Promise.reject(new Error('not a media reference'));
  const id = `blob:http://localhost/media/${mediaSeq++}`;
  accepted.set(id, http);
  return Promise.resolve(id);
}

/** Joined members the way store.members reads them: getJoinedMembers + getMxcAvatarUrl, copied through. */
function peopleOf(avatar: string): Person[] {
  const room = new Room(ROOM_ID, client, ME);
  const member = (userId: string, displayname: string, avatarUrl?: string) =>
    new MatrixEvent({
      type: 'm.room.member',
      room_id: ROOM_ID,
      sender: userId,
      state_key: userId,
      event_id: `$${userId}`,
      content: { membership: 'join', displayname, ...(avatarUrl ? { avatar_url: avatarUrl } : {}) },
    });
  room.currentState.setStateEvents([member(ME, 'Sofia Olsen'), member(ATTACKER, 'Aardvark', avatar)]);
  return room
    .getJoinedMembers()
    .map((m) => {
      const avatarUrl = m.getMxcAvatarUrl();
      return { id: m.userId, name: m.name, ...(avatarUrl ? { avatarUrl } : {}) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function storeFor(people: Person[]): WorkspaceStore {
  const store = createFakeStore();
  store.members = () => people;
  store.mediaUrl = mediaUrl;
  store.openTimeline('!general');
  return store;
}

const requested: string[] = [];
const originalFetch = window.fetch;
let imageLoading = false;

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

beforeAll(() => {
  initI18n();
});

function happySettings(): { enableImageFileLoading: boolean } {
  const happy = (window as unknown as { happyDOM?: { settings: { enableImageFileLoading: boolean } } }).happyDOM;
  if (!happy) throw new Error('happy-dom settings unavailable');
  return happy.settings;
}

beforeEach(() => {
  requested.length = 0;
  const settings = happySettings();
  imageLoading = settings.enableImageFileLoading;
  settings.enableImageFileLoading = true;
  window.fetch = (input) => {
    requested.push(urlOf(input));
    return Promise.resolve(new Response(null, { status: 404, statusText: 'blocked' }));
  };
});

afterEach(async () => {
  window.fetch = originalFetch;
  happySettings().enableImageFileLoading = imageLoading;
  cleanup();
  await setLanguage('en');
});

const editorOf = (el: HTMLElement) => (el as HTMLElement & { editor: Editor }).editor;

function openMention(editor: Editor) {
  const from = editor.state.selection.from;
  const before = editor.state.doc.textBetween(Math.max(0, from - 1), from, '\n', '\n');
  act(() => void editor.commands.insertContent(before && !/\s/.test(before) ? ' @' : '@'));
}

function mountComposer(people: Person[]) {
  const store = storeFor(people);
  render(
    <WorkspaceProvider store={store}>
      <ComposerProvider>
        <Composer channelId="!general" channelName="general" />
      </ComposerProvider>
    </WorkspaceProvider>,
  );
  openMention(editorOf(screen.getByRole('textbox', { name: 'Message #general' })));
}

function mountEditor(people: Person[]) {
  const store = storeFor(people);
  const message: Message = {
    id: '$own',
    channelId: '!general',
    sender: store.getSnapshot().me,
    body: 'On it.',
    ts: Date.now(),
    status: 'sent',
  };
  render(
    <WorkspaceProvider store={store}>
      <MessageEditor message={message} onDone={() => {}} />
    </WorkspaceProvider>,
  );
  openMention(editorOf(screen.getByRole('textbox', { name: 'Edit message' })));
}

function mountDescription(people: Person[]) {
  const store = storeFor(people);
  render(
    <WorkspaceProvider store={store}>
      <DescriptionEditor value={undefined} people={people} label="Description" mentionLabel="People" emojiLabel="Emoji" onSave={() => {}} />
    </WorkspaceProvider>,
  );
  openMention(editorOf(screen.getByRole('textbox', { name: 'Description' })));
}

const surfaces = [
  ['channel composer', mountComposer],
  ['message editor', mountEditor],
  ['board description', mountDescription],
] as const;

async function avatarOf(listName: string): Promise<HTMLElement> {
  const list = await screen.findByRole('listbox', { name: listName });
  const option = within(list).getByRole('option', { name: 'Aardvark' });
  return option.firstElementChild as HTMLElement;
}

describe.each(surfaces)('mention avatars in the %s', (name, mount) => {
  const listName = name === 'board description' ? 'People' : 'Mention someone';

  it.each(ATTACKS)('does not request %s', async (attacker) => {
    const people = peopleOf(attacker);
    expect(people.find((p) => p.id === ATTACKER)?.avatarUrl).toBe(attacker);
    mount(people);
    const avatar = await avatarOf(listName);
    const img = avatar.querySelector('img');
    const host = new URL(attacker).host;
    expect({
      src: img?.getAttribute('src') ?? null,
      loaded: (img as HTMLImageElement | null)?.src || null,
      requested: requested.filter((url) => url.includes(host)),
    }).toEqual({ src: null, loaded: null, requested: [] });
    expect(avatar.textContent).toBe('A');
  });

  it('shows an mxc avatar only as the media helper URL', async () => {
    const people = peopleOf(MXC);
    const http = homeserverThumbnail(MXC);
    expect(http).toContain('/_matrix/client/v1/media/thumbnail/');
    expect(people.find((p) => p.id === ATTACKER)?.avatarUrl).toBe(MXC);
    mount(people);
    const avatar = await avatarOf(listName);
    await waitFor(() => {
      const src = avatar.querySelector('img')?.getAttribute('src') ?? '';
      expect(accepted.get(src), `src=${src} requested=${requested.join(' ')}`).toBe(http);
    });
    expect(requested.some((url) => url === MXC || url.startsWith('mxc:'))).toBe(false);
  });
});
