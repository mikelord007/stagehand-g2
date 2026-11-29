import { useEffect, useState } from 'react';
import type { Snapshot, WorkshopSummary } from '@stagehand/shared';
import { AlertsPanel, MilestoneToast } from './components/Alerts';
import { GlassesPreview, GlassesSdkPanel } from './components/GlassesPanel';
import { ConnectionBanner, StatusLine } from './components/StatusBar';
import { Countdown, SessionControls } from './components/Timer';
import { Button, Empty, ErrorNote, Icon, Loading, Logo, Sheet, useTask } from './components/ui';
import type { GlassesRuntime } from './glasses/runtime';
import { CalendarScreen } from './screens/Calendar';
import { Onboarding } from './screens/Onboarding';
import { FollowLine } from './screens/Pairing';
import { PlanScreen } from './screens/Plan';
import { QuestionsScreen } from './screens/Questions';
import { SettingsScreen } from './screens/Settings';
import { useHub, useHubState, useServerNow } from './store/context';

type Tab = 'live' | 'questions' | 'plan' | 'calendar';
/** Settings is not a tab: it opens from the header and has its own way back. */
type View = Tab | 'settings';

const TABS: { id: Tab; label: string }[] = [
  { id: 'live', label: 'Live' },
  { id: 'questions', label: 'Questions' },
  { id: 'plan', label: 'Plan' },
  { id: 'calendar', label: 'Calendar' },
];

/** How long a notice stays: long enough to read an error, short for a plain confirmation. */
const NOTICE_MS = { info: 3000, error: 5000 } as const;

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
    const t = setTimeout(() => hub.clearNotice(notice.id), notice.tone === 'error' ? NOTICE_MS.error : NOTICE_MS.info);
    return () => clearTimeout(t);
  }, [notice, hub]);
  if (!notice) return null;
  return (
    <p className={`toast toast-${notice.tone}`} role="status">
      {notice.tone === 'error' ? <Icon name="alert" /> : null}
      <span>{notice.text}</span>
    </p>
  );
}

function Main({ runtime }: { runtime: GlassesRuntime | null }) {
  const st = useHubState();
  const [tab, setTab] = useState<Tab>('live');
  const [settings, setSettings] = useState(false);
  const view: View = settings ? 'settings' : tab;
  const openAlerts = st.snapshot?.alerts.filter((a) => a.status === 'open').length ?? 0;
  const openQs = st.snapshot?.savedQuestions.filter((q) => q.status === 'open').length ?? 0;
  const openTab = (t: Tab) => {
    setTab(t);
    setSettings(false);
  };
  return (
    <div className="app">
      <a className="skip" href="#main">
        Skip to content
      </a>
      <div className="app-head">
        {/* Nav header: the title is centred; a back arrow on the left of a sub-page, at most one icon on the right. */}
        {settings ? (
          <header className="topbar">
            <button type="button" className="icon-btn" aria-label="Back" onClick={() => setSettings(false)}>
              <Icon name="back" />
            </button>
            <p className="topbar-title" aria-hidden="true">
              Settings
            </p>
            <span className="topbar-side" />
          </header>
        ) : (
          <>
            <header className="topbar">
              <p className="brand topbar-side">
                <Logo size={24} />
                <span className="brand-word">Stagehand</span>
              </p>
              <WorkshopSwitcher current={st.snapshot?.workshop.id ?? st.config.workshopId} currentTitle={st.snapshot?.workshop.title ?? st.config.workshopTitle} />
              <button type="button" className="icon-btn" aria-label="Settings" onClick={() => setSettings(true)}>
                <Icon name="gear" />
              </button>
            </header>
            {/* The Even app owns the bottom of the screen, so the sections are a row of tabs under the header. */}
            <nav className="tabbar" aria-label="Sections">
              <ul className="nav">
                {TABS.map((t) => (
                  <li key={t.id}>
                    <button type="button" className={`nav-btn ${tab === t.id ? 'is-active' : ''}`} aria-current={tab === t.id ? 'page' : undefined} onClick={() => openTab(t.id)}>
                      {t.label}
                      {t.id === 'live' && openAlerts ? <span className="count count-alert">{openAlerts}<span className="sr-only"> open alerts</span></span> : null}
                      {t.id === 'questions' && openQs ? <span className="count">{openQs}<span className="sr-only"> open questions</span></span> : null}
                    </button>
                  </li>
                ))}
              </ul>
            </nav>
          </>
        )}
      </div>
      <main id="main" className="content">
        <ConnectionBanner />
        {view === 'live' ? <StatusLine /> : null}
        <div className="tab-body" key={view}>
          <TabBody tab={view} runtime={runtime} onOpenWorkshop={() => openTab('live')} />
        </div>
      </main>
    </div>
  );
}

