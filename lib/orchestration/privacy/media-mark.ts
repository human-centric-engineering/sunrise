/**
 * The mark attachment preparation puts on an `image` or `document` part it
 * let through (§129), and the privacy stage's reading of it.
 *
 * With a mode that changes what is sent (`pseudonymise`, `redact`, `block`),
 * the stage refuses an `image` or `document` part that does not carry a mark
 * saying it was checked, or deliberately sent unchecked
 * (`media_unprepared`). That is the guard for any path that builds such a
 * part without going through preparation.
 *
 * The mark is a property under a symbol, not a field: JSON never carries a
 * symbol, so no request body, stored row or tool result can arrive marked,
 * and no provider adapter sends it on. An object spread of a part keeps it.
 * `Symbol.for`, so a second copy of this module (another bundle) reads the
 * same key.
 *
 * @see .context/privacy/llm-privacy-layer.md — *Images and documents*
 */
import type { ContentPart } from '@/lib/orchestration/llm/types';
import type { PrivacyMode } from '@/lib/privacy/adapters/types';

const MARK = Symbol.for('sunrise.privacy.media-prepared');

/**
 * What preparation did with a part it let through.
 *
 * - `checked` — read, and what was read was checked and dealt with (an image
 *   painted over, t-1258). The stage lets it through.
 * - `unchecked` — could not be read, and the agent is set to send such files
 *   as they are (`sendUncheckedAttachments`, t-1259). The stage lets it
 *   through under `pseudonymise` and `redact`, never under `block`; the
 *   turn's privacy record names it.
 * - `as_uploaded` — sent as uploaded because the mode does not change what
 *   is sent (`off`, `detect`, or a local provider the layer skips). The stage
 *   refuses it under a mode that does: a failover to a provider whose policy
 *   protects must not carry it.
 */
export const MEDIA_PREPARATIONS = ['checked', 'unchecked', 'as_uploaded'] as const;

export type MediaPreparation = (typeof MEDIA_PREPARATIONS)[number];

type MediaPart = Extract<ContentPart, { type: 'image' | 'document' }>;

/** Mark `part` as prepared, and return it. */
export function markPrepared<T extends MediaPart>(part: T, how: MediaPreparation): T {
  Object.defineProperty(part, MARK, { value: how, enumerable: true });
  return part;
}

/** How `part` was prepared, or `undefined` when it carries no mark. */
export function preparationOf(part: ContentPart): MediaPreparation | undefined {
  const value: unknown = Reflect.get(part, MARK);
  return MEDIA_PREPARATIONS.find((p) => p === value);
}

const FILE = Symbol.for('sunrise.privacy.media-unchecked-file');

/**
 * The file behind a part sent unchecked (t-1259): an id for this turn's copy
 * of it, so a call resent by the tool loop or a failover is named once, and
 * the reader's own file name and media type, for the turn's privacy record.
 */
export interface UncheckedFile {
  id: string;
  name: string;
  mediaType: string;
}

/**
 * Note which file a part marked `unchecked` is, and return it. Under a symbol,
 * as the mark is: an object spread keeps it, JSON never carries it, so it
 * reaches no provider and no stored row. The stage records it, by name, only
 * on a call it lets through, so a turn refused or failed before sending does
 * not say the file went.
 */
export function noteUncheckedFile<T extends MediaPart>(part: T, file: UncheckedFile): T {
  Object.defineProperty(part, FILE, { value: { ...file }, enumerable: true });
  return part;
}

/** The file noted on a part marked `unchecked`, or `undefined`. */
export function uncheckedFileOf(part: ContentPart): UncheckedFile | undefined {
  if (part.type === 'text' || preparationOf(part) !== 'unchecked') return undefined;
  const value: unknown = Reflect.get(part, FILE);
  if (typeof value !== 'object' || value === null) return undefined;
  const { id, name, mediaType } = value as Record<string, unknown>;
  return typeof id === 'string' && typeof name === 'string' && typeof mediaType === 'string'
    ? { id, name, mediaType }
    : undefined;
}

/**
 * Whether the stage may send `part` under `mode`, a mode that changes what is
 * sent: any `text` part, and an `image` or `document` part marked `checked`,
 * or `unchecked` unless the mode is `block`. `block` promises nothing holding
 * personal data is sent, and a file nobody could read cannot be shown to hold
 * none (t-1259; `decideUnreadable` holds the same line), so a failover to a
 * provider whose policy is `block` cannot carry one either.
 */
export function mayGoUnderProtection(part: ContentPart, mode: PrivacyMode): boolean {
  if (part.type === 'text') return true;
  const how = preparationOf(part);
  return how === 'checked' || (how === 'unchecked' && mode !== 'block');
}

const READ_TEXT = Symbol.for('sunrise.privacy.media-read-text');

/**
 * Note on an image part the text its words were read to (t-1258), so the
 * stage's sensitivity classifiers (§130) look at what the image says as they
 * look at typed text, and a confidential-content policy holds an image to the
 * same line. Under a symbol, as the mark is: an object spread keeps it, JSON
 * never carries it, so it reaches no provider and no stored row (nothing read
 * from a file is stored, owner ruling 3).
 */
export function noteReadText<T extends MediaPart>(part: T, text: string): T {
  Object.defineProperty(part, READ_TEXT, { value: text, enumerable: true });
  return part;
}

/** The text noted on an image part by {@link noteReadText}, or `undefined`. */
export function readTextOf(part: ContentPart): string | undefined {
  if (part.type !== 'image') return undefined;
  const value: unknown = Reflect.get(part, READ_TEXT);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
