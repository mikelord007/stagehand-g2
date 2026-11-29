import { useEffect, useState } from 'react';
import type { Snapshot, WorkshopSummary } from '@stagehand/shared';
import { AlertsPanel, MilestoneToast } from './components/Alerts';
import { GlassesPreview, GlassesSdkPanel } from './components/GlassesPanel';
import { ConnectionBanner, StatusBar } from './components/StatusBar';
import { Countdown, SessionControls } from './components/Timer';
import { Button, Empty, ErrorNote, useTask } from './components/ui';
import type { GlassesRuntime } from './glasses/runtime';
import { AgendaScreen } from './screens/Agenda';
import { CalendarScreen } from './screens/Calendar';
import { DataScreen } from './screens/Data';
import { MaterialsScreen } from './screens/Materials';
import { Onboarding } from './screens/Onboarding';
import { FollowLine, PairingScreen } from './screens/Pairing';
import { QuestionsScreen } from './screens/Questions';
import { SettingsScreen } from './screens/Settings';
import { useHub, useHubState, useServerNow } from './store/context';

type Tab = 'live' | 'questions' | 'agenda' | 'materials' | 'calendar' | 'settings' | 'pairing' | 'data';

const TABS: { id: Tab; label: string; ownerOnly?: boolean }[] = [
  { id: 'live', label: 'Live' },
  { id: 'questions', label: 'Questions' },
  { id: 'agenda', label: 'Agenda' },
  { id: 'materials', label: 'Materials' },
  { id: 'calendar', label: 'Calendar', ownerOnly: true },
  { id: 'settings', label: 'Settings' },
  { id: 'pairing', label: 'Pairing', ownerOnly: true },
  { id: 'data', label: 'Data' },
];

export function App({ runtime }: { runtime: GlassesRuntime | null }) {
  const hub = useHub();
  const st = useHubState();
  return (
    <>
      {!st.config.onboarded || !hub.isReady() ? <Onboarding /> : <Main runtime={runtime} />}
      <NoticeToast />
    </>
  );
}

function NoticeToast() {
  const hub = useHub();
  const { notice } = useHubState();
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => hub.clearNotice(notice.id), 5000);
    return () => clearTimeout(t);
  }, [notice, hub]);
  if (!notice) return null;
  return (
    <p className={`toast toast-${notice.tone}`} role="status">
      {notice.text}
    </p>
  );
}

function Main({ runtime }: { runtime: GlassesRuntime | null }) {
  const st = useHubState();
  const [tab, setTab] = useState<Tab>('live');
  const tabs = TABS.filter((t) => !t.ownerOnly || st.config.role === 'owner');
  const openAlerts = st.snapshot?.alerts.filter((a) => a.status === 'open').length ?? 0;
  const openQs = st.snapshot?.savedQuestions.filter((q) => q.status === 'open').length ?? 0;
  return (
    <div className="app">
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <div className="topbar-id">
          <p className="brand">Stagehand</p>
          {st.config.role === 'owner' ? (
            <WorkshopSwitcher current={st.snapshot?.workshop.id ?? st.config.workshopId} currentTitle={st.snapshot?.workshop.title ?? st.config.workshopTitle} />
          ) : (
            <p className="workshop-name">{st.snapshot?.workshop.title ?? st.config.workshopTitle ?? (st.noWorkshop ? 'No workshop yet' : 'Workshop')}</p>
          )}
        </div>
        <nav aria-label="Sections">
          <ul className="nav">
            {tabs.map((t) => (
              <li key={t.id}>
                <button type="button" className={`nav-btn ${tab === t.id ? 'is-active' : ''}`} aria-current={tab === t.id ? 'page' : undefined} onClick={() => setTab(t.id)}>
                  {t.label}
                  {t.id === 'live' && openAlerts ? <span className="count count-alert">{openAlerts}<span className="sr-only"> open alerts</span></span> : null}
                  {t.id === 'questions' && openQs ? <span className="count">{openQs}<span className="sr-only"> open questions</span></span> : null}
                </button>
              </li>
            ))}
          </ul>
        </nav>
      </header>
      <StatusBar />
      <ConnectionBanner />
      <main id="main" className="content">
        <TabBody tab={tabs.some((t) => t.id === tab) ? tab : 'live'} runtime={runtime} onOpenWorkshop={() => setTab('live')} />
      </main>
    </div>
  );
}

