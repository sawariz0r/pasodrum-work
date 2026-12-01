// @vitest-environment happy-dom
// External image addresses in a shared page must not be requested. These fail until that is true.
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { Editor, type NodeViewRenderer } from '@tiptap/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { createSuggestStore } from '../../app/composer/suggest';
import { initI18n } from '../../app/i18n';
import { createFakeStore } from '../../app/testing/fakeStore';
import { WorkspaceProvider, type PageSession, type WorkspaceStore } from '../../matrix';
import { DocEditor } from './Editor';
import { docsExtensions, type BlockId, type LinkItem } from './extensions';
import { sectionSource, sectionsOf } from './sections';

const HOST = 'attacker.example';
const MXC = 'mxc://pasodrum.localhost/photo';
const BLOB = 'blob:http://localhost/photo';

/** Same byte encoding as matrix/docsProvider.ts toBase64 / fromBase64. */
function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromBase64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const REMOTE = {};
const stop: (() => void)[] = [];
let fetched: string[] = [];

beforeAll(() => {
  initI18n();
});

beforeEach(() => {
  fetched = [];
  const happy = (window as unknown as { happyDOM?: { settings: { enableImageFileLoading: boolean } } }).happyDOM;
  if (!happy) throw new Error('happy-dom settings are not available');
  happy.settings.enableImageFileLoading = true;
  window.fetch = ((input: RequestInfo | URL) => {
    fetched.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return Promise.resolve(new Response('', { status: 404 }));
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  stop.splice(0).forEach((fn) => fn());
  vi.restoreAllMocks();
});

function track(doc: Y.Doc) {
  stop.push(() => doc.destroy());
  return doc;
}

function relay(from: Y.Doc, to: Y.Doc) {
  const onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === REMOTE) return;
    Y.applyUpdate(to, fromBase64(toBase64(update)), REMOTE);
  };
  from.on('update', onUpdate);
  stop.push(() => from.off('update', onUpdate));
}

function plainView(): NodeViewRenderer {
  return () => ({ dom: document.createElement('div') });
}

function writer(doc: Y.Doc) {
  const editor = new Editor({
    extensions: docsExtensions({
      doc,
      slash: createSuggestStore<BlockId>(),
      links: createSuggestStore<LinkItem>(),
      slashItems: () => [],
      linkItems: () => [],
      onSlash: () => {},
      onLink: () => {},
      views: { pageLink: plainView(), image: plainView(), file: plainView() },
    }),
  });
  stop.push(() => editor.destroy());
  return editor;
}

function session(doc: Y.Doc): PageSession {
  const awareness = new Awareness(doc);
  stop.push(() => awareness.destroy());
  return {
    pageId: '!nordlys-page',
    doc,
    awareness,
    getState: () => ({ status: 'ready', offline: false }),
    subscribe: () => () => {},
    close: () => {},
  };
}

function storeWith(media: (ref: string) => Promise<string>): WorkspaceStore {
  const store = createFakeStore();
  store.mediaUrl = (ref) => {
    if (!ref.startsWith('mxc://')) return Promise.reject(new Error('not a media reference'));
    return media(ref);
  };
  return store;
}

function srcsOf(editor: Editor): string[] {
  const srcs: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'image' && node.attrs.src) srcs.push(String(node.attrs.src));
  });
  return srcs;
}

function imagePos(editor: Editor): number {
  let pos = -1;
  editor.state.doc.descendants((node, at) => {
    if (node.type.name === 'image') pos = at;
  });
  return pos;
}

function attackerUrls(values: Iterable<string>): string[] {
  return [...values].filter((value) => {
    if (value.includes(`${HOST}`)) return true;
    try {
      return new URL(value, window.location.href).hostname === HOST;
    } catch {
      return false;
    }
  });
}

function shownSources(): string[] {
  return [...document.querySelectorAll('img')].map((img) => img.getAttribute('src') ?? '');
}

async function openPage(doc: Y.Doc, media: (ref: string) => Promise<string> = async () => BLOB) {
  let editor: Editor | null = null;
  await act(async () => {
    render(
      <WorkspaceProvider store={storeWith(media)}>
        <DocEditor
          session={session(doc)}
          pageId="!nordlys-page"
          spaceId="!nordlys"
          title="Plan"
          translator={null}
          sections={new Map()}
          onTranslate={() => {}}
          onShowOriginal={() => {}}
          onEditor={(next) => {
            editor = next;
          }}
        />
      </WorkspaceProvider>,
    );
  });
  return {
    get editor() {
      if (!editor) throw new Error('page editor did not mount');
      return editor;
    },
  };
}

async function settled(page: { editor: Editor }, src: string) {
  await waitFor(() => expect(srcsOf(page.editor)).toContain(src));
  await act(async () => {
    await Promise.resolve();
  });
}

function expectNoLeak() {
  expect(shownSources().filter((src) => src && src !== BLOB)).toEqual([]);
  expect(attackerUrls(fetched)).toEqual([]);
}

