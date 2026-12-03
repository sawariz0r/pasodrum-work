// @vitest-environment happy-dom
// A project, client-space, or access-role colour is room state. These tests fail while any non-hex
// string is stored or painted: Chromium loads url() from a background, including via --tile-bg and --dot.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { EventType, KnownMembership, MatrixEvent, Room, type MatrixClient } from 'matrix-js-sdk';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AddPeopleDialog } from '../app/channels/AddPeople';
import { SpaceMark, spaceColour } from '../app/channels/shared';
import { initI18n } from '../app/i18n';
import { AccessPane } from '../app/workspace/AccessPane';
import { PeoplePane } from '../app/workspace/PeoplePane';
import { BoardsColumn } from '../features/boards/BoardsColumn';
import { BoardsScreen } from '../features/boards/BoardsScreen';
import { NewIssueDialog } from '../features/boards/Dialogs';
import { IssuePanel } from '../features/boards/IssuePanel';
import { MineView } from '../features/boards/Lists';
import { createDocsBoardsCore, type DocsBoardsCore } from './docsBoardsCore';
import { accessRoleOf } from './map';
import { WorkspaceProvider, type AccessRole, type Column, type DocsBoards, type Member, type Project, type Space, type WorkspaceSnapshot, type WorkspaceStore } from './index';

initI18n();

const HEX = /^#[0-9A-Fa-f]{6}$/;
const HOST = 'attacker.example';
const STAFF = '@staff:pasodrum.localhost';
const CLIENT = '@client:pasodrum.localhost';
const VICTIM = '@victim:pasodrum.localhost';
const ADMIN = '@admin:pasodrum.localhost';
const SPACE = '!space';
const PROJECT_TYPE = 'work.pasodrum.boards.project';
const COLUMNS: Column[] = [
  { id: 'todo', title: 'To do' },
  { id: 'doing', title: 'Doing' },
  { id: 'review', title: 'Review' },
  { id: 'done', title: 'Done' },
];

const probe = (path: string) => `url(https://${HOST}/${path})`;

/** Values that are not a 6-digit hex colour. Each one must be dropped. */
const rejected = [
  probe('board'),
  `url("https://${HOST}/quoted")`,
  `URL(https://${HOST}/caps)`,
  `#0F766E ${probe('suffix')}`,
  `image-set(${probe('set')} 1x)`,
  '#fff',
  '#0F766EAA',
  'rgb(0, 0, 0)',
  'red',
];

let seq = 0;

function event(roomId: string, type: string, content: Record<string, unknown>, stateKey = '', sender = STAFF) {
  return new MatrixEvent({
    type,
    state_key: stateKey,
    room_id: roomId,
    sender,
    content,
    event_id: `$e${++seq}`,
  });
}

function makeRoom(client: MatrixClient, roomId: string, events: MatrixEvent[]) {
  const room = new Room(roomId, client, VICTIM);
  room.currentState.setStateEvents(events);
  room.updateMyMembership(KnownMembership.Join);
  return room;
}

interface World {
  client: MatrixClient;
  created: unknown[];
  core: DocsBoardsCore;
  boards: DocsBoards;
}