function TabBody({ tab, runtime, onOpenWorkshop }: { tab: Tab; runtime: GlassesRuntime | null; onOpenWorkshop: () => void }) {
  const hub = useHub();
  const st = useHubState();
  const snap = st.snapshot;
  const newRun = useTask(() => hub.newSession());
  // Calendar import does not depend on the current workshop's run.
  if (tab === 'calendar') return <CalendarScreen onOpenWorkshop={onOpenWorkshop} />;
  // Devices are paired to the account, not to one workshop.
  if (tab === 'pairing') return <PairingScreen />;
  if (!snap) {
    if (st.noWorkshop) {
      return (
        <Empty title="Waiting for a workshop">
          <p>Create or import one on your computer. This phone switches to it automatically — no need to pair again.</p>
        </Empty>
      );
    }
    if (st.noSession) {
      return (
        <Empty title="No active run for this workshop">
          <p>The previous run ended. Start a new run to use the timer and receive alerts.</p>
          <Button tone="primary" onClick={() => void newRun.run()} busy={newRun.pending}>
            Start a new run
          </Button>
          <ErrorNote error={newRun.error} />
        </Empty>
      );
    }
    return (
      <div className="loading" role="status" aria-live="polite">
        {st.loadError ? 'Waiting for the server…' : 'Loading workshop…'}
      </div>
    );
  }
  switch (tab) {
    case 'live':
      return <LiveScreen snapshot={snap} runtime={runtime} />;
    case 'questions':
      return <QuestionsScreen snapshot={snap} />;
    case 'agenda':
      return <AgendaScreen snapshot={snap} />;
    case 'materials':
      return <MaterialsScreen snapshot={snap} />;
    case 'settings':
      return <SettingsScreen snapshot={snap} />;
    case 'data':
      return <DataScreen snapshot={snap} />;
  }
}

function LiveScreen({ snapshot, runtime }: { snapshot: Snapshot; runtime: GlassesRuntime | null }) {
  const now = useServerNow();
  return (
    <div className="live">
      <div className="live-time">
        <Countdown snapshot={snapshot} />
        <MilestoneToast snapshot={snapshot} serverNow={now} />
        <SessionControls snapshot={snapshot} />
        <FollowLine />
      </div>
      <div className="live-alerts">
        <AlertsPanel snapshot={snapshot} />
      </div>
      <div className="live-glasses">
        {runtime ? (
          runtime.mode === 'sdk' ? (
            <GlassesSdkPanel controller={runtime.controller} />
          ) : (
            <GlassesPreview controller={runtime.controller} />
          )
        ) : (
          <p className="muted">Looking for the Even app bridge…</p>
        )}
      </div>
    </div>
  );
}

const NEW_WORKSHOP = '__new__';

/** Owner: switch between workshops (paired devices follow, unless another run is live) or start a new one. */
function WorkshopSwitcher({ current, currentTitle }: { current: string | null; currentTitle: string | null }) {
  const hub = useHub();
  const [list, setList] = useState<WorkshopSummary[] | null>(null);
  const load = () => {
    hub.api.listWorkshops().then(setList, () => setList(null));
  };
  useEffect(load, [hub, current]);
  const options = list ?? (current ? [{ workshop: { id: current, title: currentTitle ?? 'Workshop' } } as WorkshopSummary] : []);
  return (
    <label className="workshop-switch">
      <span className="sr-only">Workshop</span>
      <select
        className="workshop-name"
        value={current ?? ''}
        onFocus={load}
        onChange={(e) => {
          const id = e.target.value;
          if (id === NEW_WORKSHOP) {
            hub.updateConfig({ workshopId: null, workshopTitle: null, onboarded: false });
            return;
          }
          const w = options.find((o) => o.workshop.id === id);
          if (w) hub.updateConfig({ workshopId: w.workshop.id, workshopTitle: w.workshop.title });
        }}
      >
        {current ? null : <option value="">Choose a workshop</option>}
        {options.map((o) => (
          <option key={o.workshop.id} value={o.workshop.id}>
            {o.workshop.title}
          </option>
        ))}
        <option value={NEW_WORKSHOP}>+ New or import from calendar…</option>
      </select>
    </label>
  );
}
