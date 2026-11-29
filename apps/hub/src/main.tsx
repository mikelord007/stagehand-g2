import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { detectBridge, startPreviewGlasses, startSdkGlasses, type GlassesRuntime } from './glasses/runtime';
import { applyLaunchParams } from './launchParams';
import { HubProvider } from './store/context';
import { Hub } from './store/hub';
import '@fontsource-variable/bricolage-grotesque';
import '@fontsource-variable/hanken-grotesk';
import './styles.css';

const hub = new Hub();
// Resolve launch params (auto-pairing) BEFORE connecting, so a stale stored
// token never races the freshly redeemed one.
void applyLaunchParams(hub).finally(() => hub.start());

/**
 * Detect the Even app bridge once. With a bridge this WebView drives the real
 * glasses through the SDK; without one the desktop shows a labelled preview.
 */
function Root() {
  const [runtime, setRuntime] = useState<GlassesRuntime | null>(null);
  useEffect(() => {
    let disposed = false;
    let rt: GlassesRuntime | null = null;
    void (async () => {
      const bridge = await detectBridge(2500);
      if (disposed) return;
      if (bridge) {
        hub.store.set({ bridgeMode: 'sdk' });
        rt = await startSdkGlasses(hub, bridge);
      } else {
        hub.store.set({ bridgeMode: 'none' });
        rt = startPreviewGlasses(hub);
      }
      if (disposed) rt.dispose();
      else setRuntime(rt);
    })();
    return () => {
      disposed = true;
      rt?.dispose();
    };
  }, []);
  return (
    <HubProvider hub={hub}>
      <App runtime={runtime} />
    </HubProvider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
