import type { CaptureState, IdentityQuality, MessageScope } from '@stagehand/shared';
import type { PostChatResult } from '../protocol.js';
import type { PostContext, PostOptions } from './post.js';

export type CapturePlatform = 'meet' | 'zoom';

/** One chat message as parsed from the meeting DOM (before dedupe/filtering). */
export interface ParsedMessage {
  /** Platform-native message id when the DOM exposes one. */
  nativeId: string | null;
  authorName: string;
  /** Stable per-participant id when the DOM exposes one. */
  authorId: string | null;
  identityQuality: IdentityQuality;
  /** Visible time label (e.g. "10:01 AM") — used for dedupe keys and as `originalTimestamp`. */
  timeLabel: string | null;
  text: string;
  /** Only `everyone` messages are ever forwarded. */
  scope: MessageScope;
  /** The teacher's own message (sender shown as "You"/"Me"). Never forwarded. */
  isSelf: boolean;
}

export interface InspectResult {
  state: CaptureState;
  /** Short human-readable explanation (≤ 200 chars) shown in the popup / dashboard. */
  detail: string;
  /** Ordered oldest → newest, bounded to the last {@link MAX_MESSAGE_NODES} message nodes. */
  messages: ParsedMessage[];
}

/** Minimal location shape so tests can pass plain objects. */
export interface LocationLike {
  hostname: string;
  pathname: string;
  href: string;
}

export interface Adapter {
  platform: CapturePlatform;
  /** True if this frame is a meeting frame for this platform and capture should activate here. */
  detect(location: LocationLike, doc: Document): boolean;
  inspect(doc: Document, location: LocationLike): InspectResult;
  /**
   * Type a teacher-approved answer into the open chat panel's composer, send it and confirm it
   * appears as an own message. Never opens panels. See post.ts.
   */
  postChat(ctx: PostContext, text: string, opts?: PostOptions): Promise<PostChatResult>;
}

export const MAX_MESSAGE_NODES = 200;
