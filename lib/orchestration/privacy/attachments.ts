/**
 * Attachment preparation (§129): what a chat turn does with the files it
 * carries before the message is built and before anything is saved.
 *
 * Each attachment goes to the media processors (`readMedia()`), which read
 * it. A document read to text becomes a `text` part headed with its file
 * name, so the privacy stage masks and classifies it exactly as it does
 * typed text: placeholders agree between the message and the document, and
 * `block` refuses a call whose document holds personal data. There is no
 * second masking path.
 *
 * What happens to each file, by the mode the stage will run the turn's call
 * under ({@link attachmentPolicyFor}):
 *
 * | Mode                       | Documents                                                       | Images                       |
 * | -------------------------- | --------------------------------------------------------------- | ---------------------------- |
 * | `off`                      | Text, CSV, markdown, DOCX as text. A PDF as the file.            | As uploaded                  |
 * | `detect`                   | As `off`; a PDF's text is read and what it holds counted         | As uploaded; counted (1)     |
 * | `pseudonymise`, `redact`   | As text, masked by the stage. A PDF with a text layer too        | Unreadable (OCR is task 2)   |
 * | `block`                    | As text; the stage refuses the call if it holds personal data    | Unreadable                   |
 *
 * (1) Read only to count what it holds, by an app's processor that reads
 * images (an approved outside one included, as outside detectors run under
 * `detect`); core reads none, so it is counted as sent unread.
 *
 * A file nothing can read is decided in one place, {@link decideUnreadable}:
 * under `pseudonymise`, `redact` and `block` the turn ends with an error
 * naming it, before anything is saved or sent, unless the agent sends such
 * files as they are (its `sendUncheckedAttachments` switch, t-1259), which
 * never applies under `block`.
 *
 * **Nothing read from an attachment is stored** (owner ruling 3). The parts
 * are built once a turn, in memory, and reused by every request of its tool
 * loop; the user's message is saved with the text they typed only.
 *
 * @see .context/privacy/llm-privacy-layer.md — *Images and documents*
 */
import { logger } from '@/lib/logging';
import { detectInAttachmentText } from '@/lib/orchestration/llm/privacy-stage';
import type { ContentPart } from '@/lib/orchestration/llm/types';
import type { ChatAttachment } from '@/lib/orchestration/chat/types';
import { markPrepared } from '@/lib/orchestration/privacy/media-mark';
import {
  currentPrivacyScope,
  recordPrivacyAttachments,
  type UncheckedAttachment,
} from '@/lib/orchestration/privacy/scope';
import { protectsContent } from '@/lib/orchestration/privacy/settings-policy';
import { DEFAULT_MEDIA_TIMEOUT_MS, MAX_MEDIA_TIMEOUT_MS } from '@/lib/privacy/adapters/registry';
import { readMedia } from '@/lib/privacy/adapters/run';
import { orgIdForCall } from '@/lib/tenancy/context';
import type {
  EntityType,
  MediaReadResult,
  MediaUnreadableReason,
  PrivacyMode,
  PrivacyPolicy,
} from '@/lib/privacy/adapters/types';

/**
 * The most text taken from one document, in characters. Past it the text is
 * cut and the part says so, so the model can tell the reader. Ten documents
 * at this length are about 1 MB, which the detectors scan in well under
 * their one-second timeout (spec § Detection, Timing).
 */
export const MAX_DOCUMENT_TEXT_CHARS = 100_000;

/**
 * How long preparation may take for the whole turn: the longest timeout an
 * app's processor may register, then core's default, so an app's processor
 * can use all of its time and core's can still read the file after it. Files
 * are read side by side, each processor under its own timeout (15 s by
 * default). A file whose reading runs past it is unreadable.
 */
export const PREPARATION_DEADLINE_MS = MAX_MEDIA_TIMEOUT_MS + DEFAULT_MEDIA_TIMEOUT_MS;

/** Why a file could not be read: a processor's reason, or `failed` when every one failed or ran out of time. */
export type UnreadableReason = MediaUnreadableReason | 'failed';

/** A file the turn ends on. Its name is the reader's own, for the reader only: never logged. */
export interface UnreadableAttachment {
  name: string;
  mediaType: string;
  reason: UnreadableReason;
}

/** The policy preparation follows: what {@link attachmentPolicyFor} returned. */
export interface PreparationPolicy {
  policy: PrivacyPolicy;
  /** The stage sends the call as it is: mode `off`, or a local provider it skips. */
  forwardedUntouched: boolean;
}