function world(userId: string, projectColour: string | Record<string, unknown>, projectId = '!proj'): World {
  const created: unknown[] = [];
  const rooms: Room[] = [];
  const client = {
    on() {
      return client;
    },
    off() {
      return client;
    },
    getRooms: () => rooms,
    getRoom: (id: string) => rooms.find((r) => r.roomId === id) ?? null,
    getRoomHierarchy: async () => ({
      rooms: rooms.filter((r) => r.getType() === PROJECT_TYPE).map((r) => ({ room_id: r.roomId, room_type: PROJECT_TYPE, name: 'Tracker' })),
    }),
    createRoom: async (body: unknown) => {
      created.push(body);
      return { room_id: '!made' };
    },
    sendStateEvent: async () => ({ event_id: '$child' }),
    leave: async () => {},
  } as unknown as MatrixClient;

  const space = makeRoom(client, SPACE, [
    event(SPACE, EventType.RoomCreate, { type: 'm.space', room_version: '12' }, '', ADMIN),
    event(SPACE, EventType.RoomPowerLevels, {
      users: { [STAFF]: 10, [ADMIN]: 50 },
      users_default: 0,
      state_default: 50,
      events_default: 50,
      events: { 'm.space.child': 10 },
    }),
    event(SPACE, EventType.RoomMember, { membership: 'join', displayname: 'Staff' }, STAFF, STAFF),
    event(SPACE, EventType.RoomMember, { membership: 'join', displayname: 'Client' }, CLIENT, CLIENT),
    event(SPACE, EventType.RoomMember, { membership: 'join', displayname: 'Victim' }, VICTIM, VICTIM),
    event(SPACE, EventType.RoomName, { name: 'Pasodrum' }),
  ]);
  const colourContent = typeof projectColour === 'string' ? { key: 'TRK', colour: projectColour } : projectColour;
  const project = makeRoom(client, projectId, [
    event(projectId, EventType.RoomCreate, { type: PROJECT_TYPE, room_version: '12' }, '', STAFF),
    event(projectId, EventType.RoomName, { name: 'Tracker' }),
    event(projectId, EventType.SpaceParent, { via: ['pasodrum.localhost'], canonical: true }, SPACE),
    event(projectId, PROJECT_TYPE, colourContent),
    event(projectId, 'work.pasodrum.boards.columns', { columns: COLUMNS }),
    event(projectId, 'work.pasodrum.boards.issue', { title: 'Look', column: 'todo', order: 'a0', n: 1, assignee: VICTIM }, 'issue1'),
    event(projectId, EventType.RoomMember, { membership: 'join' }, VICTIM, VICTIM),
  ]);
  rooms.push(space, project);

  const core = createDocsBoardsCore({
    client,
    userId,
    server: 'pasodrum.localhost',
    person: (id) => ({ id, name: id.slice(1).split(':')[0] ?? id }),
    ready: Promise.resolve(),
  });
  const noPeers: never[] = [];
  const quiet = { set() {}, peers: () => noPeers, subscribe: () => () => {}, send() {}, onEvent: () => () => {}, close() {} };
  const boards: DocsBoards = {
    pageLink: () => '',
    issueLink: () => 'https://example.invalid/i',
    presence: () => quiet,
    ...core,
    issueChanges: async () => [],
  };
  return { client, created, core, boards };
}

function projectOf(w: World, projectId = '!proj'): Project {
  const found = w.core.getSnapshot().projects[SPACE]?.find((p) => p.id === projectId);
  if (!found) throw new Error('project missing from snapshot');
  return found;
}

