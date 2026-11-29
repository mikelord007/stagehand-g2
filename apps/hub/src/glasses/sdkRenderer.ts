import {
  CreateStartUpPageContainer,
  ImageContainerProperty,
  ImageRawDataUpdate,
  ListContainerProperty,
  ListItemContainerProperty,
  RebuildPageContainer,
  TextContainerProperty,
  TextContainerUpgrade,
  type DeviceInfo,
  type DeviceStatus,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk';
import { hourglassGray8, type GlassesPage } from '@stagehand/shared';
import { ICON_SLOT, TEXT_SLOTS, hasIcon, pageToSpec, validateSpec, type PageSpec, type TextSlot } from './layout';

/** The subset of EvenAppBridge this app uses (lets tests pass a recording fake). */
export interface BridgeLike {
  createStartUpPageContainer(c: CreateStartUpPageContainer): Promise<unknown>;
  rebuildPageContainer(c: RebuildPageContainer): Promise<boolean>;
  textContainerUpgrade(c: TextContainerUpgrade): Promise<boolean>;
  shutDownPageContainer(exitMode?: number): Promise<boolean>;
  /** Pixels of an image container (Gray8 bytes). Optional so older hosts and test fakes still work. */
  updateImageRawData?(d: ImageRawDataUpdate): Promise<unknown>;
  onEvenHubEvent(cb: (e: EvenHubEvent) => void): () => void;
  getDeviceInfo?(): Promise<DeviceInfo | null>;
  onDeviceStatusChanged?(cb: (s: DeviceStatus) => void): () => void;
  setLocalStorage?(key: string, value: string): Promise<boolean>;
  getLocalStorage?(key: string): Promise<string>;
}

export type RenderOp = 'create' | 'rebuild' | 'upgrade' | 'none';

export interface RenderResult {
  ok: boolean;
  op: RenderOp;
  at: number;
  error: string | null;
  /** True when the native page was (re)built — native list selection resets to 0. */
  layoutChanged: boolean;
}

const CREATE_RESULT: Record<number, string> = { 1: 'invalid', 2: 'oversize', 3: 'outOfMemory' };

function normalizeCreateResult(raw: unknown): number {
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string') {
    if (/^\d+$/.test(raw)) return Number(raw);
    const idx = ['success', 'invalid', 'oversize', 'outOfMemory'].indexOf(raw.replace(/^.*\./, ''));
    return idx >= 0 ? idx : 1;
  }
  return 1;
}

function toSdk(spec: PageSpec) {
  return {
    containerTotalNum: spec.containerTotalNum,
    textObject: spec.textObject.map((t) => new TextContainerProperty({ ...t })),
    imageObject: spec.imageObject.map((i) => new ImageContainerProperty({ ...i })),
    listObject: spec.listObject.map(
      (l) => new ListContainerProperty({ ...l, itemContainer: new ListItemContainerProperty({ ...l.itemContainer }) }),
    ),
  };
}

/**
 * Renders GlassesPages through the Even Hub bridge.
 *  - first page ever → createStartUpPageContainer (once)
 *  - layoutKey change → rebuildPageContainer
 *  - otherwise → textContainerUpgrade for each text container whose text changed
 * Calls are strictly serialised; while one render is in flight, newer requests
 * coalesce so only the latest page is sent next.
 */
export class SdkRenderer {
  private created = false;
  private shown: { layoutKey: string; text: Record<TextSlot, string> } | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private latest: GlassesPage | null = null;
  private queued = false;
  private lastResult: RenderResult | null = null;
  /** Sand level currently drawn in the icon container (null = no pixels sent since the last build). */
  private shownIcon: number | null = null;

  constructor(
    private readonly bridge: BridgeLike,
    private readonly onResult: (r: RenderResult, page: GlassesPage) => void = () => undefined,
  ) {}

  /** Forget what is on screen so the next render rebuilds (e.g. after foreground re-entry). */
  invalidate(): void {
    this.shown = null;
    this.shownIcon = null;
    // The page may be gone altogether (the exit dialog closes it, and so does the simulator):
    // start again with a startup page; doRender falls back to a rebuild when one still exists.
    this.created = false;
  }

  render(page: GlassesPage): Promise<unknown> {
    this.latest = page;
    if (!this.queued) {
      this.queued = true;
      this.chain = this.chain.then(async () => {
        this.queued = false;
        const p = this.latest!;
        const r = await this.render1(p);
        this.lastResult = r;
        if (r.op !== 'none' || !r.ok) this.onResult(r, p);
      });
    }
    return this.chain;
  }

