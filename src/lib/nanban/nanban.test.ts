// @vitest-environment jsdom
//
// Behavioural tests for the inline <script> of index.html. The script is a
// browser-only IIFE-less blob, so we mount the page's markup into jsdom, stub
// fetch, and evaluate the script for real — assertions look at rendered DOM and
// at the JSON bodies the code actually posts.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// jsdom replaces the global URL, which node:fs won't accept — resolve by path.
const html = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'index.html'), 'utf8');
const SCRIPT_OPEN = '<script>';
const scriptStart = html.indexOf(SCRIPT_OPEN);
const script = html.slice(scriptStart + SCRIPT_OPEN.length, html.lastIndexOf('</script>'));
const bodyMarkup = html.slice(html.indexOf('</style>') + '</style>'.length, scriptStart);

// ---- fixtures ----
const NEP = { id: 11, name: 'Nep Orshiso' };
const AVA = { id: 22, name: 'Ava Stone' };
const KIM = { id: 33, name: 'Kim Rao' };

// Shape mirrors what load() consumes: columns/projects/cards/project_order/people/trays.
const boardFixture = () => ({
  columns: ['To Do', 'Doing', 'Done'],
  projects: [
    { id: 1, name: 'Alpha', todolists: [{ id: 101, title: 'Backlog' }] },
    { id: 2, name: 'Beta', todolists: [{ id: 201, title: 'Inbox' }] },
    { id: 3, name: 'Gamma', todolists: [{ id: 301, title: 'Ideas' }] },
  ],
  project_order: ['1', '2', '3'],
  // project 3 deliberately absent -> "No members known for this project"
  people: { '1': [NEP, AVA], '2': [KIM, NEP] },
  cards: [
    {
      id: 501, title: 'Known assignees', project_id: 1, project_name: 'Alpha',
      todolist_id: 101, todolist_name: 'Backlog', column: 'To Do', position: 0,
      due_on: null, assignees: ['Nep Orshiso'],
    },
    {
      id: 502, title: 'Ghost assignee', project_id: 1, project_name: 'Alpha',
      todolist_id: 101, todolist_name: 'Backlog', column: 'To Do', position: 1,
      due_on: null, assignees: ['Nep Orshiso', 'Ghost Person'],
    },
  ],
  trays: {},
});

// jsdom (30.x) does not implement HTMLFormElement's legacy named-property
// getter, so `form.title` / `form.project` — which the page relies on — come
// back undefined. Re-create it for the control names used in the page's own
// form templates, falling back to the real HTMLElement property (e.g. `title`)
// when no matching control exists, exactly as browsers do.
function shimFormNamedAccess() {
  const names = new Set([...script.matchAll(/name="([\w-]+)"/g)].map(m => m[1]));
  for (const name of names) {
    const original =
      Object.getOwnPropertyDescriptor(HTMLElement.prototype, name) ??
      Object.getOwnPropertyDescriptor(Element.prototype, name);
    Object.defineProperty(HTMLFormElement.prototype, name, {
      configurable: true,
      get(this: HTMLFormElement) {
        return this.elements.namedItem(name) ?? (original?.get ? original.get.call(this) : undefined);
      },
      set(this: HTMLFormElement, value: unknown) {
        if (original?.set) original.set.call(this, value);
      },
    });
  }
}

type Posted = { url: string; body: any };
const posts: Posted[] = [];
let commentPostFails = false;
let movePostFails = false;

const jsonRes = (data: unknown) => ({ ok: true, status: 200, json: async () => data });

const fetchMock = vi.fn(async (url: string, opts?: any) => {
  const u = String(url);
  if (u.startsWith('/nanban/api/board')) return jsonRes(boardFixture());
  if (u.startsWith('/nanban/api/card')) {
    return jsonRes({
      id: 501,
      title: 'Known assignees',
      description: '',
      url: null,
      comments: [{ author: 'Ava Stone', created_at: '2026-09-01T10:00:00Z', content: 'looks good' }],
      completed: false,
    });
  }
  const body = opts && opts.body ? JSON.parse(opts.body) : null;
  if (body) posts.push({ url: u, body });
  if (u === '/nanban/api/move' && movePostFails) throw new Error('network down');
  if (u === '/nanban/api/comment') {
    if (commentPostFails) throw new Error('network down');
    return jsonRes({
      ok: true,
      comment: { author: 'Nep Orshiso', created_at: '2026-09-03T12:00:00Z', content: 'ship it' },
    });
  }
  if (u === '/nanban/api/todo') {
    return jsonRes({
      card: {
        id: 900, title: body.title, project_id: body.project_id, project_name: 'Beta',
        todolist_id: body.todolist_id, column: 'To Do', position: null, assignees: [],
      },
    });
  }
  if (u === '/nanban/api/update') {
    // No `assignees` key back, so the local card keeps its fixture assignees.
    // Like the server: echo the card's stored effort, or null when it has none.
    return jsonRes({ title: body.title, due_on: body.due_on, effort: body.effort ?? null });
  }
  return jsonRes({});
});

const nb = () => (globalThis as any).__nanban;
const flush = async () => {
  await new Promise(r => setTimeout(r, 0));
  await new Promise(r => setTimeout(r, 0));
};
const bodyFor = (path: string) => posts.filter(p => p.url === path).at(-1)?.body;
const boxNames = (box: Element) => [...box.querySelectorAll('label')].map(l => l.textContent);
const boxChecked = (box: Element) =>
  [...box.querySelectorAll<HTMLInputElement>('input[type=checkbox]')]
    .filter(cb => cb.checked)
    .map(cb => cb.parentElement!.textContent);
const cbFor = (box: Element, name: string) =>
  [...box.querySelectorAll<HTMLInputElement>('input[type=checkbox]')]
    .find(cb => cb.parentElement!.textContent === name)!;

// Dispatch a realistic tap: the pointer pair a browser always sends before a click.
const tap = (el: Element, x = 0, y = 0) => {
  for (const type of ['pointerdown', 'pointerup']) {
    const ev: any = new window.Event(type, { bubbles: true, cancelable: true });
    ev.clientX = x; ev.clientY = y; ev.pointerId = 1; ev.pointerType = 'touch';
    el.dispatchEvent(ev);
  }
  el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
};

const submitForm = async (form: HTMLFormElement) => {
  form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await flush();
};

beforeAll(async () => {
  (globalThis as any).fetch = fetchMock;
  shimFormNamedAccess();
  document.body.innerHTML = bodyMarkup;
  // Strict-mode eval keeps its declarations private, so the appended line is the
  // only handle we get on the script's internals.
  (0, eval)(
    script +
      ';globalThis.__nanban = { fillAssigneeBox, checkedAssigneeIds, openModal, openEdit,' +
      ' load, render, dropTargetAt, autoScrollDx, LONG_PRESS_MS,' +
      ' get state() { return state; } };',
  );
  await flush(); // let the load() at the bottom of the script settle
});

beforeEach(async () => {
  document.querySelectorAll('.backdrop').forEach(el => el.remove());
  document.querySelectorAll('.toast').forEach(el => el.remove());
  posts.length = 0;
  commentPostFails = false;
  movePostFails = false;
  document.querySelectorAll('.drag-ghost').forEach(el => el.remove());
  await nb().load(); // fresh state + fresh card objects per test
  posts.length = 0;
});

