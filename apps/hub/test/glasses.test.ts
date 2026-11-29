import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildGlassesPage, type SessionAction, type Snapshot } from '@stagehand/shared';
import { LIMITS, pageToSpec, validateSpec, type PageSpec } from '../src/glasses/layout';
import { startPreviewGlasses, startSdkGlasses, detectBridge } from '../src/glasses/runtime';
import { SdkRenderer } from '../src/glasses/sdkRenderer';
import { FakeBridge, FakeWebSocket, T0, flush, makeAlert, makeAnswer, makeHub, makeQuestion, makeSnapshot, type Call } from './helpers';

function runningSnapshot(over: Partial<Snapshot> = {}): Snapshot {
  return makeSnapshot(over, {
    status: 'running',
    timer: {
      startedAt: T0 - 60_000,
      endedAt: null,
      pauses: [],
      workshopExtensionSec: 0,
      sectionExtensionsSec: {},
      currentSectionIndex: 0,
      sectionLog: [{ index: 0, atActiveMs: 0 }],
      firedMilestones: [],
    },
  });
}

function actionRoute(snapshot: () => Snapshot) {
  return (_c: Call) => ({ body: { ok: true, duplicate: false, snapshot: snapshot() } });
}

function specOf(call: { arg: unknown }): PageSpec {
  return call.arg as PageSpec;
}