  /** Run any other bridge call in the same serial queue. */
  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Resolves once every queued bridge call has finished. */
  idle(): Promise<void> {
    return this.chain.then(() => undefined);
  }

  get result(): RenderResult | null {
    return this.lastResult;
  }

  /**
   * An image container is empty until its pixels are sent. Sent after every build and whenever the
   * sand level changes. A failure here is not a failed page: the text beside the icon still shows.
   */
  private async drawIcon(page: GlassesPage, rebuilt: boolean): Promise<void> {
    if (!hasIcon(page)) {
      this.shownIcon = null;
      return;
    }
    const level = page.icon as number;
    if (!rebuilt && this.shownIcon === level) return;
    if (!this.bridge.updateImageRawData) return;
    try {
      await this.bridge.updateImageRawData(new ImageRawDataUpdate({ containerID: ICON_SLOT.id, containerName: ICON_SLOT.name, imageData: hourglassGray8(level) }));
      this.shownIcon = level;
    } catch {
      this.shownIcon = null;
    }
  }

  private async render1(page: GlassesPage): Promise<RenderResult> {
    const r = await this.doRender(page);
    if (r.ok) await this.drawIcon(page, r.layoutChanged);
    return r;
  }

  private async doRender(page: GlassesPage): Promise<RenderResult> {
    const at = Date.now();
    const spec = pageToSpec(page);
    const problems = validateSpec(spec);
    if (problems.length) {
      return { ok: false, op: 'none', at, error: `Layout invalid: ${problems.join(', ')}`, layoutChanged: false };
    }
    const text: Record<TextSlot, string> = {
      header: spec.textObject[0]!.content,
      body: spec.textObject[1]!.content,
      footer: spec.textObject[2]!.content,
    };
    try {
      if (!this.created) {
        const raw = await this.bridge.createStartUpPageContainer(new CreateStartUpPageContainer(toSdk(spec)));
        const code = normalizeCreateResult(raw);
        if (code === 0) {
          this.created = true;
          this.shown = { layoutKey: page.layoutKey, text };
          return { ok: true, op: 'create', at, error: null, layoutChanged: true };
        }
        // A startup page may already exist (WebView reload): try a rebuild before giving up.
        const rebuilt = await this.bridge.rebuildPageContainer(new RebuildPageContainer(toSdk(spec))).catch(() => false);
        if (rebuilt) {
          this.created = true;
          this.shown = { layoutKey: page.layoutKey, text };
          return { ok: true, op: 'rebuild', at, error: null, layoutChanged: true };
        }
        return {
          ok: false,
          op: 'create',
          at,
          error: `createStartUpPageContainer failed: ${CREATE_RESULT[code] ?? `code ${code}`}`,
          layoutChanged: false,
        };
      }
      if (!this.shown || this.shown.layoutKey !== page.layoutKey) {
        const ok = await this.bridge.rebuildPageContainer(new RebuildPageContainer(toSdk(spec)));
        if (!ok) {
          this.shown = null;
          return { ok: false, op: 'rebuild', at, error: 'rebuildPageContainer returned false', layoutChanged: false };
        }
        this.shown = { layoutKey: page.layoutKey, text };
        return { ok: true, op: 'rebuild', at, error: null, layoutChanged: true };
      }
      const changed = (Object.keys(text) as TextSlot[]).filter((k) => this.shown!.text[k] !== text[k]);
      if (changed.length === 0) return { ok: true, op: 'none', at, error: null, layoutChanged: false };
      for (const slot of changed) {
        const d = TEXT_SLOTS[slot];
        const ok = await this.bridge.textContainerUpgrade(
          new TextContainerUpgrade({
            containerID: d.id,
            containerName: d.name,
            content: text[slot],
          }),
        );
        if (!ok) {
          this.shown = null; // force a full rebuild next time
          return { ok: false, op: 'upgrade', at, error: `textContainerUpgrade(${d.name}) returned false`, layoutChanged: false };
        }
        this.shown.text[slot] = text[slot];
      }
      return { ok: true, op: 'upgrade', at, error: null, layoutChanged: false };
    } catch (e) {
      this.shown = null;
      return { ok: false, op: this.created ? 'rebuild' : 'create', at, error: e instanceof Error ? e.message : String(e), layoutChanged: false };
    }
  }
}
