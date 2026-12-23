// @vitest-environment node
// Loading and refreshing the board. Each test boots index.html in its own window,
// because what a first open does cannot be seen in nanban.test.ts, which shares one
// booted page across the whole suite.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error jsdom ships no type declarations
import { JSDOM } from 'jsdom';

const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');

const card = (id: number, title: string) => ({
  id, title, project_id: 1, project_name: 'Alpha', todolist_id: 101, todolist_name: 'Backlog',
  column: 'To Do', position: id, due_on: null, assignees: [],
});
const board = (...cards: ReturnType<typeof card>[]) => ({
  columns: ['To Do', 'Done'],
  projects: [{ id: 1, name: 'Alpha', todolists: [{ id: 101, title: 'Backlog' }] }],
  project_order: ['1'], people: {}, trays: {}, effort: {}, cards,
});

const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise(r => setTimeout(r, 0));
};

function boot() {
  // Board requests stay pending until the test answers them.
  const pending: { ok: (b: unknown) => Promise<void>; fail: () => Promise<void> }[] = [];
  const boardOpts: any[] = [];
  const dom = new JSDOM(html, {
    url: 'https://example.test/nanban',
    runScripts: 'dangerously',
    pretendToBeVisual: true, // otherwise the document reports itself as not visible
    beforeParse(w: any) {
      // jsdom has no named access to form controls (form.title), which the page uses.
      for (const name of ['title', 'project', 'todolist', 'description', 'due']) {
        Object.defineProperty(w.HTMLFormElement.prototype, name, {
          configurable: true,
          get() { return this.elements.namedItem(name); },
        });
      }
      w.fetch = (url: string, opts: any) => {
        if (url === '/nanban/api/todo') {
          const added = { ...card(900, JSON.parse(opts.body).title), position: null };
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ card: added }) });
        }
        boardOpts.push(opts);
        return new Promise(resolve => pending.push({
          ok: async b => { resolve({ ok: true, status: 200, json: async () => b }); await settle(); },
          fail: async () => { resolve({ ok: false, status: 502, json: async () => ({}) }); await settle(); },
        }));
      };
    },
  });
  const w = dom.window as any;
  const $ = (sel: string) => w.document.querySelector(sel);
  return {
    w, $, pending, boardOpts,
    titles: () => [...w.document.querySelectorAll('#board .card')].map((c: any) => c.textContent),
    returnToTab: () => w.document.dispatchEvent(new w.Event('visibilitychange')),
    revive: () => w.dispatchEvent(Object.assign(new w.Event('pageshow'), { persisted: true })),
  };
}

async function bootLoaded() {
  const page = boot();
  await page.pending[0].ok(board(card(1, 'Old card')));
  return page;
}

afterEach(() => { vi.restoreAllMocks(); });

describe('first open', () => {
  it('asks for a board the browser may not answer from its cache', () => {
    expect(boot().boardOpts).toEqual([{ cache: 'no-store' }]);
  });

  it('shows placeholder columns until the board arrives', async () => {
    const page = boot();
    expect(page.$('#status .bone')).not.toBeNull();
    expect(page.$('#traytoggle').textContent).not.toBe('');
    await page.pending[0].ok(board(card(1, 'Old card')));
    expect(page.$('.bone')).toBeNull();
    expect(page.$('#status').style.display).toBe('none');
    expect(page.titles()).toHaveLength(1);
  });

  it('offers Retry when it fails, and Retry loads the board', async () => {
    const page = boot();
    await page.pending[0].fail();
    expect(page.$('.bone')).toBeNull();
    expect(page.$('#status').textContent).toContain("Couldn't load the board");
    page.$('#status button').click();
    await page.pending[1].ok(board(card(1, 'Old card')));
    expect(page.titles()).toHaveLength(1);
  });
});

describe('refresh', () => {
  it('keeps the old board visible but locked until the new one lands', async () => {
    const page = await bootLoaded();
    page.$('#refresh').click();
    expect(page.titles()[0]).toContain('Old card');
    expect(page.$('#board').style.display).toBe('');
    expect(page.$('#board').inert).toBe(true);
    expect(page.$('#refresh').disabled).toBe(true);
    expect(page.w.document.body.classList.contains('refreshing')).toBe(true);

    await page.pending[1].ok(board(card(2, 'New card')));
    expect(page.titles()).toHaveLength(1);
    expect(page.titles()[0]).toContain('New card');
    expect(page.$('#board').inert).toBe(false);
    expect(page.$('#refresh').disabled).toBe(false);
    expect(page.w.document.body.classList.contains('refreshing')).toBe(false);
  });

  it('keeps the old board and says so when it fails', async () => {
    const page = await bootLoaded();
    page.$('#refresh').click();
    await page.pending[1].fail();
    expect(page.titles()[0]).toContain('Old card');
    expect(page.$('#board').style.display).toBe('');
    expect(page.$('#board').inert).toBe(false);
    expect(page.$('.toast').textContent).toContain("Couldn't refresh");
  });

  it('keeps a card added while it was running', async () => {
    const page = await bootLoaded();
    page.$('#refresh').click();
    page.$('#add').click();
    page.$('.backdrop form input[name=title]').value = 'Added mid-refresh';
    page.$('.backdrop form').dispatchEvent(new page.w.Event('submit', { cancelable: true }));
    await settle();
    await page.pending[1].ok(board(card(1, 'Old card')));
    expect(page.titles().join()).toContain('Added mid-refresh');
  });

  it('does not duplicate an added card the new board already has', async () => {
    const page = await bootLoaded();
    page.$('#refresh').click();
    page.$('#add').click();
    page.$('.backdrop form input[name=title]').value = 'Added mid-refresh';
    page.$('.backdrop form').dispatchEvent(new page.w.Event('submit', { cancelable: true }));
    await settle();
    await page.pending[1].ok(board(card(1, 'Old card'), card(900, 'Added mid-refresh')));
    expect(page.titles()).toHaveLength(2);
  });
});

describe('coming back to an open board', () => {
  const minutesLater = (page: any, min: number) => {
    const later = Date.now() + min * 60_000;
    vi.spyOn(page.w.Date, 'now').mockReturnValue(later);
  };

  it('refreshes after more than 5 minutes', async () => {
    const page = await bootLoaded();
    minutesLater(page, 6);
    page.returnToTab();
    expect(page.pending).toHaveLength(2);
  });

  it('does not refresh sooner', async () => {
    const page = await bootLoaded();
    minutesLater(page, 4);
    page.returnToTab();
    expect(page.pending).toHaveLength(1);
  });

  it('refreshes when Back revives the page from memory', async () => {
    const page = await bootLoaded();
    page.revive();
    expect(page.pending).toHaveLength(2);
  });

  it('sends one request when both signals arrive together', async () => {
    const page = await bootLoaded();
    minutesLater(page, 6);
    page.revive();
    page.returnToTab();
    expect(page.pending).toHaveLength(2);
  });

  it('leaves the board alone while a form is open', async () => {
    const page = await bootLoaded();
    minutesLater(page, 6);
    page.$('#add').click();
    page.revive();
    page.returnToTab();
    expect(page.pending).toHaveLength(1);
  });
});
