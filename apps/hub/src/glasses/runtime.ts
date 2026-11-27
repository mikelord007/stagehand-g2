import { waitForEvenAppBridge } from '@evenrealities/even_hub_sdk';
import type { GlassesPage } from '@stagehand/shared';
import { attachBridgeStorage, loadConfigFromBridge, STORAGE_KEY } from '../config';
import type { Hub } from '../store/hub';
import { GlassesController, type GlassesSink } from './controller';
import { interpretEvent } from './input';
import { SdkRenderer, type BridgeLike } from './sdkRenderer';

/**
 * `waitForEvenAppBridge()` never resolves in a normal browser, so race it
 * against a timeout: bridge ⇒ SDK mode (Even app / simulator), else preview.
 */
export async function detectBridge(timeoutMs = 2500, wait: () => Promise<BridgeLike> = waitForEvenAppBridge): Promise<BridgeLike | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      wait().catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createSdkSink(bridge: BridgeLike): GlassesSink & { renderer: SdkRenderer } {
  const renderer = new SdkRenderer(bridge);
  return {
    mode: 'sdk',
    renderer,
    async render(page: GlassesPage) {
      await renderer.render(page);
      const r = renderer.result;
      if (!r || (r.op === 'none' && r.ok)) return null;
      return { ok: r.ok, error: r.error, layoutChanged: r.layoutChanged };
    },
    async exitToSystem() {
      // Root page: mode 1 = system exit confirmation (never 0 on root).
      await renderer.enqueue(() => bridge.shutDownPageContainer(1));
    },
    invalidate() {
      renderer.invalidate();
    },
  };
}

export function createPreviewSink(onExit: () => void = () => undefined): GlassesSink {
  let last = '';
  return {
    mode: 'preview',
    async render(page: GlassesPage) {
      const key = JSON.stringify(page);
      if (key === last) return null;
      last = key;
      return { ok: true, error: null, layoutChanged: false };
    },
    async exitToSystem() {
      onExit();
    },
  };
}

export interface GlassesRuntime {
  controller: GlassesController;
  mode: 'sdk' | 'preview';
  bridge: BridgeLike | null;
  dispose(): void;
}

/** Wire the controller to a bridge (SDK mode): events, device status, lifecycle. */
export async function startSdkGlasses(hub: Hub, bridge: BridgeLike, tickMs = 1000): Promise<GlassesRuntime> {
  const sink = createSdkSink(bridge);
  const controller = new GlassesController(hub, sink);
  const unsubs: (() => void)[] = [];

  if (bridge.setLocalStorage && bridge.getLocalStorage) {
    attachBridgeStorage({ setLocalStorage: bridge.setLocalStorage.bind(bridge), getLocalStorage: bridge.getLocalStorage.bind(bridge) });
    if (!hub.isReady()) {
      const stored = await loadConfigFromBridge({
        setLocalStorage: bridge.setLocalStorage.bind(bridge),
        getLocalStorage: bridge.getLocalStorage.bind(bridge),
      });
      if (stored && hub.isReady(stored)) hub.updateConfig(stored);
    } else {
      void bridge.setLocalStorage(STORAGE_KEY, JSON.stringify(hub.state.config)).catch(() => undefined);
    }
  }

  const dispose = () => {
    for (const u of unsubs.splice(0)) {
      try {
        u();
      } catch {
        /* ignore */
      }
    }
    controller.dispose();
  };

  unsubs.push(
    bridge.onEvenHubEvent((event) => {
      const input = interpretEvent(event);
      if (!input) return;
      if (input.type === 'exit') {
        // System/abnormal exit: unsubscribe everything and stop network activity.
        dispose();
        hub.stop();
        return;
      }
      void controller.handleInput(input);
    }),
  );

  if (bridge.getDeviceInfo) {
    bridge
      .getDeviceInfo()
      .then((info) => {
        if (!info) return;
        controller.setDevice({
          model: String(info.model ?? '') || null,
          connectType: info.status?.connectType ?? null,
          batteryLevel: info.status?.batteryLevel ?? null,
          isWearing: info.status?.isWearing ?? null,
        });
      })
      .catch(() => undefined);
  }
  if (bridge.onDeviceStatusChanged) {
    unsubs.push(
      bridge.onDeviceStatusChanged((s) =>
        controller.setDevice({
          connectType: s.connectType ?? null,
          batteryLevel: s.batteryLevel ?? null,
          isWearing: s.isWearing ?? null,
        }),
      ),
    );
  }

  controller.start(tickMs);
  return { controller, mode: 'sdk', bridge, dispose };
}

export function startPreviewGlasses(hub: Hub, tickMs = 1000): GlassesRuntime {
  const controller = new GlassesController(
    hub,
    createPreviewSink(() => hub.notify('ok', 'Double-tap on the root page opens the system exit dialog on real glasses.')),
  );
  controller.start(tickMs);
  return { controller, mode: 'preview', bridge: null, dispose: () => controller.dispose() };
}