/** What happens to a file nothing could read. */
export type UnreadableDecision =
  /** End the turn with an error naming it; nothing is saved or sent. */
  | 'refuse'
  /** Send it as uploaded, marked unchecked; the stage lets it through. */
  | 'send_unchecked'
  /** Send it as uploaded: the mode changes nothing sent. */
  | 'send_as_uploaded';

/**
 * The one place a file nothing could read is decided (§129, owner ruling 1).
 *
 * Under a mode that changes what is sent (`pseudonymise`, `redact`, `block`)
 * on a call the stage acts on, it is refused, unless `sendUnchecked` (the
 * agent's `sendUncheckedAttachments` switch, t-1259) says the agent sends
 * such files as they are. **Never under `block`**: it promises nothing
 * holding personal data is sent, and a file nobody could read cannot be
 * shown to hold none, so the switch does not apply there; the stage's guard
 * holds the same line (`mayGoUnderProtection`). Under `off` and `detect`, or
 * a local provider the stage skips, it goes as uploaded.
 *
 * Only a file a provider takes as a file can go unchecked: an image or a PDF
 * (`mediaType`, when given). Any other document a provider adapter turns to
 * text by decoding its bytes, so a DOCX nothing could read would reach the
 * model as its zip bytes, not as uploaded; it is refused whatever the switch
 * says.
 */
export function decideUnreadable(input: {
  mode: PrivacyMode;
  forwardedUntouched: boolean;
  sendUnchecked?: boolean;
  mediaType?: string;
}): UnreadableDecision {
  if (input.forwardedUntouched || !protectsContent(input.mode)) return 'send_as_uploaded';
  const sendsAsFile =
    input.mediaType === undefined ||
    input.mediaType === PDF ||
    input.mediaType.startsWith('image/');
  return input.sendUnchecked === true && input.mode !== 'block' && sendsAsFile
    ? 'send_unchecked'
    : 'refuse';
}

/** What a turn's attachments became. */
export interface AttachmentPreparation {
  /** The parts to send after the user's text, in upload order. Empty when the turn ends. */
  parts: ContentPart[];
  /** Files the turn ends on, in upload order. Non-empty: nothing may be saved or sent. */
  unreadable: UnreadableAttachment[];
  /** Whether an image goes as a file: the model needs `vision`. */
  sendsImage: boolean;
  /** Whether a PDF goes as a file: the model needs `documents`. A PDF sent as text does not. */
  sendsDocumentFile: boolean;
}

const PDF = 'application/pdf';

/** A read document's text, headed with its name, cut at the limit, with what was left out. */
export function documentText(
  name: string,
  read: Extract<MediaReadResult, { kind: 'document' }>
): string {
  const notes: string[] = [];
  let body = read.text;
  if (body.length > MAX_DOCUMENT_TEXT_CHARS) {
    notes.push(
      `[Only the first ${MAX_DOCUMENT_TEXT_CHARS.toLocaleString('en-GB')} of ${body.length.toLocaleString('en-GB')} characters of this document were sent.]`
    );
    // At the last whitespace before the limit, when there is one near it, so
    // the cut never leaves part of an identifier the detectors cannot match.
    const cut = body.slice(0, MAX_DOCUMENT_TEXT_CHARS);
    const space = cut.search(/\s\S*$/);
    body = space >= MAX_DOCUMENT_TEXT_CHARS - 1_000 ? cut.slice(0, space) : cut;
  }
  const pages = read.pagesWithoutText ?? [];
  if (pages.length > 0) {
    notes.push(
      `[${pages.length === 1 ? 'Page' : 'Pages'} ${pages.join(', ')} had no text that could be read, so what ${pages.length === 1 ? 'it shows was' : 'they show was'} not sent.]`
    );
  }
  return [`[Document: ${name}]`, body, ...notes].join('\n');
}

function asUploaded(
  attachment: ChatAttachment
): Extract<ContentPart, { type: 'image' | 'document' }> {
  const source = {
    type: 'base64' as const,
    mediaType: attachment.mediaType,
    data: attachment.data,
  };
  return attachment.mediaType.startsWith('image/')
    ? { type: 'image', source }
    : { type: 'document', source, name: attachment.name };
}

/** One file's outcome, before the turn's are put together. */
type FileOutcome =
  | {
      kind: 'part';
      part: ContentPart;
      /** What the detectors found in text read from a file that goes as the file (`detect`). */
      counts?: Record<EntityType, number>;
      /** Detectors that failed on that text. */
      failed?: readonly string[];
      /** Sent as uploaded although nothing could read it. */
      unread?: true;
      /** And marked unchecked by the agent's switch (t-1259). */
      unchecked?: true;
    }
  | { kind: 'unreadable'; reason: UnreadableReason };