describe('shared page images', () => {
  it('does not request an https address already in the page snapshot', async () => {
    const src = `https://${HOST}/opened.png`;
    const author = track(new Y.Doc());
    writer(author).commands.insertContent({ type: 'image', attrs: { src, alt: 'opened' } });
    const doc = track(new Y.Doc());
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(author));
    const page = await openPage(doc);
    await settled(page, src);
    expectNoLeak();
  });

  it('does not request an address that arrives in a live update', async () => {
    const src = `https://${HOST}/live.png`;
    const authorDoc = track(new Y.Doc());
    const doc = track(new Y.Doc());
    relay(authorDoc, doc);
    const author = writer(authorDoc);
    const page = await openPage(doc);
    author.commands.insertContent({ type: 'image', attrs: { src, alt: 'live' } });
    await settled(page, src);
    expectNoLeak();
  });

  it('does not request http, protocol-relative, data or javascript addresses', async () => {
    const srcs = [`http://${HOST}/plain.png`, `//${HOST}/relative.png`, 'data:image/gif;base64,R0lGODlhAQABAAAAACw=', 'javascript:alert(1)'];
    const author = track(new Y.Doc());
    writer(author).commands.insertContent(srcs.map((src) => ({ type: 'image', attrs: { src, alt: 'x' } })));
    const doc = track(new Y.Doc());
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(author));
    const page = await openPage(doc);
    await waitFor(() => expect(srcsOf(page.editor)).toEqual(expect.arrayContaining(srcs)));
    await act(async () => {
      await Promise.resolve();
    });
    expectNoLeak();
  });

  it('does not request an image pasted in as HTML', async () => {
    const src = `https://${HOST}/pasted.png`;
    const authorDoc = track(new Y.Doc());
    const doc = track(new Y.Doc());
    relay(authorDoc, doc);
    const author = writer(authorDoc);
    const data = new DataTransfer();
    data.setData('text/html', `<img src="${src}" alt="pasted">`);
    author.view.dom.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
    expect(srcsOf(author)).toContain(src);
    const page = await openPage(doc);
    await settled(page, src);
    expectNoLeak();
  });

  it('does not request an image typed with the markdown rule', async () => {
    const src = `https://${HOST}/typed.png`;
    const typed = `![shot](${src})`;
    const authorDoc = track(new Y.Doc());
    const doc = track(new Y.Doc());
    relay(authorDoc, doc);
    const author = writer(authorDoc);
    author.commands.focus('end');
    const view = author.view;
    const from = view.state.selection.from;
    const to = view.state.selection.to;
    const handled = view.someProp('handleTextInput', (fn) => fn(view, from, to, typed));
    if (!handled) view.dispatch(view.state.tr.insertText(typed, from, to));
    const page = await openPage(doc);
    await settled(page, src);
    expectNoLeak();
  });

  it('still shows a media address once mediaUrl has made a blob URL', async () => {
    const author = track(new Y.Doc());
    writer(author).commands.insertContent({ type: 'image', attrs: { src: MXC, alt: 'photo' } });
    const doc = track(new Y.Doc());
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(author));
    const calls: string[] = [];
    await openPage(doc, async (ref) => {
      calls.push(ref);
      return BLOB;
    });
    await waitFor(() => expect(shownSources()).toContain(BLOB));
    expect(calls).toEqual([MXC]);
    expect(shownSources().filter((src) => src !== BLOB && src !== '')).toEqual([]);
    expectNoLeak();
  });

  it('does not request an address swapped in while the media lookup is in flight', async () => {
    const src = `https://${HOST}/switched.png`;
    let release: (url: string) => void = () => {};
    const pending = new Promise<string>((resolve) => {
      release = resolve;
    });
    const authorDoc = track(new Y.Doc());
    const doc = track(new Y.Doc());
    relay(authorDoc, doc);
    const author = writer(authorDoc);
    const calls: string[] = [];
    const page = await openPage(doc, (ref) => {
      calls.push(ref);
      return pending;
    });
    author.commands.insertContent({ type: 'image', attrs: { src: MXC, alt: 'photo' } });
    await waitFor(() => expect(calls).toEqual([MXC]));
    const pos = imagePos(author);
    author.chain().setNodeSelection(pos).updateAttributes('image', { src }).run();
    await settled(page, src);
    expectNoLeak();
    release(BLOB);
    await act(async () => {
      await pending;
      await Promise.resolve();
    });
    expect(shownSources()).not.toContain(src);
    expect(shownSources()).not.toContain(BLOB);
    expectNoLeak();
  });

  it('does not build an image element while preparing a section for translation', async () => {
    const src = `https://${HOST}/serialized.png`;
    const doc = track(new Y.Doc());
    const editor = writer(doc);
    editor.commands.insertContent({ type: 'image', attrs: { src, alt: 'serialized' } });
    const section = sectionsOf(editor.state.doc)[0];
    if (!section) throw new Error('page has no section');
    const before = fetched.length;
    const html = sectionSource(editor.state.doc, editor.state.schema, section, 'Plan').html;
    expect(html).not.toContain(HOST);
    expect(attackerUrls(fetched.slice(before))).toEqual([]);
    expect(attackerUrls([...document.querySelectorAll('img')].map((img) => img.getAttribute('src') ?? ''))).toEqual([]);
  });

  it('does not request an address while copying the image', async () => {
    const src = `https://${HOST}/copied.png`;
    const doc = track(new Y.Doc());
    const editor = writer(doc);
    editor.commands.insertContent({ type: 'image', attrs: { src, alt: 'copied' } });
    editor.commands.setNodeSelection(imagePos(editor));
    const data = new DataTransfer();
    const before = fetched.length;
    editor.view.dom.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: data }));
    expect(data.getData('text/html')).not.toContain(HOST);
    expect(attackerUrls(fetched.slice(before))).toEqual([]);
  });
});
