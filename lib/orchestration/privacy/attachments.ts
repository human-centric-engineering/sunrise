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
 * | `pseudonymise`, `redact`   | As text, masked by the stage. A PDF with a text layer too        | Read and painted (2)         |
 * | `block`                    | As text; the stage refuses the call if it holds personal data    | Refused if anything is found |
 *
 * (1) Read only to count what it holds, by core's OCR or an app's processor
 * that reads images (an approved outside one included, as outside detectors
 * run under `detect`). One that could not be read reliably is counted as sent
 * unread.
 *
 * (2) Its words are checked by the detectors the stage uses, and the boxes
 * of every word a finding touches are painted over (`paintImage`). The
 * painted image is what is sent, marked `checked`. An image whose words were
 * not read reliably (`assessReadability`), whose detectors did not finish, or
 * holding a finding that cannot be placed on it, is a file nothing could read
 * (below).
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
import { randomUUID } from 'node:crypto';

import { logger } from '@/lib/logging';
import { detectInAttachmentText } from '@/lib/orchestration/llm/privacy-stage';
import type { ContentPart } from '@/lib/orchestration/llm/types';
import type { ChatAttachment } from '@/lib/orchestration/chat/types';
import {
  markPrepared,
  noteReadText,
  noteUncheckedFile,
} from '@/lib/orchestration/privacy/media-mark';
import { currentPrivacyScope, recordPrivacyAttachments } from '@/lib/orchestration/privacy/scope';
import { protectsContent } from '@/lib/orchestration/privacy/settings-policy';
import { DEFAULT_MEDIA_TIMEOUT_MS, MAX_MEDIA_TIMEOUT_MS } from '@/lib/privacy/adapters/registry';
import { readMedia } from '@/lib/privacy/adapters/run';
import {
  assessReadability,
  boxesForSpans,
  joinWords,
  textWords,
} from '@/lib/privacy/media/image-text';
import { orgIdForCall } from '@/lib/tenancy/context';
import { MAX_CHAT_ATTACHMENT_BASE64_CHARS } from '@/lib/validations/orchestration';
import type {
  EntityType,
  MediaBox,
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

/**
 * Why a file ends the turn: a processor's reason; `failed` when every
 * processor failed or ran out of time, or the detectors could not finish on
 * an image's words, or painting it failed; or `personal_data`, an image whose
 * words hold personal details under `block` (t-1258), which was read and is
 * refused for what it holds, not because it could not be checked.
 */
export type UnreadableReason = MediaUnreadableReason | 'failed' | 'personal_data';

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

/** A read image's words, checked and painted under a mode that protects; the painting module is loaded on first use. */
async function paint(
  attachment: ChatAttachment,
  read: Extract<MediaReadResult, { kind: 'image' }>,
  boxes: readonly MediaBox[]
): Promise<string | null> {
  const { paintImage } = await import('@/lib/privacy/media/paint');
  try {
    const painted = await paintImage({
      bytes: Buffer.from(attachment.data, 'base64'),
      mediaType: attachment.mediaType,
      boxes,
      readSize: { width: read.width, height: read.height },
    });
    const data = painted.toString('base64');
    // Re-encoding can come out larger than the upload. Past what a chat
    // accepts for one file, a provider would refuse the call after the turn
    // was saved: it is a file that could not be painted.
    if (data.length > MAX_CHAT_ATTACHMENT_BASE64_CHARS) {
      logger.warn('Chat attachment was too large once painted', {
        mediaType: attachment.mediaType,
      });
      return null;
    }
    return data;
  } catch (err) {
    logger.warn('Chat attachment could not be painted', {
      mediaType: attachment.mediaType,
      errorName: err instanceof Error ? err.name : typeof err,
    });
    return null;
  }
}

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
      /** An image painted over (t-1258). */
      painted?: true;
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
    if (decided === 'send_unchecked') {
      // Named on the turn's record by the stage, once a call carrying it goes.
      const part = noteUncheckedFile(markPrepared(asUploaded(attachment), 'unchecked'), {
        id: randomUUID(),
        name: attachment.name,
        mediaType: attachment.mediaType,
      });
      return { kind: 'part', part, unchecked: true, unread: true };
    }
    const part = markPrepared(asUploaded(attachment), 'as_uploaded');
    return { kind: 'part', part, unread: true };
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

  /**
   * An image read to words (t-1258). Unless they were read well enough to
   * trust, it is a file nothing could read. Under `detect` it goes as
   * uploaded and what its words hold is counted. Under a mode that protects,
   * its words go to the detectors the stage uses, and every word a finding
   * touches is painted over; under `block` any finding ends the turn.
   * Anything that stops it being checked whole (detectors that did not
   * finish, a finding that cannot be placed, painting that fails) makes it a
   * file nothing could read, never one sent as checked; one shown to hold
   * personal details that could not be painted is refused even with the
   * agent's switch on. The read text is noted on the part (`noteReadText`)
   * for the stage's sensitivity classifiers (§130).
   */
  const prepareImage = async (
    attachment: ChatAttachment,
    result: Extract<MediaReadResult, { kind: 'image' }>
  ): Promise<FileOutcome> => {
    const readability = assessReadability(result.words);
    if (!readability.readable) return unread(attachment, readability.reason);
    const words = textWords(result.words);
    const joined = joinWords(words);
    if (!protects || resolved === null) {
      const outcome = await counted(attachment, joined.text);
      // Classified by the stage as typed text is (§130), under `detect` too.
      if (outcome.kind === 'part' && outcome.part.type === 'image') {
        noteReadText(outcome.part, joined.text);
      }
      return outcome;
    }
    // Nothing is cut from an image's text: a value past the cut would be
    // neither detected nor painted.
    if (joined.text.length > MAX_DOCUMENT_TEXT_CHARS) return unread(attachment, 'too_large');
    const found = await detectInAttachmentText(joined.text, resolved.policy, signal);
    // A detector did not finish. With something already found the file is
    // refused whatever the agent's switch says (below); with nothing, it is
    // a file nothing could check.
    if (found.incomplete) {
      return found.spans.length > 0
        ? { kind: 'unreadable', reason: 'failed' }
        : unread(attachment, 'failed');
    }
    if (mode === 'block' && found.spans.length > 0) {
      return { kind: 'unreadable', reason: 'personal_data' };
    }
    // Shown to hold personal details: if they cannot be painted, the file is
    // refused whatever the agent's switch says, since it was read and the
    // switch is for files nothing could read.
    const holds = found.spans.length > 0;
    const boxes = boxesForSpans(words, joined, found.spans);
    if (boxes === null) return { kind: 'unreadable', reason: 'other' };
    const data = await paint(attachment, result, boxes);
    if (data === null)
      return holds ? { kind: 'unreadable', reason: 'failed' } : unread(attachment, 'failed');
    const counts: Record<EntityType, number> = {};
    addCounts(counts, found.spans);
    const part = noteReadText(
      markPrepared(
        { type: 'image', source: { type: 'base64', mediaType: attachment.mediaType, data } },
        'checked'
      ),
      joined.text
    );
    return { kind: 'part', part, counts, failed: [...found.failedAdapters], painted: true };
  };

  const prepareOne = async (attachment: ChatAttachment): Promise<FileOutcome> => {
    const isImage = attachment.mediaType.startsWith('image/');
    const isPdf = attachment.mediaType === PDF;
    // Under `off` an image or a PDF goes as the file, as it always has, and
    // nothing needs reading.
    if ((isImage || isPdf) && !protects && !counting) {
      return { kind: 'part', part: markPrepared(asUploaded(attachment), 'as_uploaded') };
    }
    const result = await read(attachment);
    if (result.kind === 'unreadable') return unread(attachment, result.reason);
    if (result.kind === 'image') return prepareImage(attachment, result);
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
  let sentUnchecked = 0;
  let painted = 0;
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
    if (outcome.painted) painted++;
    if (outcome.unchecked) {
      sentUnchecked++;
    } else if (outcome.unread) {
      unreadSent++;
    }
    for (const [type, n] of Object.entries(outcome.counts ?? {})) {
      counts[type] = (counts[type] ?? 0) + n;
    }
    for (const id of outcome.failed ?? []) failedAdapters.add(id);
  });

  // Under `detect`, and for what was painted over under a mode that
  // protects (t-1258): no text part carries a painted value, so the stage
  // never counts it. Elsewhere a file sent unread is one the mode does not
  // look at (`off`), or one the agent's switch let through unchecked, which
  // the stage names on the turn's record once a call carrying it goes
  // (t-1259), so a turn refused or failed before sending names nothing.
  // Nothing for a turn that ends here: it sends nothing.
  const record =
    (counting || protects) &&
    unreadable.length === 0 &&
    (unreadSent > 0 || Object.keys(counts).length > 0 || failedAdapters.size > 0);
  if (record && scope) {
    recordPrivacyAttachments(scope, {
      mode,
      counts,
      unreadable: unreadSent,
      failedAdapters: [...failedAdapters],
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
    sentUnchecked,
    painted,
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
 * and that the message was not sent. An image refused under `block` for the
 * personal details it holds (`personal_data`, t-1258) is named as holding
 * them instead. The names are the reader's own uploads.
 */
export function unreadableMessage(unreadable: readonly UnreadableAttachment[]): string {
  const list = (files: readonly UnreadableAttachment[]) => {
    const names = files.map((u) => `"${u.name}"`);
    return names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  };
  const holding = unreadable.filter((u) => u.reason === 'personal_data');
  const unchecked = unreadable.filter((u) => u.reason !== 'personal_data');
  const clauses: string[] = [];
  if (holding.length > 0) {
    clauses.push(
      `${list(holding)} ${holding.length === 1 ? 'contains' : 'contain'} personal details that this deployment does not send to an AI provider`
    );
  }
  if (unchecked.length > 0) {
    clauses.push(`${list(unchecked)} could not be checked for personal details`);
  }
  return `${clauses.join(', and ')}, so your message was not sent.`;
}

/** The SSE error code a turn ends with when it carries a file nothing could read. */
export const ATTACHMENT_UNREADABLE = 'ATTACHMENT_UNREADABLE';