describe('nanban board script', () => {
  it('parses as valid JavaScript', () => {
    new vm.Script(script);
  });

  it('boots against the stubbed board endpoint', () => {
    expect(fetchMock).toHaveBeenCalledWith('/nanban/api/board', { cache: 'no-store' });
    expect(document.getElementById('status')!.style.display).toBe('none');
    expect(document.querySelectorAll('#board .col').length).toBe(3);
    expect(nb().state.cards).toHaveLength(2);
  });

  describe('fillAssigneeBox', () => {
    it('renders one checkbox per project member and pre-checks `current`', () => {
      const box = document.createElement('div');
      nb().fillAssigneeBox(box, 1, ['Ava Stone']);
      expect(boxNames(box)).toEqual(['Nep Orshiso', 'Ava Stone']);
      expect(
        [...box.querySelectorAll<HTMLInputElement>('input')].map(cb => cb.value),
      ).toEqual(['11', '22']);
      expect(boxChecked(box)).toEqual(['Ava Stone']);
      expect(nb().checkedAssigneeIds(box)).toEqual([22]);
    });

    it('checks nothing when `current` is omitted', () => {
      const box = document.createElement('div');
      nb().fillAssigneeBox(box, 2);
      expect(boxNames(box)).toEqual(['Kim Rao', 'Nep Orshiso']);
      expect(boxChecked(box)).toEqual([]);
      expect(nb().checkedAssigneeIds(box)).toEqual([]);
    });

    it('renders the "No members known" note for a project with no people', () => {
      const box = document.createElement('div');
      nb().fillAssigneeBox(box, 3, ['Nep Orshiso']);
      expect(box.querySelectorAll('input')).toHaveLength(0);
      expect(box.querySelector('.none')!.textContent).toBe('No members known for this project');
    });
  });

  describe('add-task modal', () => {
    const openAdd = () => {
      nb().openModal();
      const form = document.querySelector('.backdrop form') as HTMLFormElement;
      return { form, box: form.querySelector('.assignee-box')! };
    };

    it('pre-checks the default assignee for the initially selected project', () => {
      const { box } = openAdd();
      expect(boxNames(box)).toEqual(['Nep Orshiso', 'Ava Stone']);
      expect(boxChecked(box)).toEqual(['Nep Orshiso']);
    });

    it('re-applies the default assignee when the project changes', () => {
      const { form, box } = openAdd();
      const projSel = form.elements.namedItem('project') as HTMLSelectElement;
      projSel.value = '2';
      projSel.dispatchEvent(new window.Event('change'));
      expect(boxNames(box)).toEqual(['Kim Rao', 'Nep Orshiso']);
      expect(boxChecked(box)).toEqual(['Nep Orshiso']);
      // the to-do list select follows the project too
      const listSel = form.elements.namedItem('todolist') as HTMLSelectElement;
      expect([...listSel.options].map(o => o.text)).toEqual(['Inbox']);
    });

    it('posts the checked assignee ids on submit', async () => {
      const { form, box } = openAdd();
      const projSel = form.elements.namedItem('project') as HTMLSelectElement;
      projSel.value = '2';
      projSel.dispatchEvent(new window.Event('change'));
      cbFor(box, 'Kim Rao').click();
      (form.elements.namedItem('title') as HTMLInputElement).value = '  Ship it  ';
      await submitForm(form);

      const body = bodyFor('/nanban/api/todo');
      expect(body).toMatchObject({
        project_id: 2,
        todolist_id: 201,
        title: 'Ship it',
        assignee_ids: [33, 11],
      });
      expect(document.querySelector('.backdrop')).toBeNull(); // modal closed on success
      expect(nb().state.cards.some((c: any) => c.id === 900)).toBe(true);
    });

    it('posts an empty assignee list when the default is unchecked', async () => {
      const { form, box } = openAdd();
      cbFor(box, 'Nep Orshiso').click();
      (form.elements.namedItem('title') as HTMLInputElement).value = 'Unassigned task';
      await submitForm(form);
      expect(bodyFor('/nanban/api/todo').assignee_ids).toEqual([]);
    });

    it('posts the chosen due date on submit', async () => {
      const { form } = openAdd();
      (form.elements.namedItem('title') as HTMLInputElement).value = 'Due-dated task';
      (form.elements.namedItem('due') as HTMLInputElement).value = '2026-10-01';
      await submitForm(form);
      expect(bodyFor('/nanban/api/todo').due_on).toBe('2026-10-01');
    });

    it('omits due_on when no date is chosen', async () => {
      const { form } = openAdd();
      (form.elements.namedItem('title') as HTMLInputElement).value = 'No due date';
      await submitForm(form);
      expect(bodyFor('/nanban/api/todo').due_on).toBeUndefined();
    });

    it('defaults the project select to Household Operations even when it is not first', async () => {
      const originalFetch = globalThis.fetch;
      (globalThis as any).fetch = vi.fn(async (url: string) =>
        String(url).startsWith('/nanban/api/board')
          ? jsonRes({
              ...boardFixture(),
              projects: [
                { id: 1, name: 'Alpha', todolists: [{ id: 101, title: 'Backlog' }] },
                { id: 2, name: 'Household Operations', todolists: [{ id: 201, title: 'Inbox' }] },
              ],
              project_order: ['1', '2'],
            })
          : jsonRes({}),
      );
      try {
        await nb().load();
        const { form } = openAdd();
        expect((form.elements.namedItem('project') as HTMLSelectElement).value).toBe('2');
      } finally {
        (globalThis as any).fetch = originalFetch;
      }
    });
  });

  describe('edit modal — every assignee is in the member list', () => {
    const openEditFor = (id: number) => {
      const card = nb().state.cards.find((c: any) => c.id === id);
      nb().openEdit(card, null, null);
      const form = document.querySelector('.backdrop form') as HTMLFormElement;
      return { card, form, box: form.querySelector('.assignee-box')! };
    };

    it('pre-checks the card assignees and shows no warning note', () => {
      const { box } = openEditFor(501);
      expect(boxChecked(box)).toEqual(['Nep Orshiso']);
      expect(box.querySelector('.none')).toBeNull();
    });

    it('sends the full checked set after ticking another member', async () => {
      const { form, box } = openEditFor(501);
      cbFor(box, 'Ava Stone').click();
      await submitForm(form);
      const body = bodyFor('/nanban/api/update');
      expect(body).toMatchObject({ todo_id: 501, project_id: 1, title: 'Known assignees' });
      expect(body.assignee_ids).toEqual([11, 22]);
    });

    it('sends an empty array when every box is unchecked', async () => {
      const { form, box } = openEditFor(501);
      cbFor(box, 'Nep Orshiso').click();
      await submitForm(form);
      expect(bodyFor('/nanban/api/update').assignee_ids).toEqual([]);
    });

    it('sends the unchanged checked set when nothing is touched', async () => {
      const { form } = openEditFor(501);
      await submitForm(form);
      const body = bodyFor('/nanban/api/update');
      expect(body).toHaveProperty('assignee_ids');
      expect(body.assignee_ids).toEqual([11]);
    });
  });

  describe('edit modal — an assignee is missing from the member list', () => {
    const openGhost = () => {
      const card = nb().state.cards.find((c: any) => c.id === 502);
      nb().openEdit(card, null, null);
      const form = document.querySelector('.backdrop form') as HTMLFormElement;
      return { card, form, box: form.querySelector('.assignee-box')! };
    };

    it('warns about the unrepresented assignee', () => {
      const { box } = openGhost();
      expect(boxNames(box)).toEqual(['Nep Orshiso', 'Ava Stone']);
      expect(boxChecked(box)).toEqual(['Nep Orshiso']);
      expect(box.querySelector('.none')!.textContent).toBe(
        '⚠ Not in member list (kept unless boxes change): Ghost Person',
      );
    });

    it('omits assignee_ids entirely when no checkbox was touched', async () => {
      const { form } = openGhost();
      await submitForm(form);
      const body = bodyFor('/nanban/api/update');
      expect(body).toMatchObject({ todo_id: 502, project_id: 1 });
      expect('assignee_ids' in body).toBe(false);
    });

    it('sends the checked set once a checkbox is touched', async () => {
      const { form, box } = openGhost();
      cbFor(box, 'Ava Stone').click();
      await submitForm(form);
      const body = bodyFor('/nanban/api/update');
      expect(body).toHaveProperty('assignee_ids');
      expect(body.assignee_ids).toEqual([11, 22]);
    });

    it('sends an empty array when the represented assignee is unchecked', async () => {
      const { form, box } = openGhost();
      cbFor(box, 'Nep Orshiso').click();
      await submitForm(form);
      expect(bodyFor('/nanban/api/update').assignee_ids).toEqual([]);
    });
  });

  // ---- NANBAN-005: touch drag ----
  // jsdom has PointerEvent but no elementFromPoint and no layout engine, so the
  // geometry decisions live in pure functions that take rects as arguments. Those
  // get exhaustive coverage here; the gesture tests then drive the real handlers
  // with stubbed rects.
  const rect = (left: number, top: number, width = 100, height = 40) =>
    ({ left, top, right: left + width, bottom: top + height, width, height,
       x: left, y: top, toJSON: () => ({}) }) as DOMRect;

  describe('dropTargetAt', () => {
    // Three 100px lanes at x=0/110/220 — the board's flex columns plus gutters.
    const lanes = () => [
      { col: 'To Do', rect: rect(0, 0, 100, 500), cards: [
        { id: '1', rect: rect(0, 50) }, { id: '2', rect: rect(0, 90) }, { id: '3', rect: rect(0, 130) },
      ] },
      { col: 'Doing', rect: rect(110, 0, 100, 500), cards: [] },
      { col: 'Done', rect: rect(220, 0, 100, 500), cards: [{ id: '9', rect: rect(220, 50) }] },
    ];

    it('picks the lane the point is inside', () => {
      expect(nb().dropTargetAt({ x: 150, y: 10 }, lanes(), '1').col).toBe('Doing');
      expect(nb().dropTargetAt({ x: 250, y: 10 }, lanes(), '1').col).toBe('Done');
    });

    it('snaps a point in a gutter to the nearest lane', () => {
      expect(nb().dropTargetAt({ x: 103, y: 10 }, lanes(), '1').col).toBe('To Do');
      expect(nb().dropTargetAt({ x: 107, y: 10 }, lanes(), '1').col).toBe('Doing');
      expect(nb().dropTargetAt({ x: 218, y: 10 }, lanes(), '1').col).toBe('Done');
    });

    it('snaps to the nearest lane past either end of the board', () => {
      expect(nb().dropTargetAt({ x: -80, y: 10 }, lanes(), '1').col).toBe('To Do');
      expect(nb().dropTargetAt({ x: 900, y: 10 }, lanes(), '1').col).toBe('Done');
    });

    it('inserts above the first card, between midpoints, and after the last', () => {
      // cards span y 50-90, 90-130, 130-170 -> midpoints 70, 110, 150
      expect(nb().dropTargetAt({ x: 50, y: 60 }, lanes(), 'none').index).toBe(0);
      expect(nb().dropTargetAt({ x: 50, y: 100 }, lanes(), 'none').index).toBe(1);
      expect(nb().dropTargetAt({ x: 50, y: 140 }, lanes(), 'none').index).toBe(2);
      expect(nb().dropTargetAt({ x: 50, y: 400 }, lanes(), 'none').index).toBe(3);
    });

    it('excludes the dragged card from the index, so a same-column drag does not drift', () => {
      // Dragging card 1 leaves [2 (90-130), 3 (130-170)], midpoints 110 and 150.
      // y=100 sits above the first remaining midpoint -> index 0, not 1.
      expect(nb().dropTargetAt({ x: 50, y: 100 }, lanes(), '1').index).toBe(0);
      expect(nb().dropTargetAt({ x: 50, y: 140 }, lanes(), '1').index).toBe(1);
      expect(nb().dropTargetAt({ x: 50, y: 400 }, lanes(), '1').index).toBe(2);
    });

    it('returns index 0 for an empty lane', () => {
      expect(nb().dropTargetAt({ x: 150, y: 300 }, lanes(), '1')).toEqual({ col: 'Doing', index: 0 });
    });

    it('returns null when there are no lanes at all', () => {
      expect(nb().dropTargetAt({ x: 10, y: 10 }, [], '1')).toBeNull();
    });
  });

  describe('autoScrollDx', () => {
    const board = rect(0, 0, 330, 500);

    it('does not scroll away from the edges', () => {
      expect(nb().autoScrollDx(165, board, 56, 18)).toBe(0);
      expect(nb().autoScrollDx(100, board, 56, 18)).toBe(0);
    });

    it('scrolls left near the left edge and right near the right edge', () => {
      expect(nb().autoScrollDx(10, board, 56, 18)).toBeLessThan(0);
      expect(nb().autoScrollDx(320, board, 56, 18)).toBeGreaterThan(0);
    });

    it('ramps with edge proximity', () => {
      const near = Math.abs(nb().autoScrollDx(5, board, 56, 18));
      const far = Math.abs(nb().autoScrollDx(50, board, 56, 18));
      expect(near).toBeGreaterThan(far);
    });

    it('treats an explicit zone of 0 as no auto-scroll', () => {
      expect(nb().autoScrollDx(0, board, 0, 18)).toBe(0);
    });

    it('clamps at max, even past the edge', () => {
      expect(nb().autoScrollDx(0, board, 56, 18)).toBe(-18);
      expect(nb().autoScrollDx(-200, board, 56, 18)).toBe(-18);
      expect(nb().autoScrollDx(999, board, 56, 18)).toBe(18);
    });
  });

  describe('touch drag gesture', () => {
    const LANE_W = 100, LANE_PITCH = 110;
    // Give the board deterministic geometry: lanes at x=0/110/220, cards 40px tall from y=50.
    const stubRects = () => {
      const board = document.getElementById('board')!;
      board.getBoundingClientRect = () => rect(0, 0, 330, 500);
      [...document.querySelectorAll<HTMLElement>('.lane')].forEach((lane, i) => {
        const left = i * LANE_PITCH;
        lane.getBoundingClientRect = () => rect(left, 0, LANE_W, 500);
        [...lane.querySelectorAll<HTMLElement>('.card')].forEach((card, j) => {
          card.getBoundingClientRect = () => rect(left, 50 + j * 40, LANE_W, 40);
        });
      });
    };
    const board = () => document.getElementById('board')!;
    const cardFor = (id: string) => document.querySelector(`.card[data-id="${id}"]`)!;
    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
    const pointer = (type: string, target: Element, x: number, y: number, pointerType = 'touch') => {
      const ev: any = new window.Event(type, { bubbles: true, cancelable: true });
      ev.clientX = x; ev.clientY = y; ev.pointerId = 1; ev.pointerType = pointerType;
      target.dispatchEvent(ev);
    };
    const lift = async (id: string, x: number, y: number) => {
      pointer('pointerdown', cardFor(id), x, y);
      await sleep(nb().LONG_PRESS_MS + 40);
    };
    const moves = () => posts.filter(p => p.url === '/nanban/api/move');

    it('moves a card to another column', async () => {
      stubRects();
      await lift('501', 50, 60);
      expect(document.querySelector('.drag-ghost')).not.toBeNull();
      expect(document.querySelector('.card.lifted')).not.toBeNull();

      pointer('pointermove', board(), 150, 60);
      pointer('pointerup', board(), 150, 60);
      await flush();

      expect(bodyFor('/nanban/api/move')).toMatchObject({
        todo_id: 501, project_id: 1, column: 'Doing', position: 0,
      });
      expect(document.querySelector('.card[data-id="501"]')!.closest('.col')!.getAttribute('data-col'))
        .toBe('Doing');
      expect(document.querySelector('.drag-ghost')).toBeNull();
      expect(document.querySelector('.card.lifted')).toBeNull();
    });

    it('reorders within the same column', async () => {
      stubRects();
      // 501 (y50-90) and 502 (y90-130) both in To Do. Excluding 501, 502's
      // midpoint is 110 — dropping at y=120 puts 501 after it.
      await lift('501', 50, 60);
      pointer('pointermove', board(), 50, 120);
      pointer('pointerup', board(), 50, 120);
      await flush();

      expect(bodyFor('/nanban/api/move')).toMatchObject({
        todo_id: 501, column: 'To Do', position: 1,
      });
    });

    it('opens the detail modal when released before the long press', async () => {
      stubRects();
      pointer('pointerdown', cardFor('501'), 50, 60);
      await sleep(60);
      pointer('pointerup', cardFor('501'), 50, 60);
      cardFor('501').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await flush();

      expect(document.querySelector('.backdrop')).not.toBeNull();
      expect(moves()).toHaveLength(0);
      expect(document.querySelector('.drag-ghost')).toBeNull();
    });

    it('does not open the detail modal after a real drag', async () => {
      stubRects();
      await lift('501', 50, 60);
      pointer('pointermove', board(), 150, 60);
      pointer('pointerup', board(), 150, 60);
      board().dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await flush();

      expect(document.querySelector('.backdrop')).toBeNull();
    });

    it('lets a scroll through when the finger moves before the long press', async () => {
      stubRects();
      pointer('pointerdown', cardFor('501'), 50, 60);
      pointer('pointermove', cardFor('501'), 50, 110); // 50px — a scroll, not a lift
      await sleep(nb().LONG_PRESS_MS + 40);

      expect(document.querySelector('.drag-ghost')).toBeNull();
      pointer('pointerup', board(), 50, 110);
      await flush();
      expect(moves()).toHaveLength(0);
    });

    it('aborts cleanly on pointercancel', async () => {
      stubRects();
      await lift('501', 50, 60);
      pointer('pointermove', board(), 150, 60);
      pointer('pointercancel', board(), 150, 60);
      await flush();

      expect(moves()).toHaveLength(0);
      expect(document.querySelector('.drag-ghost')).toBeNull();
      expect(document.querySelector('.card.lifted')).toBeNull();
      expect(document.querySelector('.drop-line')).toBeNull();
    });

    it('still opens the detail modal when a press is held past the lift but never moved', async () => {
      stubRects();
      // Precision-tapping a small target on glass easily takes longer than 250ms.
      // Holding then releasing without moving is a tap, not a drag.
      await lift('501', 50, 60);
      pointer('pointerup', board(), 50, 60);
      cardFor('501').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await flush();

      expect(moves()).toHaveLength(0);
      expect(document.querySelector('.backdrop')).not.toBeNull();
    });

    it('does not lift the card when the press starts on a control inside it', async () => {
      stubRects();
      const del = cardFor('501').querySelector('.del')!;
      pointer('pointerdown', del, 50, 60);
      await sleep(nb().LONG_PRESS_MS + 40);

      expect(document.querySelector('.drag-ghost')).toBeNull();
      expect(document.querySelector('.card.lifted')).toBeNull();
    });

    it('keeps a pending press alive when another finger touches down and lifts off', async () => {
      stubRects();
      pointer('pointerdown', cardFor('501'), 50, 60);
      // A resting palm or a grip adjustment: a second pointer id arrives and goes
      // before the long press fires. It must not cancel the real one.
      const stray: any = new window.Event('pointerdown', { bubbles: true, cancelable: true });
      stray.clientX = 300; stray.clientY = 400; stray.pointerId = 2; stray.pointerType = 'touch';
      board().dispatchEvent(stray);
      const strayUp: any = new window.Event('pointerup', { bubbles: true, cancelable: true });
      strayUp.clientX = 300; strayUp.clientY = 400; strayUp.pointerId = 2; strayUp.pointerType = 'touch';
      board().dispatchEvent(strayUp);

      await sleep(nb().LONG_PRESS_MS + 40);
      expect(document.querySelector('.drag-ghost')).not.toBeNull();

      pointer('pointerup', board(), 50, 60);
      await flush();
    });

    it('does not let a second finger hijack a pending press onto its own card', async () => {
      stubRects();
      pointer('pointerdown', cardFor('501'), 50, 60);
      const stray: any = new window.Event('pointerdown', { bubbles: true, cancelable: true });
      stray.clientX = 50; stray.clientY = 100; stray.pointerId = 2; stray.pointerType = 'touch';
      cardFor('502').dispatchEvent(stray);
      await sleep(nb().LONG_PRESS_MS + 40);

      // The lift belongs to the finger that started it, on card 501.
      expect(document.querySelectorAll('.drag-ghost')).toHaveLength(1);
      expect(document.querySelector('.card.lifted')!.getAttribute('data-id')).toBe('501');
      pointer('pointerup', board(), 50, 60);
      await flush();
    });

    it('ignores a second finger, leaving no orphaned ghost', async () => {
      stubRects();
      await lift('501', 50, 60);
      // A second finger lands on another card mid-drag. It must not start a rival
      // drag: the first ghost would be orphaned in the DOM and its card left faded.
      pointer('pointerdown', cardFor('502'), 50, 100, 'touch');
      await sleep(nb().LONG_PRESS_MS + 40);
      expect(document.querySelectorAll('.drag-ghost')).toHaveLength(1);

      pointer('pointerup', board(), 50, 100);
      await flush();
      expect(document.querySelectorAll('.drag-ghost')).toHaveLength(0);
      expect(document.querySelectorAll('.card.lifted')).toHaveLength(0);
    });

    it('never starts a touch drag from a mouse pointer', async () => {
      stubRects();
      pointer('pointerdown', cardFor('501'), 50, 60, 'mouse');
      await sleep(nb().LONG_PRESS_MS + 40);

      expect(document.querySelector('.drag-ghost')).toBeNull();
      expect(moves()).toHaveLength(0);
    });

    it('rolls back and toasts when the move fails', async () => {
      stubRects();
      movePostFails = true;
      await lift('501', 50, 60);
      pointer('pointermove', board(), 150, 60);
      pointer('pointerup', board(), 150, 60);
      await flush();

      expect([...document.querySelectorAll('.toast')].at(-1)!.textContent).toContain('Move failed');
      const live = nb().state.cards.find((c: any) => String(c.id) === '501');
      expect(live.column).toBe('To Do');
    });
  });

  describe('detail modal comments', () => {
    const openDetailFor501 = async () => {
      const card = document.querySelector('.card[data-id="501"]')!;
      // A real tap is pointerdown -> pointerup -> click. The board now listens to
      // pointer events, so dispatching a bare click is no longer faithful: the
      // pointerdown is what tells the page a fresh gesture has started.
      tap(card);
      await flush();
      return document.querySelector('.backdrop')!;
    };

    it('posts and renders a new comment, updates the count, and clears the textarea', async () => {
      const modal = await openDetailFor501();
      const ta = modal.querySelector('.comment-input') as HTMLTextAreaElement;
      ta.value = 'ship it';
      (modal.querySelector('.comment-btn') as HTMLButtonElement).click();
      await flush();

      expect(bodyFor('/nanban/api/comment')).toEqual({ project_id: 1, todo_id: 501, content: 'ship it' });
      expect(modal.querySelectorAll('.comment')).toHaveLength(2);
      expect(modal.querySelector('h3')!.textContent).toBe('Comments (2)');
      // The body is re-rendered after posting, so re-query the (fresh) textarea.
      expect((modal.querySelector('.comment-input') as HTMLTextAreaElement).value).toBe('');
    });

    it('does not post empty or whitespace-only text', async () => {
      const modal = await openDetailFor501();
      const ta = modal.querySelector('.comment-input') as HTMLTextAreaElement;
      ta.value = '   \n  ';
      (modal.querySelector('.comment-btn') as HTMLButtonElement).click();
      await flush();

      expect(posts.filter(p => p.url === '/nanban/api/comment')).toHaveLength(0);
    });

    it('toasts on failure and re-enables the button', async () => {
      commentPostFails = true;
      const modal = await openDetailFor501();
      const ta = modal.querySelector('.comment-input') as HTMLTextAreaElement;
      const button = modal.querySelector('.comment-btn') as HTMLButtonElement;
      ta.value = 'ship it';
      button.click();
      await flush();

      expect([...document.querySelectorAll('.toast')].at(-1)!.textContent).toContain('Comment failed');
      expect(button.disabled).toBe(false);
    });
  });

  // Click-only column changes, for drivers that can't drag. No drag events here.
  describe('detail modal column', () => {
    const order = (col: string) =>
      [...document.querySelectorAll(`.col[data-col="${col}"] .card`)].map(c => (c as HTMLElement).dataset.id);
    const openSelect = async (id: string) => {
      tap(document.querySelector(`.card[data-id="${id}"]`)!);
      await flush();
      return document.querySelector('.backdrop .column-select') as HTMLSelectElement;
    };
    const pick = async (select: HTMLSelectElement, col: string) => {
      select.value = col;
      select.dispatchEvent(new window.Event('change', { bubbles: true }));
      await flush();
    };

    it('lists every board column with the current one selected', async () => {
      const select = await openSelect('501');
      expect([...select.options].map(o => o.value)).toEqual(['To Do', 'Doing', 'Done']);
      expect(select.value).toBe('To Do');
      expect(select.getAttribute('aria-label')).toBe('Column');
    });

    it('moves a card to Done through the same move call a drag makes, and closes', async () => {
      await pick(await openSelect('501'), 'Done');
      expect(bodyFor('/nanban/api/move')).toEqual({ todo_id: 501, project_id: 1, column: 'Done', position: 0 });
      expect(order('Done')).toEqual(['501']);
      expect(order('To Do')).toEqual(['502']);
      expect(document.querySelector('.backdrop')).toBeNull();
    });

    it('puts a card at the bottom of a column that is not Done', async () => {
      await pick(await openSelect('501'), 'Doing');
      await pick(await openSelect('502'), 'Doing');
      expect(bodyFor('/nanban/api/move')).toMatchObject({ todo_id: 502, column: 'Doing', position: 1 });
      expect(order('Doing')).toEqual(['501', '502']);
    });

    it('still moves the card while Quick mode has dragging off', async () => {
      const quick = document.getElementById('mode-quick')!;
      quick.click();
      try {
        expect((document.querySelector('.card[data-id="501"]') as HTMLElement).draggable).toBe(false);
        await pick(await openSelect('501'), 'Done');
        expect(bodyFor('/nanban/api/move')).toMatchObject({ todo_id: 501, column: 'Done' });
        expect(order('Done')).toEqual(['501']);
      } finally { quick.click(); }
    });

    it('puts the card back and toasts when the move fails', async () => {
      movePostFails = true;
      await pick(await openSelect('501'), 'Done');
      expect(order('To Do')).toEqual(['501', '502']);
      expect(order('Done')).toEqual([]);
      expect([...document.querySelectorAll('.toast')].at(-1)!.textContent).toContain('Move failed');
    });
  });

  describe('fixed trays', () => {
    const trayNames = () => [...document.querySelectorAll('#shelf .tray-name')].map(t => t.textContent);
    const trayFor = (id: string) => document.querySelector(`#shelf .tray[data-tray="${id}"]`)!;
    const dragEv = (type: string) => new window.Event(type, { bubbles: true, cancelable: true });

    it('loads a saved Wife Discussion tray between Handoff and batches, hiding or chipping its card', async () => {
      fetchMock.mockImplementationOnce(async () =>
        jsonRes({ ...boardFixture(), trays: { 'batch-1': { ids: ['502'] }, wife: { ids: ['501'] } } }),
      );
      await nb().load();

      expect(trayNames()).toEqual(['☀ Upcoming Weekend', '⏪ Work Handoff', '💬 Wife Discussion', '🛒 Errands', 'Ghost assignee']);
      expect(document.querySelector('#shelf')!.lastElementChild!.textContent).toBe('+ New batch');
      expect(trayFor('wife').querySelector('.tray-title')!.textContent).toBe('Known assignees');
      expect(document.querySelector('.card[data-id="501"]')).toBeNull(); // hide-trayed is on by default

      const toggle = document.getElementById('traytoggle')!;
      toggle.click();
      try {
        const chips = [...document.querySelectorAll('.card[data-id="501"] .tray-chip')].map(c => c.textContent);
        expect(chips).toEqual(['💬 Wife']);
      } finally {
        toggle.click();
      }
    });

    it('drops a card into Wife Discussion and persists it under `wife`', async () => {
      document.querySelector('.card[data-id="501"]')!.dispatchEvent(dragEv('dragstart'));
      trayFor('wife').dispatchEvent(dragEv('drop'));
      await flush();

      expect(bodyFor('/nanban/api/trays').trays.wife.ids).toEqual(['501']);
      expect(trayFor('wife').querySelector('.tray-title')!.textContent).toBe('Known assignees');
    });

    it('loads a saved Errands tray, hiding its card or chipping it when trayed cards show', async () => {
      fetchMock.mockImplementationOnce(async () => jsonRes({ ...boardFixture(), trays: { errands: { ids: ['502'] } } }));
      await nb().load();

      expect(trayFor('errands').querySelector('.tray-title')!.textContent).toBe('Ghost assignee');
      expect(document.querySelector('.card[data-id="502"]')).toBeNull(); // hide-trayed is on by default

      const toggle = document.getElementById('traytoggle')!;
      toggle.click();
      try {
        const chips = [...document.querySelectorAll('.card[data-id="502"] .tray-chip')].map(c => c.textContent);
        expect(chips).toEqual(['🛒 Errands']);
      } finally {
        toggle.click();
      }
    });

    it('drops a card into Errands and persists it under `errands`', async () => {
      document.querySelector('.card[data-id="501"]')!.dispatchEvent(dragEv('dragstart'));
      trayFor('errands').dispatchEvent(dragEv('drop'));
      await flush();

      expect(bodyFor('/nanban/api/trays').trays.errands.ids).toEqual(['501']);
      expect(trayFor('errands').querySelector('.tray-title')!.textContent).toBe('Known assignees');
    });
  });

  describe('due dates are calendar days', () => {
    // "YYYY-MM-DD" from Basecamp names a day, not an instant, so it must read the
    // same on either side of UTC. Node re-reads process.env.TZ on assignment.
    const ZONES = ['America/New_York', 'Asia/Tokyo'];
    const savedTZ = process.env.TZ;
    afterEach(() => {
      // Assigning undefined stores the string "undefined", which Node reads as UTC.
      if (savedTZ === undefined) delete process.env.TZ;
      else process.env.TZ = savedTZ;
      vi.useRealTimers();
    });
    const loadDue = async (due_on: string) => {
      fetchMock.mockImplementationOnce(async () => jsonRes({
        ...boardFixture(),
        cards: [{
          id: 7, title: 'Card 7', project_id: 1, project_name: 'Alpha', todolist_id: 101,
          todolist_name: 'Backlog', column: 'To Do', position: 0, due_on, assignees: [],
        }],
      }));
      await nb().load();
      posts.length = 0;
    };
    const badge = () => document.querySelector<HTMLElement>('.card[data-id="7"] .due')!;
    const openDetail = async () => {
      tap(document.querySelector('.card[data-id="7"]')!);
      await flush();
      return document.querySelector('.backdrop .sub')!;
    };

    for (const tz of ZONES) {
      it(`shows the stored day on the card, in the detail view and in Edit (${tz})`, async () => {
        process.env.TZ = tz;
        await loadDue('2026-10-16');
        expect(badge().textContent).toContain('Oct 16');
        expect((await openDetail()).textContent).toContain('due Oct 16');

        (document.querySelector('.backdrop .edit-btn') as HTMLButtonElement).click();
        const form = document.querySelector('.backdrop form') as HTMLFormElement;
        expect(form.due.value).toBe('2026-10-16');
        await submitForm(form);
        expect(bodyFor('/nanban/api/update').due_on).toBe('2026-10-16');
        expect(badge().textContent).toContain('Oct 16');
      });

      it(`is overdue only from the day after it is due (${tz})`, async () => {
        process.env.TZ = tz;
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(2026, 9, 16, 12, 0));
        await loadDue('2026-10-16');
        expect(badge().classList.contains('overdue')).toBe(false);

        vi.setSystemTime(new Date(2026, 9, 17, 0, 1));
        await loadDue('2026-10-16');
        expect(badge().classList.contains('overdue')).toBe(true);
      });
    }
  });

  describe('effort', () => {
    const card = (id: number, list: string, over: Record<string, unknown> = {}) => ({
      id, title: `Card ${id}`, project_id: 1, project_name: 'Alpha',
      todolist_id: id, todolist_name: list, column: 'To Do', position: id,
      due_on: null, assignees: [], ...over,
    });
    // No `effort` key at all: what every board looked like before NANBAN-010.
    const loadCards = async (cards: unknown[], extra: Record<string, unknown> = {}) => {
      fetchMock.mockImplementationOnce(async () => jsonRes({ ...boardFixture(), cards, ...extra }));
      await nb().load();
    };
    // The mark as a reader gets it: its accessible label and its filled-dot count.
    const markIn = (root: Element | null) => {
      const el = root!.querySelector('.effort');
      return el
        ? `${el.getAttribute('role')} ${el.getAttribute('aria-label')} ${el.querySelectorAll('i.on').length}/${el.querySelectorAll('i').length}`
        : null;
    };
    const face = (id: number) => document.querySelector(`.card[data-id="${id}"]`);
    const openDetail = async (id: number) => {
      document.querySelectorAll('.backdrop').forEach(el => el.remove());
      tap(face(id)!);
      await flush();
      return document.querySelector('.backdrop .sub');
    };
    const openEditFor = async (id: number) => {
      await openDetail(id);
      (document.querySelector('.backdrop .edit-btn') as HTMLButtonElement).click();
      return document.querySelector('.backdrop form') as HTMLFormElement;
    };
    const checked = (form: HTMLFormElement) =>
      (form.querySelector('input[name="effort"]:checked') as HTMLInputElement | null)?.value ?? null;

    it('shows no mark on a card without an effort, whatever its list', async () => {
      const lists = ['Clear It — x', 'Do Now — x', 'Deep Work — x', 'Home'];
      await loadCards(lists.map((l, i) => card(i + 1, l)));
      for (const id of [1, 2, 3, 4]) {
        expect(markIn(face(id))).toBeNull();
        expect(face(id)!.textContent).not.toContain('Effort');
        expect(markIn(await openDetail(id))).toBeNull();
      }
    });

    it('shows N of 3 dots filled on the card and in the detail view', async () => {
      await loadCards([card(1, 'Home'), card(2, 'Home'), card(3, 'Home')], { effort: { '1': 1, '2': 2, '3': 3 } });
      const expected = ['img Effort 1 1/3', 'img Effort 2 2/3', 'img Effort 3 3/3'];
      expect([1, 2, 3].map(id => markIn(face(id)))).toEqual(expected);
      for (const id of [1, 2, 3]) {
        const sub = await openDetail(id);
        expect(markIn(sub)).toBe(expected[id - 1]);
        expect(sub!.textContent).not.toContain('Effort');
      }
    });

    it('opens the edit modal with nothing selected, offering exactly 1, 2 and 3', async () => {
      await loadCards([card(4, 'Deep Work — x')]);
      const form = await openEditFor(4);
      const values = [...form.querySelectorAll<HTMLInputElement>('input[name="effort"]')].map(i => i.value);
      expect(values).toEqual(['1', '2', '3']);
      expect(checked(form)).toBeNull();
    });

    it('sends no effort when saving an unscored card without picking one', async () => {
      await loadCards([card(4, 'Home')]);
      await submitForm(await openEditFor(4));
      expect(bodyFor('/nanban/api/update')).not.toHaveProperty('effort');
      expect(markIn(face(4))).toBeNull();
    });

    it('sets effort on an unscored card and shows the dots without a reload', async () => {
      await loadCards([card(4, 'Home')]);
      const form = await openEditFor(4);
      (form.querySelector('input[name="effort"][value="3"]') as HTMLInputElement).click();
      await submitForm(form);

      expect(bodyFor('/nanban/api/update').effort).toBe(3);
      expect(markIn(face(4))).toBe('img Effort 3 3/3');
      expect(markIn(await openDetail(4))).toBe('img Effort 3 3/3');
    });

    it('preselects a stored effort, re-sends it untouched, and changes it', async () => {
      await loadCards([card(4, 'Home')], { effort: { '4': 1 } });
      let form = await openEditFor(4);
      expect(checked(form)).toBe('1');
      await submitForm(form);
      expect(bodyFor('/nanban/api/update').effort).toBe(1);

      form = await openEditFor(4);
      (form.querySelector('input[name="effort"][value="2"]') as HTMLInputElement).click();
      await submitForm(form);
      expect(bodyFor('/nanban/api/update').effort).toBe(2);
      expect(markIn(face(4))).toBe('img Effort 2 2/3');
    });
  });

  describe('Quick and Deep modes', () => {
    const quick = () => document.getElementById('mode-quick') as HTMLButtonElement;
    const deep = () => document.getElementById('mode-deep') as HTMLButtonElement;
    const order = () =>
      [...document.querySelectorAll('.col[data-col="To Do"] .card')].map(c => (c as HTMLElement).dataset.id);
    const past = '2020-01-01';
    const future = '2099-01-01';
    // Saved order 1..6. Stored effort: 1→3, 2→2 (due later), 3→1, 4→2 (overdue),
    // 5→2 (undated); 6 and 7 have none. 7 is overdue, so only the unscored rule puts
    // it after the scored cards, and only the due-date tie-break puts it before 6.
    const effort = { '1': 3, '2': 2, '3': 1, '4': 2, '5': 2 };
    const cards = [
      { id: 1, list: 'Deep Work — x', due: null },
      { id: 2, list: 'Home', due: future },
      { id: 3, list: 'Clear It — x', due: null },
      { id: 4, list: 'Home', due: past },
      { id: 5, list: 'Home', due: null },
      { id: 6, list: 'Home', due: null },
      { id: 7, list: 'Clear It — x', due: past },
    ].map((c, i) => ({
      id: c.id, title: `Card ${c.id}`, project_id: 1, project_name: 'Alpha',
      todolist_id: c.id, todolist_name: c.list, column: 'To Do', position: i,
      due_on: c.due, assignees: [],
    }));

    beforeEach(async () => {
      fetchMock.mockImplementationOnce(async () => jsonRes({ ...boardFixture(), cards, effort }));
      await nb().load();
      posts.length = 0;
    });
    const modesOff = () => {
      if (quick().getAttribute('aria-pressed') === 'true') quick().click();
      if (deep().getAttribute('aria-pressed') === 'true') deep().click();
    };

    it('Quick ranks effort 1 -> 3, unscored last, then overdue/soonest due, undated last, then saved order', () => {
      try {
        quick().click();
        expect(order()).toEqual(['3', '4', '2', '5', '1', '7', '6']);
      } finally { modesOff(); }
    });

    it('Deep ranks effort 3 -> 1, unscored still last, with the same tie-breaks', () => {
      try {
        deep().click();
        expect(order()).toEqual(['1', '4', '2', '5', '3', '7', '6']);
      } finally { modesOff(); }
    });

    it('switches between modes, turns off on a second click, restores the saved order, and sends nothing', () => {
      try {
        expect(order()).toEqual(['1', '2', '3', '4', '5', '6', '7']);
        quick().click();
        deep().click();
        expect(quick().getAttribute('aria-pressed')).toBe('false');
        expect(deep().getAttribute('aria-pressed')).toBe('true');
        deep().click();
        expect(deep().getAttribute('aria-pressed')).toBe('false');
        expect(order()).toEqual(['1', '2', '3', '4', '5', '6', '7']);
        expect(posts).toHaveLength(0);
      } finally { modesOff(); }
    });

    it('turns off dragging, dropping and column sort while on, and back on after', async () => {
      const dragEv = (type: string) => new window.Event(type, { bubbles: true, cancelable: true });
      try {
        quick().click();
        const cardEls = [...document.querySelectorAll<HTMLElement>('.col[data-col="To Do"] .card')];
        expect(cardEls.every(c => !c.draggable)).toBe(true);
        expect(document.querySelector('.col-head .sort')).toBeNull();

        cardEls[0].dispatchEvent(dragEv('dragstart'));
        document.querySelector('.lane[data-col="Doing"]')!.dispatchEvent(dragEv('drop'));
        await flush();
        expect(posts.filter(p => p.url === '/nanban/api/move')).toHaveLength(0);
        cardEls[0].dispatchEvent(dragEv('dragend'));
      } finally { modesOff(); }
      expect(document.querySelector<HTMLElement>('.card')!.draggable).toBe(true);
      expect(document.querySelector('.col-head .sort')).not.toBeNull();
    });

    it('makes a placed batch group undraggable while on', async () => {
      fetchMock.mockImplementationOnce(async () =>
        jsonRes({ ...boardFixture(), cards, effort, trays: { 'batch-1': { ids: ['2', '4'], placed: true } } }),
      );
      await nb().load();
      const head = () => document.querySelector<HTMLElement>('.batch-head')!;
      expect(head().draggable).toBe(true);
      try {
        quick().click();
        expect(head().draggable).toBe(false);
      } finally { modesOff(); }
      expect(head().draggable).toBe(true);
    });
  });

  describe('assignee filter', () => {
    const KEY = 'nanban_assignees';
    const card = (id: number, project_id: number, assignees: string[]) => ({
      id, title: `Card ${id}`, project_id, project_name: project_id === 1 ? 'Alpha' : 'Beta',
      todolist_id: project_id === 1 ? 101 : 201, todolist_name: 'x', column: 'To Do', position: id,
      due_on: null, assignees,
    });
    const cards = [
      card(1, 1, ['Nep Orshiso']),
      card(2, 1, ['Lega Dolicho']),
      card(3, 2, ['Lega Dolicho', 'Nep Orshiso']),
      card(4, 2, []),
    ];
    const loadWith = async () => {
      fetchMock.mockImplementationOnce(async () => jsonRes({ ...boardFixture(), cards: structuredClone(cards) }));
      await nb().load();
    };
    const row = () => document.querySelector('#filters .assignee-row')!;
    const chips = () => [...row().querySelectorAll<HTMLElement>('.chip')];
    const chip = (name: string) => chips().find(c => c.textContent === name)!;
    const projectChip = (name: string) =>
      [...document.querySelectorAll<HTMLElement>('#filters > .chip')].find(c => c.textContent === name)!;
    const shown = () =>
      [...document.querySelectorAll<HTMLElement>('.col[data-col="To Do"] .card')].map(c => c.dataset.id);
    const count = () => document.querySelector('.col[data-col="To Do"] .count')!.textContent;
    const saved = () => JSON.parse(localStorage.getItem(KEY) ?? 'null');

    beforeEach(async () => {
      localStorage.removeItem(KEY);
      await loadWith();
    });
    afterEach(async () => {
      localStorage.removeItem(KEY);
      document.querySelectorAll<HTMLElement>('#filters > .chip').forEach(c => {
        if (c.textContent === 'Clear') c.click();
      });
      await nb().load();
    });

    it('renders one chip per assignee on the cards, sorted, none on, showing every card', () => {
      expect(row().querySelector('.flabel')!.textContent).toBe('Assignee:');
      expect(chips().map(c => c.textContent)).toEqual(['Lega Dolicho', 'Nep Orshiso']);
      expect(chips().some(c => c.classList.contains('on'))).toBe(false);
      expect(shown()).toEqual(['1', '2', '3', '4']);
    });

    it('shows a person\'s own and shared cards, both people together, and everything with none on', () => {
      chip('Nep Orshiso').click();
      expect(shown()).toEqual(['1', '3']);
      expect(count()).toBe('2');
      expect(chip('Nep Orshiso').classList.contains('on')).toBe(true);

      chip('Lega Dolicho').click();
      expect(shown()).toEqual(['1', '2', '3']);

      chip('Nep Orshiso').click();
      expect(shown()).toEqual(['2', '3']);

      chip('Lega Dolicho').click();
      expect(shown()).toEqual(['1', '2', '3', '4']);
      expect(count()).toBe('4');
    });

    it('saves the selection and restores it on load, dropping names no card has', async () => {
      chip('Nep Orshiso').click();
      expect(saved()).toEqual(['Nep Orshiso']);

      localStorage.setItem(KEY, JSON.stringify(['Lega Dolicho', 'Gone Person']));
      await loadWith();
      expect(chip('Lega Dolicho').classList.contains('on')).toBe(true);
      expect(chip('Nep Orshiso').classList.contains('on')).toBe(false);
      expect(shown()).toEqual(['2', '3']);
      expect(saved()).toEqual(['Lega Dolicho']);

      localStorage.setItem(KEY, JSON.stringify(['Gone Person']));
      await loadWith();
      expect(shown()).toEqual(['1', '2', '3', '4']);
      expect(saved()).toEqual([]);
    });

    it('adds a chip for a person newly assigned in the edit modal, without a reload', async () => {
      const c1 = nb().state.cards.find((c: any) => c.id === 1);
      nb().openEdit(c1, null, null);
      const form = document.querySelector('.backdrop form') as HTMLFormElement;
      cbFor(form.querySelector('.assignee-box')!, 'Ava Stone').click();
      fetchMock.mockImplementationOnce(async (url: string, opts?: any) => {
        posts.push({ url: String(url), body: JSON.parse(opts.body) });
        return jsonRes({ title: 'Card 1', due_on: null, effort: null, assignees: ['Ava Stone', 'Nep Orshiso'] });
      });
      await submitForm(form);
      expect(chips().map(c => c.textContent)).toEqual(['Ava Stone', 'Lega Dolicho', 'Nep Orshiso']);
      chip('Ava Stone').click();
      expect(shown()).toEqual(['1']);
    });

    it('keeps an active chip that no card carries any more, so it can still be turned off', async () => {
      const editReturning = async (id: number, assignees: string[]) => {
        nb().openEdit(nb().state.cards.find((c: any) => c.id === id), null, null);
        fetchMock.mockImplementationOnce(async () => jsonRes({ title: `Card ${id}`, due_on: null, effort: null, assignees }));
        await submitForm(document.querySelector('.backdrop form') as HTMLFormElement);
      };
      chip('Lega Dolicho').click();
      await editReturning(2, ['Nep Orshiso']);
      await editReturning(3, ['Nep Orshiso']);
      expect(chip('Lega Dolicho').classList.contains('on')).toBe(true);
      expect(shown()).toEqual([]);
      chip('Lega Dolicho').click();
      expect(shown()).toEqual(['1', '2', '3', '4']);
    });

    it('combines with the project filter, and the project Clear leaves it on', () => {
      chip('Nep Orshiso').click();
      projectChip('Beta').click();
      expect(shown()).toEqual(['3']);

      projectChip('Clear').click();
      expect(shown()).toEqual(['1', '3']);
      expect(chip('Nep Orshiso').classList.contains('on')).toBe(true);
    });
  });

  describe('Done column', () => {
    const order = (col: string) =>
      [...document.querySelectorAll(`.col[data-col="${col}"] .card`)].map(c => (c as HTMLElement).dataset.id);
    const head = (col: string) => document.querySelector(`.col[data-col="${col}"] .col-head`)!;
    const ev = (type: string) => {
      const e: any = new window.Event(type, { bubbles: true, cancelable: true });
      e.dataTransfer = { setData() {} };
      return e;
    };
    // HTML5 drop with no drop line: lands at the end of the lane.
    const drag = async (id: string, toCol: string) => {
      document.querySelector(`.card[data-id="${id}"]`)!.dispatchEvent(ev('dragstart'));
      document.querySelector(`.lane[data-col="${toCol}"]`)!.dispatchEvent(ev('drop'));
      await flush();
    };
    const card = (id: number, column: string, position: number, done_at?: string) => ({
      id, title: `Card ${id}`, project_id: 1, project_name: 'Alpha', todolist_id: 101,
      todolist_name: 'Backlog', column, position, due_on: null, assignees: [],
      ...(done_at ? { done_at } : {}),
    });
    // 601 and 602 were finished before done_at existed. A function, because the
    // board script mutates the card objects it loads.
    const cards = () => [
      card(501, 'To Do', 0),
      card(502, 'To Do', 1),
      card(601, 'Done', 0),
      card(602, 'Done', 1),
      card(603, 'Done', 2, '2026-10-01T09:00:00.000Z'),
      card(604, 'Done', 3, '2026-10-05T09:00:00.000Z'),
    ];
    const effort = { '601': 1, '604': 3 };

    beforeEach(async () => {
      fetchMock.mockImplementationOnce(async () => jsonRes({ ...boardFixture(), cards: cards(), effort }));
      await nb().load();
      posts.length = 0;
    });

    it('lists newest finish first, then undated cards in saved order, in every mode', () => {
      expect(order('Done')).toEqual(['604', '603', '601', '602']);
      for (const m of ['mode-quick', 'mode-deep']) {
        const btn = document.getElementById(m)!;
        btn.click();
        try {
          expect(order('Done')).toEqual(['604', '603', '601', '602']);
        } finally { btn.click(); }
      }
    });

    it('puts a card dropped at the bottom of Done at the top', async () => {
      await drag('501', 'Done');
      expect(bodyFor('/nanban/api/move')).toMatchObject({ todo_id: 501, column: 'Done' });
      expect(order('Done')).toEqual(['501', '604', '603', '601', '602']);
    });

    it('puts a card moved out of Done and back in at the top', async () => {
      await drag('602', 'To Do');
      await drag('602', 'Done');
      expect(order('Done')).toEqual(['602', '604', '603', '601']);
    });

    it('ignores a reorder inside Done', async () => {
      await drag('604', 'Done');
      expect(posts.filter(p => p.url === '/nanban/api/move')).toHaveLength(0);
      expect(order('Done')).toEqual(['604', '603', '601', '602']);
    });

    it('puts a batch moved into Done at the top', async () => {
      fetchMock.mockImplementationOnce(async () =>
        jsonRes({ ...boardFixture(), cards: cards(), effort, trays: { 'batch-1': { ids: ['502'] } } }),
      );
      await nb().load();
      document.querySelector('#shelf .tray[data-tray="batch-1"] .tray-head')!.dispatchEvent(ev('dragstart'));
      document.querySelector('.lane[data-col="Done"]')!.dispatchEvent(ev('drop'));
      await flush();
      expect(bodyFor('/nanban/api/move')).toMatchObject({ todo_id: 502, column: 'Done' });
      expect(order('Done')[0]).toBe('502');
    });

    it('has no sort button, while the other columns keep theirs', () => {
      expect(head('Done').querySelector('.sort')).toBeNull();
      expect(head('To Do').querySelector('.sort')).not.toBeNull();
    });
  });
});