async function setup(snapshot: Snapshot, routes = {}) {
  let current = snapshot;
  const env = makeHub({
    routes: {
      'POST /api/sessions/sess1/actions': actionRoute(() => current),
      'GET /api/sessions/sess1/snapshot': () => ({ body: current }),
      'GET /api/workshops/w1': () => ({ body: { workshop: current.workshop, currentSession: current.session, clients: [] } }),
      ...routes,
    },
  });
  env.hub.store.set({ live: 'open' });
  env.hub.applySnapshot(snapshot);
  const bridge = new FakeBridge();
  const rt = await startSdkGlasses(env.hub, bridge, 0);
  await rt.controller.render();
  await flush();
  return {
    ...env,
    bridge,
    rt,
    setSnapshot(s: Snapshot) {
      current = s;
      env.hub.applySnapshot(s);
    },
    actionCalls: () => env.fetchMock.calls.filter((c) => c.url.endsWith('/actions')).map((c) => c.body as SessionAction),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  FakeWebSocket.reset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('layout', () => {
  it('fits every SDK limit even for oversized content', () => {
    const s = makeSnapshot({
      alerts: [makeAlert({ title: 'X'.repeat(60), body: 'Y'.repeat(200) })],
      focusAlertId: 'a1',
    });
    const page = buildGlassesPage(s, { page: 'alert', questionIndex: 0 }, { online: true, offlineForMs: 0 }, T0);
    const huge = { ...page, body: 'Z'.repeat(5000), menu: Array.from({ length: 30 }, (_, i) => ({ label: `Item ${i} ${'w'.repeat(80)}`, action: 'back' as const })) };
    const spec = pageToSpec(huge);
    expect(validateSpec(spec)).toEqual([]);
    expect(spec.containerTotalNum).toBeLessThanOrEqual(12);
    expect(spec.textObject.length).toBeLessThanOrEqual(8);
    expect([...spec.textObject, ...spec.listObject].filter((c) => c.isEventCapture === 1)).toHaveLength(1);
    for (const c of [...spec.textObject, ...spec.listObject]) expect(c.containerName.length).toBeLessThanOrEqual(16);
    for (const t of spec.textObject) expect(t.content.length).toBeLessThanOrEqual(LIMITS.maxTextCreate);
    const items = spec.listObject[0]!.itemContainer.itemName;
    expect(items.length).toBeLessThanOrEqual(20);
    for (const i of items) expect(i.length).toBeLessThanOrEqual(64);
  });

  it('keeps the page minimal: a small action at the bottom-left, nothing drawn for "fine"', () => {
    const page = buildGlassesPage(runningSnapshot(), { page: 'home', questionIndex: 0 }, { online: true, offlineForMs: 0 }, T0);
    // One line saying how much time is left, nothing else: no agenda, no section, no cue.
    expect(page.header).toMatch(/^[0-9]+ min$/); // the hourglass before it says "left"
    expect(page.icon).toBeGreaterThan(0);
    expect(page.body).toBe('');
    // The one row: the agenda item coming up (the helper workshop has Welcome → Deploy → Q&A).
    expect(page.menu).toEqual([{ label: 'Next: Deploy', action: 'next_section' }]);
    const spec = pageToSpec({ ...page, menu: [{ label: 'Acknowledge', action: 'ack_alert' }], footer: '' });
    const list = spec.listObject[0]!;
    // The outline wraps the label instead of spanning the display, and sits on the bottom edge.
    expect(list.width).toBeLessThan(576 / 2);
    expect(list.itemContainer.itemWidth).toBe(list.width);
    expect(list.yPosition + list.height).toBe(288);
    expect(list.height).toBe(40);
    expect(list.borderWidth).toBe(0);
    // The dim note sits beside the menu, not under the text.
    const note = spec.textObject.find((t) => t.containerName === 'foot')!;
    expect(note.xPosition).toBeGreaterThan(list.width);
    expect(note.yPosition).toBeGreaterThanOrEqual(list.yPosition);
    // The middle of the view stays empty.
    const body = spec.textObject.find((t) => t.containerName === 'body')!;
    expect(body.yPosition + body.height).toBeLessThanOrEqual(100);
  });

  it('with nothing to do there is no list at all', () => {
    const page = buildGlassesPage(runningSnapshot(), { page: 'home', questionIndex: 0 }, { online: true, offlineForMs: 0 }, T0);
    const spec = pageToSpec({ ...page, menu: [] });
    expect(validateSpec(spec)).toEqual([]);
    // No list, no dot, no outline: the header line takes the taps so double-tap still works.
    expect(spec.listObject).toEqual([]);
    expect(spec.textObject.find((t) => t.containerName === 'hdr')!.isEventCapture).toBe(1);
    expect(spec.containerTotalNum).toBe(4); // three lines of text and the hourglass;
  });

  it('a reminder appears under the time when it is due, for 20 seconds, and never while paused', () => {
    const base = runningSnapshot(); // started 60 s before T0
    const s = { ...base, workshop: { ...base.workshop, settings: { ...base.workshop.settings, reminders: [{ id: 'r1', text: 'Mention the feedback form', atSec: 70 }] } } };
    const at = (ms: number) => buildGlassesPage(s, { page: 'home', questionIndex: 0 }, { online: true, offlineForMs: 0 }, T0 + ms);
    expect(at(9_000).body).toBe(''); // 69 s in: not yet
    expect(at(10_000).body).toBe('Mention the feedback form');
    expect(at(29_000).body).toBe('Mention the feedback form');
    expect(at(30_000).body).toBe(''); // 90 s in: gone
    const paused = { ...s, session: { ...s.session, status: 'paused' as const, timer: { ...s.session.timer, pauses: [{ start: T0 + 5_000, end: null }] } } };
    expect(buildGlassesPage(paused, { page: 'home', questionIndex: 0 }, { online: true, offlineForMs: 0 }, T0 + 15_000).body).toBe('');
  });

  it('agenda: the item coming up is the bottom-left row; Back appears once there is something behind', () => {
    const at = (index: number, status: 'running' | 'paused' = 'running') => {
      const base = runningSnapshot();
      const s = { ...base, session: { ...base.session, status, timer: { ...base.session.timer, currentSectionIndex: index, pauses: status === 'paused' ? [{ start: T0 - 1000, end: null }] : [] } } };
      return buildGlassesPage(s, { page: 'home', questionIndex: 0 }, { online: true, offlineForMs: 0 }, T0).menu.map((m) => `${m.label}=${m.action}`);
    };
    expect(at(0)).toEqual(['Next: Deploy=next_section']);
    expect(at(1)).toEqual(['Next: Q&A=next_section', 'Back: Welcome=prev_section']);
    expect(at(2)).toEqual(['Back: Deploy=prev_section']); // last item: nothing coming up
    expect(at(1, 'paused')).toEqual(['Resume=resume', 'Next: Q&A=next_section', 'Back: Welcome=prev_section']);
    // No agenda, no rows; and a long title is cut to fit the row.
    const none = runningSnapshot();
    const empty = { ...none, workshop: { ...none.workshop, sections: [] } };
    expect(buildGlassesPage(empty, { page: 'home', questionIndex: 0 }, { online: true, offlineForMs: 0 }, T0).menu).toEqual([]);
    const long = { ...none, workshop: { ...none.workshop, sections: [none.workshop.sections[0]!, { id: 'x', title: 'Going through every table class in the library', plannedSec: 60, cue: '' }] } };
    const label = buildGlassesPage(long, { page: 'home', questionIndex: 0 }, { online: true, offlineForMs: 0 }, T0).menu[0]!.label;
    expect(label.length).toBeLessThanOrEqual(32);
    expect(label.startsWith('Next: Going through')).toBe(true);
  });

  it('flags violations', () => {
    const page = buildGlassesPage(null, { page: 'home', questionIndex: 0 }, { online: false, offlineForMs: 0 }, T0);
    const spec = pageToSpec(page);
    spec.textObject[0]!.isEventCapture = 1;
    spec.textObject[1]!.containerName = 'a-very-long-container-name';
    const errs = validateSpec(spec);
    expect(errs.some((e) => e.includes('exactly one'))).toBe(true);
    expect(errs.some((e) => e.includes('name too long'))).toBe(true);
  });
});

describe('SDK glasses renderer', () => {
  it('first render uses createStartUpPageContainer with a valid page (three texts, the menu and the hourglass)', async () => {
    const { bridge } = await setup(makeSnapshot());
    expect(bridge.methods()).toEqual(['createStartUpPageContainer']);
    const spec = specOf(bridge.calls[0]!);
    expect(spec.containerTotalNum).toBe(5);
    expect(validateSpec(spec)).toEqual([]);
    expect(spec.listObject[0]).toMatchObject({ containerID: 4, containerName: 'menu', isEventCapture: 1 });
    expect(spec.textObject.map((t) => t.containerName)).toEqual(['hdr', 'body', 'foot']);
    expect(spec.listObject[0]!.itemContainer.itemName).toContain('Start workshop');
  });

  it('minute ticks only use textContainerUpgrade (never rebuild)', async () => {
    const { bridge, rt } = await setup(runningSnapshot());
    bridge.clear();
    for (let i = 1; i <= 3; i++) {
      vi.setSystemTime(T0 + i * 60_000);
      await rt.controller.render();
    }
    expect(bridge.methods().length).toBeGreaterThan(0);
    expect(bridge.methods().every((m) => m === 'textContainerUpgrade')).toBe(true);
    for (const c of bridge.calls) {
      const a = c.arg as { containerID: number; containerName: string; content: string };
      expect([
        [1, 'hdr'],
        [2, 'body'],
        [3, 'foot'],
      ]).toContainEqual([a.containerID, a.containerName]);
      expect(a.content.length).toBeLessThanOrEqual(2000);
    }
  });

  it('unchanged page sends nothing', async () => {
    const { bridge, rt } = await setup(makeSnapshot());
    bridge.clear();
    await rt.controller.render();
    expect(bridge.calls).toHaveLength(0);
  });

  it('layout change uses rebuildPageContainer', async () => {
    const env = await setup(runningSnapshot());
    env.bridge.clear();
    env.setSnapshot(runningSnapshot({ seq: 2, alerts: [makeAlert()], focusAlertId: 'a1' }));
    await env.rt.controller.render();
    await flush();
    expect(env.bridge.methods()).toContain('rebuildPageContainer');
    expect(env.bridge.methods()).not.toContain('createStartUpPageContainer');
    const spec = specOf(env.bridge.calls.find((c) => c.method === 'rebuildPageContainer')!);
    expect(validateSpec(spec)).toEqual([]);
    expect(spec.listObject[0]!.itemContainer.itemName).toEqual(['Acknowledge', 'Dismiss']);
  });

  it('serialises bridge calls (no concurrent sends)', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const bridge = new FakeBridge();
    const slow = <T>(v: T) =>
      new Promise<T>((r) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        setTimeout(() => {
          inFlight--;
          r(v);
        }, 5);
      });
    bridge.createStartUpPageContainer = () => slow(0);
    bridge.textContainerUpgrade = () => slow(true);
    bridge.rebuildPageContainer = () => slow(true);
    const r = new SdkRenderer(bridge);
    const pages = [1, 2, 3, 4, 5].map((i) => ({ kind: 'home' as const, layoutKey: i % 2 ? 'a' : 'b', header: `h${i}`, body: `b${i}`, footer: 'f', menu: [{ label: 'x', action: 'back' as const }] }));
    await Promise.all(pages.map((p) => r.render(p)));
    await r.idle();
    expect(maxInFlight).toBe(1);
  });

  it('a click with undefined eventType on the list runs the selected menu action', async () => {
    const env = await setup(makeSnapshot());
    env.bridge.emit({ listEvent: { containerID: 4, containerName: 'menu', currentSelectItemName: 'Start workshop' } });
    await flush(10);
    const actions = env.actionCalls();
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ type: 'start' });
    expect(actions[0]!.clientActionId.length).toBeGreaterThanOrEqual(8);
  });

  it('a click with missing index (index 0 omitted by protobuf) selects item 0', async () => {
    const env = await setup(makeSnapshot());
    env.bridge.emit({ listEvent: { containerID: 4, containerName: 'menu' } });
    await flush(10);
    expect(env.actionCalls().map((a) => a.type)).toEqual(['start']);
  });

  it('scroll, foreground-exit and IMU events never trigger actions', async () => {
    const env = await setup(makeSnapshot());
    env.bridge.emit({ listEvent: { containerID: 4, containerName: 'menu', eventType: 1, currentSelectItemIndex: 0 } });
    env.bridge.emit({ listEvent: { containerID: 4, containerName: 'menu', eventType: 2 } });
    env.bridge.emit({ sysEvent: { eventType: 1 } });
    env.bridge.emit({ sysEvent: { eventType: 2 } });
    env.bridge.emit({ textEvent: { eventType: 2 } });
    env.bridge.emit({ sysEvent: { eventType: 5 } });
    env.bridge.emit({ sysEvent: { imuData: { x: 1, y: 2, z: 3 } } });
    await flush(10);
    expect(env.actionCalls()).toHaveLength(0);
    expect(env.bridge.methods()).not.toContain('shutDownPageContainer');
  });

  it('double-tap on the home page opens the system exit dialog (mode 1)', async () => {
    const env = await setup(makeSnapshot());
    env.bridge.emit({ sysEvent: { eventType: 3 } });
    await flush(10);
    const exits = env.bridge.calls.filter((c) => c.method === 'shutDownPageContainer');
    expect(exits).toEqual([{ method: 'shutDownPageContainer', arg: 1 }]);
  });

  it('after the exit dialog is requested, drawing pauses (no fighting the system overlay) then resumes with a rebuild', async () => {
    const env = await setup(runningSnapshot());
    env.bridge.emit({ sysEvent: { eventType: 3 } });
    await flush(10);
    env.bridge.clear();
    vi.setSystemTime(T0 + 2000);
    await env.rt.controller.render();
    expect(env.bridge.calls).toHaveLength(0);
    vi.setSystemTime(T0 + 12_000);
    await env.rt.controller.render();
    // The page may have been closed by the exit dialog: a fresh startup page is tried first (a rebuild follows if one still exists).
    expect(env.bridge.methods()[0]).toBe('createStartUpPageContainer');
  });

  it('double-tap on a non-root page goes home instead of exiting', async () => {
    const env = await setup(runningSnapshot({ alerts: [makeAlert()], focusAlertId: 'a1' }));
    expect(env.rt.controller.viewState.page).toBe('alert');
    env.bridge.clear();
    env.bridge.emit({ textEvent: { eventType: 3 } });
    await flush(10);
    expect(env.rt.controller.viewState.page).toBe('home');
    expect(env.bridge.methods()).toContain('rebuildPageContainer');
    expect(env.bridge.methods()).not.toContain('shutDownPageContainer');
  });

  it('auto-focuses a new alert once; count updates do not steal focus again; recurrence does', async () => {
    const env = await setup(runningSnapshot());
    const c = env.rt.controller;
    expect(c.viewState.page).toBe('home');
    env.setSnapshot(runningSnapshot({ seq: 2, alerts: [makeAlert()], focusAlertId: 'a1' }));
    expect(c.viewState.page).toBe('alert');
    await c.handleInput({ type: 'double' }); // teacher goes back home
    expect(c.viewState.page).toBe('home');
    env.setSnapshot(runningSnapshot({ seq: 3, alerts: [makeAlert({ distinctAuthorCount: 5, revision: 2 })], focusAlertId: 'a1' }));
    expect(c.viewState.page).toBe('home');
    env.setSnapshot(runningSnapshot({ seq: 4, alerts: [makeAlert({ recurrence: 1, revision: 3 })], focusAlertId: 'a1' }));
    expect(c.viewState.page).toBe('alert');
  });

  it('Acknowledge posts ack_alert for the focused alert, then returns home', async () => {
    const env = await setup(runningSnapshot({ alerts: [makeAlert()], focusAlertId: 'a1' }));
    expect(env.rt.controller.viewState.page).toBe('alert');
    env.bridge.emit({ listEvent: { containerID: 4, containerName: 'menu', currentSelectItemIndex: 0, currentSelectItemName: 'Acknowledge' } });
    await flush(10);
    const actions = env.actionCalls();
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ type: 'ack_alert', alertId: 'a1' });
    expect(typeof actions[0]!.clientActionId).toBe('string');
    expect(env.rt.controller.viewState.page).toBe('home');
  });

  it('uses only focusAlertId: ordinary questions (focus null) never reach the glasses', async () => {
    const env = await setup(runningSnapshot({ alerts: [makeAlert({ id: 'qa', category: 'question', title: 'How to deploy?' })], focusAlertId: null }));
    expect(env.rt.controller.viewState.page).toBe('home');
    const page = env.rt.controller.ui.get().page!;
    expect(page.menu.some((m) => m.action === 'open_alert')).toBe(false);
    expect(page.footer).not.toMatch(/alert/);
  });

  it('Save question and Dismiss map to the right actions', async () => {
    const blocker = runningSnapshot({ alerts: [makeAlert({ category: 'shared_blocker', title: 'Deploy fails' })], focusAlertId: 'a1' });
    const env = await setup(blocker);
    await env.rt.controller.run('save_question');
    await env.rt.controller.run('open_alert');
    await env.rt.controller.run('dismiss_alert');
    const actions = env.actionCalls();
    expect(actions.map((a) => a.type)).toEqual(['save_question', 'dismiss_alert']);
    expect(actions[0]).toMatchObject({ alertId: 'a1', text: null });
    expect(actions[0]!.clientActionId).not.toBe(actions[1]!.clientActionId);
  });

  describe('answer drafts', () => {
    const withDraft = (over = {}) =>
      runningSnapshot({ alerts: [makeAlert({ category: 'repeated_question', title: 'How to deploy?', answer: makeAnswer(over) })], focusAlertId: 'a1' });

    it('shows "Post answer" first; tapping it sends approve_answer (no text) and confirms honestly', async () => {
      const posting = runningSnapshot({ seq: 5, alerts: [makeAlert({ category: 'repeated_question', title: 'How to deploy?', answer: makeAnswer({ status: 'posting' }) })], focusAlertId: 'a1' });
      const env = await setup(withDraft(), { 'POST /api/sessions/sess1/actions': () => ({ body: { ok: true, duplicate: false, snapshot: posting } }) });
      const page = env.rt.controller.ui.get().page!;
      expect(page.menu.map((m) => m.label)).toEqual(['Post answer', 'Acknowledge', 'Skip answer', 'Dismiss']);
      env.bridge.emit({ listEvent: { containerID: 4, containerName: 'menu', currentSelectItemName: 'Post answer' } });
      await flush(10);
      const sent = env.actionCalls();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ type: 'approve_answer', alertId: 'a1' });
      expect(sent[0]).not.toHaveProperty('text');
      // Stays on the alert; the transient footer says it was queued, not posted.
      expect(env.rt.controller.viewState.page).toBe('alert');
      expect(env.rt.controller.ui.get().page!.footer).toBe('Done: Answer sent to chat queue');
      // Later the extension confirms: the shared view-model footer says so.
      vi.setSystemTime(T0 + 4000);
      env.setSnapshot(runningSnapshot({ seq: 6, alerts: [makeAlert({ category: 'repeated_question', title: 'How to deploy?', answer: makeAnswer({ status: 'posted' }) })], focusAlertId: 'a1' }));
      await env.rt.controller.render();
      expect(env.rt.controller.ui.get().page!.footer).toBe('Answer posted');
    });

    it('"Skip answer" sends skip_answer and keeps the alert in view', async () => {
      const env = await setup(withDraft());
      await env.rt.controller.run('skip_answer');
      expect(env.actionCalls()).toEqual([expect.objectContaining({ type: 'skip_answer', alertId: 'a1' })]);
      expect(env.rt.controller.ui.get().page!.footer).toBe('Done: Answer skipped');
      expect(env.rt.controller.viewState.page).toBe('alert');
    });

    it('never approves a draft that is not ready', async () => {
      const env = await setup(withDraft({ status: 'drafting', text: null, glassesText: null }));
      expect(env.rt.controller.ui.get().page!.menu.map((m) => m.action)).not.toContain('approve_answer');
      await env.rt.controller.run('approve_answer');
      await env.rt.controller.run('skip_answer');
      expect(env.actionCalls()).toHaveLength(0);
    });
  });

  it('question actions use the current open question', async () => {
    const env = await setup(runningSnapshot({ savedQuestions: [makeQuestion(), makeQuestion({ id: 'q2', text: 'Second?' })] }));
    await env.rt.controller.run('open_questions');
    await env.rt.controller.run('question_next');
    await env.rt.controller.run('question_answered');
    expect(env.actionCalls()[0]).toMatchObject({ type: 'question_status', questionId: 'q2', status: 'answered' });
  });

  it('retries a failed action with the same clientActionId', async () => {
    let n = 0;
    const s = makeSnapshot();
    const env = await setup(s, {
      'POST /api/sessions/sess1/actions': () => (++n === 1 ? 'network-error' : { body: { ok: true, duplicate: false, snapshot: s } }),
    });
    await env.rt.controller.run('start');
    const actions = env.actionCalls();
    expect(actions).toHaveLength(2);
    expect(actions[0]!.clientActionId).toBe(actions[1]!.clientActionId);
  });

  it('reports a failed SDK render as lastRenderOk=false (and over the socket)', async () => {
    const env = makeHub({ routes: { 'GET /api/workshops/w1': () => ({ body: { workshop: makeSnapshot().workshop, currentSession: makeSnapshot().session, clients: [] } }), 'GET /api/sessions/sess1/snapshot': () => ({ body: makeSnapshot() }) } });
    env.hub.start();
    FakeWebSocket.last.accept(makeSnapshot());
    const bridge = new FakeBridge();
    bridge.createResult = 2; // oversize
    bridge.rebuildResult = false;
    const rt = await startSdkGlasses(env.hub, bridge, 0);
    await rt.controller.render();
    await flush(10);
    expect(env.hub.state.glasses).toMatchObject({ renderMode: 'sdk', bridge: true, lastRenderOk: false });
    expect(env.hub.state.glassesError).toMatch(/oversize/);
    const statuses = FakeWebSocket.last.sent.filter((m) => (m as { type: string }).type === 'client_status') as { glasses: { lastRenderOk: boolean; renderMode: string } }[];
    expect(statuses.at(-1)!.glasses).toMatchObject({ renderMode: 'sdk', lastRenderOk: false });
    // and success afterwards is reported as ok
    bridge.createResult = 0;
    vi.setSystemTime(T0 + 1000);
    await rt.controller.render();
    await flush(10);
    expect(env.hub.state.glasses?.lastRenderOk).toBe(true);
    env.hub.stop();
  });

  it('a failed text upgrade forces a rebuild on the next render', async () => {
    const env = await setup(runningSnapshot());
    env.bridge.upgradeResult = false;
    vi.setSystemTime(T0 + 60_000);
    await env.rt.controller.render();
    expect(env.hub.state.glasses?.lastRenderOk).toBe(false);
    env.bridge.upgradeResult = true;
    env.bridge.clear();
    vi.setSystemTime(T0 + 120_000);
    await env.rt.controller.render();
    expect(env.bridge.methods()).toEqual(['rebuildPageContainer']);
    expect(env.hub.state.glasses?.lastRenderOk).toBe(true);
  });

  it('FOREGROUND_ENTER refetches the snapshot and re-renders', async () => {
    const env = await setup(makeSnapshot());
    env.fetchMock.calls.length = 0;
    env.bridge.clear();
    env.bridge.emit({ sysEvent: { eventType: 4 } });
    await flush(15);
    expect(env.fetchMock.calls.some((c) => c.url.endsWith('/api/sessions/sess1/snapshot'))).toBe(true);
    expect(env.bridge.methods()).toContain('createStartUpPageContainer');
  });

  it('SYSTEM_EXIT unsubscribes from bridge events', async () => {
    const env = await setup(makeSnapshot());
    expect(env.bridge.listenerCount).toBe(1);
    env.bridge.emit({ sysEvent: { eventType: 7 } });
    expect(env.bridge.listenerCount).toBe(0);
  });
});