function addCounts(into: Record<EntityType, number>, spans: readonly { type: EntityType }[]): void {
  for (const s of spans) into[s.type] = (into[s.type] ?? 0) + 1;
}

/**
 * Prepare a turn's attachments (§129). Read in parallel, under
 * {@link PREPARATION_DEADLINE_MS}, in the current privacy scope.
 *
 * `policy` is `null` when the stage would refuse every call anyway (see
 * {@link attachmentPolicyFor}): documents still go as text, which every mode
 * does, and the rest goes as uploaded, for the stage to refuse with its own
 * reason.
 *
 * Under `detect`, what is found in text read from a file that still goes as
 * the file (a PDF) is counted with what the calls find in text, and a file
 * that goes unread is counted as such, on the turn's privacy record
 * (`recordPrivacyAttachments`). Text that goes as a `text` part is counted by
 * the stage on every call that carries it, as any text.
 *
 * `sendUnchecked` is the agent's switch (t-1259): with it on, a file nothing
 * could read under `pseudonymise` or `redact` goes as uploaded, marked
 * `unchecked`, and the turn's privacy record names it (its name and media
 * type, in upload order). It changes nothing for a file that was read.
 */
export async function prepareAttachments(
  attachments: readonly ChatAttachment[],
  options: { policy: PreparationPolicy | null; sendUnchecked?: boolean; signal?: AbortSignal }
): Promise<AttachmentPreparation> {
  const { policy: resolved, sendUnchecked, signal } = options;
  const mode: PrivacyMode = resolved?.policy.mode ?? 'off';
  const forwardedUntouched = resolved?.forwardedUntouched ?? true;
  const protects = !forwardedUntouched && protectsContent(mode);
  const counting = !forwardedUntouched && mode === 'detect' && resolved !== null;
  const scope = currentPrivacyScope();
  const deadline = AbortSignal.timeout(PREPARATION_DEADLINE_MS);
  const readSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  // The org the stage would name for the call: the scope's, else the tenant
  // context's, or the install org at `single`.
  const orgId = scope?.orgId ?? orgIdForCall() ?? undefined;
  const read = async (attachment: ChatAttachment) => {
    const outcome = await readMedia(
      { mediaType: attachment.mediaType, bytes: Buffer.from(attachment.data, 'base64') },
      {
        scopeId: scope?.scopeId ?? 'attachment-preparation',
        ...(orgId !== undefined ? { orgId } : {}),
        ...(scope?.agentId !== undefined ? { agentId: scope.agentId } : {}),
        signal: readSignal,
        // A call the stage forwards untouched sends nothing to another
        // company, so neither does reading its files.
        inHouseOnly: forwardedUntouched,
      }
    );
    const { result } = outcome;
    if (result.kind !== 'unreadable') return result;
    return {
      kind: 'unreadable' as const,
      reason: outcome.processorId === null ? ('failed' as const) : result.reason,
    };
  };

  const unread = (attachment: ChatAttachment, reason: UnreadableReason): FileOutcome => {
    // Per file: whether it can go unchecked depends on its type too.
    const decided = decideUnreadable({
      mode,
      forwardedUntouched,
      ...(sendUnchecked !== undefined ? { sendUnchecked } : {}),
      mediaType: attachment.mediaType,
    });
    if (decided === 'refuse') return { kind: 'unreadable', reason };
    const part = markPrepared(
      asUploaded(attachment),
      decided === 'send_unchecked' ? 'unchecked' : 'as_uploaded'
    );
    return {
      kind: 'part',
      part,
      ...(decided === 'send_unchecked' ? { unchecked: true } : {}),
      unread: true,
    };
  };

  const counted = async (attachment: ChatAttachment, text: string): Promise<FileOutcome> => {
    const part = markPrepared(asUploaded(attachment), 'as_uploaded');
    if (!counting || resolved === null || text.trim() === '') return { kind: 'part', part };
    const found = await detectInAttachmentText(
      text.slice(0, MAX_DOCUMENT_TEXT_CHARS),
      resolved.policy,
      signal
    );
    const counts: Record<EntityType, number> = {};
    addCounts(counts, found.spans);
    return { kind: 'part', part, counts, failed: [...found.failedAdapters] };
  };

  const prepareOne = async (attachment: ChatAttachment): Promise<FileOutcome> => {
    const isImage = attachment.mediaType.startsWith('image/');
    const isPdf = attachment.mediaType === PDF;
    // Under `off` an image or a PDF goes as the file, as it always has, and
    // nothing needs reading.
    if ((isImage || isPdf) && !protects && !counting) {
      return { kind: 'part', part: markPrepared(asUploaded(attachment), 'as_uploaded') };
    }
    // Under a mode that protects, nothing yet uses what an image is read to
    // (painting is task 2), so it is not read: sending it to a processor,
    // perhaps another company's, would be for nothing.
    if (isImage && protects) return unread(attachment, 'unsupported');
    const result = await read(attachment);
    if (result.kind === 'unreadable') return unread(attachment, result.reason);
    if (result.kind === 'image') {
      // Reached only under `detect` until task 2 paints images (above): the
      // image is sent as uploaded and what its words hold is counted.
      return counted(attachment, result.words.map((w) => w.text).join(' '));
    }
    // A PDF still goes as the file under `off` and `detect`: its text is read
    // under `detect` only to count what it holds.
    if (isPdf && !protects) return counted(attachment, result.text);
    return { kind: 'part', part: { type: 'text', text: documentText(attachment.name, result) } };
  };

  const outcomes = await Promise.all(attachments.map(prepareOne));

  const unreadable: UnreadableAttachment[] = [];
  const parts: ContentPart[] = [];
  const counts: Record<EntityType, number> = {};
  const failedAdapters = new Set<string>();
  let unreadSent = 0;
  const unchecked: UncheckedAttachment[] = [];
  outcomes.forEach((outcome, i) => {
    const attachment = attachments[i];
    if (outcome.kind === 'unreadable') {
      unreadable.push({
        name: attachment.name,
        mediaType: attachment.mediaType,
        reason: outcome.reason,
      });
      return;
    }
    parts.push(outcome.part);
    if (outcome.unchecked) {
      unchecked.push({ name: attachment.name, mediaType: attachment.mediaType });
    } else if (outcome.unread) {
      unreadSent++;
    }
    for (const [type, n] of Object.entries(outcome.counts ?? {})) {
      counts[type] = (counts[type] ?? 0) + n;
    }
    for (const id of outcome.failed ?? []) failedAdapters.add(id);
  });

  // Under `detect`, what was counted and what went unread; under a mode that
  // protects, the files the agent's switch sent unchecked (t-1259), by name,
  // since one went out unprotected. Under `off` a file sent unread is one the
  // mode does not look at, and nothing is recorded. Nor for a turn that ends
  // here: a scan the switch would send beside a DOCX it refuses never goes.
  const record =
    unreadable.length === 0 &&
    (unchecked.length > 0 ||
      (counting && (unreadSent > 0 || Object.keys(counts).length > 0 || failedAdapters.size > 0)));
  if (record && scope) {
    recordPrivacyAttachments(scope, {
      mode,
      counts,
      unreadable: unreadSent,
      failedAdapters: [...failedAdapters],
      ...(unchecked.length > 0 ? { unchecked } : {}),
    });
  }

  logger.info('Chat attachments prepared', {
    mode,
    files: attachments.length,
    asText: parts.filter((p) => p.type === 'text').length,
    asFile: parts.filter((p) => p.type !== 'text').length,
    unreadable: unreadable.length,
    unreadableReasons: unreadable.map((u) => u.reason),
    // A count only: a file's name is never logged.
    sentUnchecked: unchecked.length,
  });

  if (unreadable.length > 0) {
    return { parts: [], unreadable, sendsImage: false, sendsDocumentFile: false };
  }
  return {
    parts,
    unreadable,
    sendsImage: parts.some((p) => p.type === 'image'),
    // Only a PDF needs the model's `documents` capability; any other document
    // sent as the file (one nothing could read, under `off`) is decoded to
    // text by the provider adapter, as before.
    sendsDocumentFile: parts.some((p) => p.type === 'document' && p.source.mediaType === PDF),
  };
}

/**
 * The sentence the reader is shown when a turn ends on files nothing could
 * read (§129): names each, says it could not be checked for personal details,
 * and that the message was not sent. The names are the reader's own uploads.
 */
export function unreadableMessage(unreadable: readonly UnreadableAttachment[]): string {
  const names = unreadable.map((u) => `"${u.name}"`);
  const list =
    names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${list} could not be checked for personal details, so your message was not sent.`;
}

/** The SSE error code a turn ends with when it carries a file nothing could read. */
export const ATTACHMENT_UNREADABLE = 'ATTACHMENT_UNREADABLE';