function expectHex(actual: string, input: string) {
  expect(actual, input).toMatch(HEX);
  if (HEX.test(input)) expect(actual.toLowerCase()).toBe(input.toLowerCase());
  else {
    expect(actual).not.toContain(HOST);
    expect(actual.toLowerCase()).not.toMatch(/url\s*\(/);
  }
}

const COLOUR_PROPS = new Set(['background', 'background-image', 'background-color', '--tile-bg', '--dot', '--tag-c']);

function colourValues(styleText: string): string[] {
  const seen: string[] = [];
  for (const part of styleText.split(';')) {
    const idx = part.indexOf(':');
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim().toLowerCase();
    const value = part.slice(idx + 1).trim();
    if (COLOUR_PROPS.has(name) && value) seen.push(value);
  }
  return seen;
}

function watchPaint() {
  const seen: string[] = [];
  const proto = CSSStyleDeclaration.prototype;
  const orig = proto.setProperty;
  proto.setProperty = function (this: CSSStyleDeclaration, name: string, value: string, priority?: string) {
    const prop = String(name).toLowerCase();
    if (COLOUR_PROPS.has(prop) && value != null && String(value).trim()) seen.push(String(value).trim());
    return orig.call(this, name, value, priority as '');
  };
  return () => {
    proto.setProperty = orig;
    for (const el of document.querySelectorAll('[style]')) seen.push(...colourValues(el.getAttribute('style') ?? ''));
    return seen;
  };
}

function snapshot(extra: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot {
  const workspace: Space = { id: SPACE, name: 'Pasodrum', kind: 'workspace' };
  return {
    me: { id: VICTIM, name: 'Victim' },
    connection: 'online',
    spaces: [workspace],
    channels: { [SPACE]: [] },
    timelines: {},
    sessionExpired: false,
    typing: {},
    uploads: {},
    dms: [],
    threads: [],
    threadTimelines: {},
    activity: [],
    myRoles: { [SPACE]: 'admin' },
    security: { device: 'confirmed', otherConfirmedDevices: 0, needsRecoveryKey: false },
    accessRoles: [],
    externals: {},
    ...extra,
  };
}

function storeFor(boards: DocsBoards, snap: WorkspaceSnapshot): WorkspaceStore {
  const base = {
    getSnapshot: () => snap,
    subscribe: () => () => {},
    docsBoards: boards,
    spaceMembers: async () => [],
    channelMembers: async () => [],
    pendingInvites: async () => [],
    searchPeople: async () => [],
    mediaUrl: async () => '',
    markActivityRead() {},
    openThread() {},
    markThreadRead() {},
    assistantStatus: async () => null,
  };
  return new Proxy(base, {
    get(target, key) {
      if (Reflect.has(target, key)) return target[key as keyof typeof target];
      return () => {};
    },
  }) as unknown as WorkspaceStore;
}

function shell(boards: DocsBoards, snap: WorkspaceSnapshot, path: string, node: ReactNode) {
  return (
    <WorkspaceProvider store={storeFor(boards, snap)}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/boards/*" element={node} />
          <Route path="*" element={node} />
        </Routes>
      </MemoryRouter>
    </WorkspaceProvider>
  );
}

const chromeBin = ['/usr/local/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'].find((p) => existsSync(p));

beforeEach(() => {
  localStorage.clear();
  // A fine pointer mounts the board's drag monitor, which retriggers itself under happy-dom.
  window.matchMedia = ((query: string) => ({
    matches: query.includes('pointer: coarse'),
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return false;
    },
  })) as unknown as typeof window.matchMedia;
});
afterEach(() => cleanup());

describe('project colour from room state', () => {
  it('lets staff create a project and refuses a client, before any room is created', () => {
    const staff = world(STAFF, '#0F766E');
    const space = staff.client.getRoom(SPACE)!;
    expect(space.currentState.maySendStateEvent(EventType.SpaceChild, STAFF)).toBe(true);
    expect(space.currentState.maySendStateEvent(EventType.SpaceChild, CLIENT)).toBe(false);
  });

  it('does not store a non-hex colour on the project the creator sends', async () => {
    const w = world(STAFF, '#0F766E');
    await w.core.createProject({ spaceId: SPACE, name: 'Probe', colour: probe('create'), columns: COLUMNS });
    expect(w.created).toHaveLength(1);
    const body = JSON.stringify(w.created[0]);
    expect(body).not.toContain(HOST);
    expect(body).not.toMatch(/url\s*\(/i);
    const sent = w.created[0] as { initial_state: { type: string; content: { colour?: string } }[] };
    const colour = sent.initial_state.find((e) => e.type === PROJECT_TYPE)?.content.colour ?? '';
    expect(colour).toMatch(HEX);
  });

  it('keeps a 6-digit hex colour the creator chose', async () => {
    const w = world(STAFF, '#0F766E');
    await w.core.createProject({ spaceId: SPACE, name: 'Probe', colour: '#BE123C', columns: COLUMNS });
    const sent = w.created[0] as { initial_state: { type: string; content: { colour?: string } }[] };
    expect(sent.initial_state.find((e) => e.type === PROJECT_TYPE)?.content.colour).toBe('#BE123C');
  });

  it('a client is refused and no room is created', async () => {
    const w = world(CLIENT, '#0F766E');
    await expect(w.core.createProject({ spaceId: SPACE, name: 'Nope', colour: probe('client'), columns: COLUMNS })).rejects.toThrow('not-allowed');
    expect(w.created).toEqual([]);
  });

  it.each(rejected)('reads %s back as a 6-digit hex', (input) => {
    expectHex(projectOf(world(VICTIM, input)).colour, input);
  });

  it.each(['#0F766E', '#aabbcc'])('reads a chosen swatch %s unchanged', (input) => {
    expectHex(projectOf(world(VICTIM, input)).colour, input);
  });

  it('still drops the colour when the state event changes between the check and the read', () => {
    let reads = 0;
    const content: Record<string, unknown> = { key: 'TRK' };
    Object.defineProperty(content, 'colour', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? '#0F766E' : probe('reread');
      },
    });
    const colour = projectOf(world(VICTIM, content)).colour;
    expect(colour).toMatch(HEX);
    expect(colour).not.toContain(HOST);
  });
});

describe('painted room-state colours', () => {
  async function paint(input: string) {
    const w = world(VICTIM, input);
    const project = projectOf(w);
    const role = accessRoleOf('role-1', { name: 'Design', colour: input, channels: [], spaces: [] }) as AccessRole;
    const clientSpace: Space = { id: '!client', name: 'Nordlys', kind: 'client', colour: input };
    const snap = snapshot({ accessRoles: [role], spaces: [{ id: SPACE, name: 'Pasodrum', kind: 'workspace' }, clientSpace] });
    const external: Member = { person: { id: '@ext:pasodrum.localhost', name: 'Ext' }, role: 'external', roles: [role.id] };
    const path = `/boards/${encodeURIComponent(project.id)}/issue1`;
    const styles: string[] = [];
    const first = watchPaint();
    await act(async () => {
      render(
        shell(
          w.boards,
          snap,
          path,
          <>
            <BoardsColumn />
            <BoardsScreen />
          </>,
        ),
      );
    });
    styles.push(...first());
    const mine = watchPaint();
    await act(async () => {
      render(shell(w.boards, snap, '/boards/mine', <MineView groups={[{ project, issues: project.issues }]} onOpen={() => {}} />));
    });
    styles.push(...mine());
    const rest = watchPaint();
    await act(async () => {
      render(
        shell(
          w.boards,
          snap,
          '/',
          <>
            <NewIssueDialog projects={[project]} projectId={project.id} onClose={() => {}} />
            <IssuePanel project={project} issue={project.issues[0]!} translator={null} onClose={() => {}} onDelete={() => {}} />
            <SpaceMark space={clientSpace} />
            <AccessPane workspaceId={SPACE} people={[]} access={[]} onChanged={() => {}} />
            <PeoplePane
              workspaceId={SPACE}
              people={[external]}
              onPeople={() => {}}
              onChanged={() => {}}
              onAddPeople={() => {}}
              onRemove={() => {}}
              onMakeOwner={() => {}}
              onLeave={() => {}}
            />
            <AddPeopleDialog open targetId={SPACE} onClose={() => {}} />
          </>,
        ),
      );
    });
    const externalType = [...document.body.querySelectorAll('button')].find((b) => b.textContent === 'External');
    if (externalType) fireEvent.click(externalType);
    styles.push(...rest());
    return { styles, role, clientSpace };
  }

  it('does not paint a css url where a swatch, tile, or role dot is drawn', async () => {
    const input = probe('paint');
    const { styles, role, clientSpace } = await paint(input);
    expectHex(role.colour, input);
    expectHex(spaceColour(clientSpace), input);
    expect(styles.length).toBeGreaterThan(0);
    for (const value of styles) expectHex(value, input);
  });

  it('drops a colour that changes between the check and the style assignment', async () => {
    let reads = 0;
    const flipping = {
      id: '!flip',
      spaceId: SPACE,
      name: 'Flip',
      key: 'FLP',
      columns: COLUMNS,
      issues: [] as Project['issues'],
      loading: false,
      canAddColumn: false,
      get colour() {
        reads += 1;
        return reads === 1 ? '#0F766E' : probe('flip');
      },
    } as Project;
    const snapBoards = { pages: {}, typing: {}, projects: { [SPACE]: [flipping] } };
    const boards = {
      getSnapshot: () => snapBoards,
      subscribe: () => () => {},
      ensureProjects: async () => {},
      issueLink: () => '',
      presence: () => ({ set() {}, peers: () => [], subscribe: () => () => {}, send() {}, onEvent: () => () => {}, close() {} }),
    } as unknown as DocsBoards;
    const stop = watchPaint();
    await act(async () => {
      render(shell(boards, snapshot(), `/boards/${encodeURIComponent(flipping.id)}`, <BoardsColumn />));
    });
    const styles = stop();
    expect(styles.length).toBeGreaterThan(0);
    for (const value of styles) {
      expect(value).toMatch(HEX);
      expect(value).not.toContain(HOST);
    }
  });

  it.skipIf(!chromeBin)('a browser does not request the address painted for a project, a client space, or a role', async () => {
    const hits: string[] = [];
    let page = '<!doctype html><p>wait</p>';
    const server = http.createServer((req, res) => {
      const path = req.url?.split('?')[0] ?? '';
      hits.push(path);
      if (path === '/page') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(page);
        return;
      }
      res.writeHead(200, { 'content-type': 'image/gif' });
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const input = `url(http://127.0.0.1:${port}/board)`;
    const { styles } = await paint(input);
    expect(styles.length).toBeGreaterThan(0);
    page = `<!doctype html><style>.tile{width:20px;height:20px;background:var(--tile-bg)}.dot{width:8px;height:8px;background:var(--dot)}</style>${styles
      .map((value, i) => {
        const literal = JSON.stringify(value);
        return `<div id="b${i}"></div><div id="t${i}" class="tile"></div><div id="d${i}" class="dot"></div><script>document.getElementById('b${i}').style.background=${literal};document.getElementById('t${i}').style.setProperty('--tile-bg',${literal});document.getElementById('d${i}').style.setProperty('--dot',${literal});</script>`;
      })
      .join('')}`;
    const chrome = spawn(chromeBin!, ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', `http://127.0.0.1:${port}/page`], { stdio: 'ignore' });
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 5000);
      chrome.on('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    chrome.kill('SIGKILL');
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(hits.filter((path) => path.includes('/board'))).toEqual([]);
  }, 20_000);
});