function TabBody({ tab, runtime, onOpenWorkshop }: { tab: View; runtime: GlassesRuntime | null; onOpenWorkshop: () => void }) {
  const st = useHubState();
  const snap = st.snapshot;
  // Calendar import does not depend on the current workshop's run.
  if (tab === 'calendar') return <CalendarScreen onOpenWorkshop={onOpenWorkshop} />;
  // Devices belong to the account, so Settings works without a run; its workshop sections wait for one.
  if (tab === 'settings') return <SettingsScreen snapshot={snap} waiting={<NoSnapshot />} />;
  if (!snap) return <NoSnapshot />;
  switch (tab) {
    case 'live':
      return <LiveScreen snapshot={snap} runtime={runtime} />;
    case 'questions':
      return <QuestionsScreen snapshot={snap} />;
    case 'plan':
      return <PlanScreen snapshot={snap} />;
  }
}

/** Why there is nothing to show yet, and the one thing to do about it. */
function NoSnapshot() {
  const hub = useHub();
  const st = useHubState();
  const newRun = useTask(() => hub.newSession());
  if (st.noWorkshop) {
    return (
      <Empty title="No workshop yet" icon="calendar">
        <p>Create one, or import it from your calendar. Every device signed in to your account switches to it by itself.</p>
        <Button tone="primary" onClick={() => hub.updateConfig({ workshopId: null, workshopTitle: null, onboarded: false })}>
          Create a workshop
        </Button>
      </Empty>
    );
  }
  if (st.noSession) {
    return (
      <Empty title="No active run for this workshop" icon="info">
        <p>The previous run ended. Start a new run to use the timer and receive alerts.</p>
        <Button tone="primary" onClick={() => void newRun.run()} busy={newRun.pending}>
          Start a new run
        </Button>
        <ErrorNote error={newRun.error} />
      </Empty>
    );
  }
  return (
    <Loading>{st.loadError ? 'Waiting for the server…' : 'Loading workshop…'}</Loading>
  );
}

function LiveScreen({ snapshot, runtime }: { snapshot: Snapshot; runtime: GlassesRuntime | null }) {
  const now = useServerNow();
  return (
    <div className="live">
      <div className="live-time">
        <Countdown snapshot={snapshot} />
        <MilestoneToast snapshot={snapshot} serverNow={now} />
        <SessionControls snapshot={snapshot} />
        {/* Only worth a line here when the devices are somewhere else; the full line lives in Settings. */}
        <FollowLine onlyWhenElsewhere />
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
          <p className="muted">Looking for the Even app…</p>
        )}
      </div>
    </div>
  );
}

/**
 * The workshop in the centre of the header. A tap opens the list: switch between workshops
 * (every device follows, unless another run is live) or start a new one.
 */
function WorkshopSwitcher({ current, currentTitle }: { current: string | null; currentTitle: string | null }) {
  const hub = useHub();
  const [list, setList] = useState<WorkshopSummary[] | null>(null);
  const [open, setOpen] = useState(false);
  const load = () => {
    hub.api.listWorkshops().then(setList, () => setList(null));
  };
  useEffect(load, [hub, current]);
  const title = current ? (list?.find((o) => o.workshop.id === current)?.workshop.title ?? currentTitle ?? 'Workshop') : list && list.length === 0 ? 'No workshop yet' : 'Choose a workshop';
  return (
    <>
      <button
        type="button"
        className="workshop-switch"
        aria-haspopup="dialog"
        aria-label={`Workshop: ${title}`}
        onClick={() => {
          load();
          setOpen(true);
        }}
      >
        <span className="workshop-name">{title}</span>
      </button>
      {open ? (
        <Sheet title="Workshops" closeButton onClose={() => setOpen(false)}>
          {list && list.length ? (
            <ul className="pick-rows" aria-label="Workshops">
              {list.map((o) => (
                <li key={o.workshop.id}>
                  <button
                    type="button"
                    className="pick-row"
                    aria-current={o.workshop.id === current ? 'true' : undefined}
                    onClick={() => {
                      setOpen(false);
                      if (o.workshop.id !== current) hub.updateConfig({ workshopId: o.workshop.id, workshopTitle: o.workshop.title });
                    }}
                  >
                    <span className="pick-row-text">
                      <span className="pick-row-title">{o.workshop.title}</span>
                      <span className="pick-row-sub">
                        {Math.round(o.workshop.totalDurationSec / 60)} min, {o.workshop.sections.length} sections
                      </span>
                    </span>
                    {o.workshop.id === current ? <Icon name="check" /> : null}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="sheet-desc">{list ? 'No workshop yet.' : 'Loading workshops…'}</p>
          )}
          <Button
            onClick={() => {
              setOpen(false);
              hub.updateConfig({ workshopId: null, workshopTitle: null, onboarded: false });
            }}
          >
            New workshop or calendar import
          </Button>
        </Sheet>
      ) : null}
    </>
  );
}