describe('preview mode', () => {
  it('reports renderMode preview, never sdk', async () => {
    const env = makeHub();
    env.hub.applySnapshot(makeSnapshot());
    const rt = startPreviewGlasses(env.hub, 0);
    await rt.controller.render();
    expect(env.hub.state.glasses).toMatchObject({ renderMode: 'preview', bridge: false });
    // emulated input runs the same state machine
    await rt.controller.handleInput({ type: 'click' });
    await flush(5);
    expect(env.fetchMock.calls.some((c) => c.url.endsWith('/actions'))).toBe(true);
    rt.dispose();
  });

  it('detectBridge times out to null when no bridge exists', async () => {
    vi.useRealTimers();
    const r = await detectBridge(20, () => new Promise(() => undefined), () => true);
    expect(r).toBeNull();
  });

  it('detectBridge ignores the SDK bridge when no host transport is injected (plain browser)', async () => {
    vi.useRealTimers();
    const fake = {} as never;
    expect(await detectBridge(60, () => Promise.resolve(fake), () => false)).toBeNull();
    expect(await detectBridge(60, () => Promise.resolve(fake), () => true)).toBe(fake);
  });
});

describe('hourglass', () => {
  it('sand level follows the time left and the icon is a legal image container', async () => {
    const { hourglassLevel, hourglassGray8, HOURGLASS } = await import('@stagehand/shared');
    expect(hourglassLevel(3600_000, 3600_000)).toBe(8);
    expect(hourglassLevel(1800_000, 3600_000)).toBe(4);
    expect(hourglassLevel(1, 3600_000)).toBe(1);
    expect(hourglassLevel(-5, 3600_000)).toBe(0);
    const full = hourglassGray8(8);
    const empty = hourglassGray8(0);
    expect(full).toHaveLength(HOURGLASS.width * HOURGLASS.height);
    expect(new Set(full)).toEqual(new Set([0, 255])); // on or off only, no anti-aliasing
    // Same amount of sand whichever bulb holds it, give or take the falling grain.
    const lit = (a: number[]) => a.filter((v) => v).length;
    expect(Math.abs(lit(full) - lit(empty))).toBeLessThan(40);
    const page = buildGlassesPage(runningSnapshot(), { page: 'home', questionIndex: 0 }, { online: true, offlineForMs: 0 }, T0);
    const spec = pageToSpec(page);
    expect(validateSpec(spec)).toEqual([]);
    expect(spec.imageObject).toHaveLength(1);
    const hdr = spec.textObject.find((t) => t.containerName === 'hdr')!;
    expect(hdr.xPosition).toBeGreaterThanOrEqual(spec.imageObject[0]!.width); // the number sits beside the icon
    // Alert pages have no icon: the headline starts at the edge.
    const alertPage = buildGlassesPage(runningSnapshot({ alerts: [makeAlert()], focusAlertId: 'a1' }), { page: 'alert', questionIndex: 0 }, { online: true, offlineForMs: 0 }, T0);
    expect(pageToSpec(alertPage).imageObject).toEqual([]);
  });
});
