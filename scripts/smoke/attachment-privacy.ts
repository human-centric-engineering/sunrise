/* eslint-disable @typescript-eslint/require-await -- CLI smoke script; fake provider methods need the async signature to match the LlmProvider interface */
/**
 * Attachment privacy smoke (§129, t-1257)
 *
 * Runs chat turns that carry files against the real dev DB, through a fake
 * provider that RECORDS every request it is sent. No API key, no network, no
 * cost. Every file is made in code (`tests/helpers/attachment-files.ts`): a
 * PDF with a text layer, a PDF with none, a DOCX, a CSV, a text file and a
 * markdown file, each holding seeded identifiers, and a PNG.
 *
 * What it proves, each a case below:
 *   1. pseudonymise — a turn carrying the PDF, DOCX, CSV and text file, with a
 *      tool loop, reaches the provider as text parts only, and NONE of the
 *      seeded values is anywhere in the whole of what the provider received
 *      (every request, serialised). The reply's placeholders are put back.
 *      Each file is read once for the turn, not once per request.
 *   2. off — a DOCX reaches the provider as readable text, a PDF as the file.
 *   3. block — a message that is only a document holding personal data is
 *      refused, and the provider receives nothing.
 *   4. detect — nothing sent changes (the request is the one `off` sends),
 *      and what the documents hold is counted on the turn's privacy record,
 *      a PDF's included.
 *   5. pseudonymise — a PDF with no text layer, a blurred image that reads
 *      with low confidence and an image with no text, each end the turn with
 *      an error naming the file before anything is saved or sent: no
 *      conversation, no message, no provider call. (Before t-1258 any image
 *      did; a readable one is now painted, case 8.)
 *   6. An app's processor is asked before core's for its media type, and an
 *      `external` one an org has not approved is never called (core reads the
 *      file); once the org approves it, it is called.
 *   7. The agent's "Send attachments that cannot be checked" switch (t-1259):
 *      off, a scan sent with a readable document ends the turn naming the
 *      scan; on, under pseudonymise, the scan reaches the provider as
 *      uploaded, the turn's privacy summary names it as sent unchecked, and
 *      the readable document in the same message is still masked (no seeded
 *      value anywhere in the whole request); on, under block, the scan is
 *      still refused.
 *   8. Images read and painted (t-1258), each against core's real OCR:
 *      a. pseudonymise — a payslip image holding seeded identifiers, with a
 *         tool loop, reaches the provider as an image on both requests of
 *         the turn; a second OCR pass over what the provider received finds
 *         none of the seeded values, and the rest of the page still reads.
 *         What was painted is counted on the turn's privacy record.
 *      b. block — the payslip is refused, naming it as holding personal
 *         details; the provider receives nothing.
 *      c. detect — the payslip reaches the provider byte for byte as
 *         uploaded, and what it holds is counted.
 *      d. switch on, pseudonymise — the blurred image goes as uploaded,
 *         named on the turn's record as sent unchecked.
 *   9. Documents read off the request thread (t-1261):
 *      a. pseudonymise — a PDF and a DOCX on one turn reach the provider as
 *         masked text, read by a document worker process that is not this
 *         one (case 1 proves the masking with more files; this names the
 *         process).
 *      b. pseudonymise — a stand-in worker whose parse never returns
 *         (`tests/fixtures/privacy/document-workers/hang.mjs`): the turn ends
 *         naming the file inside core's 15 s read timeout, the worker process
 *         is gone, this process kept answering throughout (a timer measured
 *         it), and the next turn's PDF and DOCX, with the real worker, are
 *         read and masked.
 *
 * Adding a case: write an `async function` that sets the mode with
 * `setMode()`, makes its files with the helpers, runs `turn()` on the
 * agent from `makeAgent()`, and asserts with `check()` on what `received`
 * (the provider's recorded requests) holds; then call it from `main()`.
 *
 * Runs at `TENANCY_MODE=multi` (the npm script sets it) so case 6 can test an
 * org's approval; every chat turn runs as the install org, which is open.
 *
 * Safety:
 *   - The install's privacy mode is changed for the run and put back in a
 *     `finally`, whatever happens.
 *   - Every row it creates is scoped by `smoke-test-attachments-*` and deleted
 *     at the end; stale rows from a failed run are removed first.
 *   - The fake provider is registered in THIS process's provider cache only.
 *
 * Run with:
 *   npm run smoke:attachment-privacy
 */

import { prisma } from '@/lib/db/client';
import { streamChat } from '@/lib/orchestration/chat';
import type { LlmProvider } from '@/lib/orchestration/llm/provider';
import { registerProviderInstance } from '@/lib/orchestration/llm/provider-manager';
import type {
  ContentPart,
  LlmMessage,
  LlmResponse,
  ModelInfo,
  StreamChunk,
} from '@/lib/orchestration/llm/types';
import { prepareAttachments } from '@/lib/orchestration/privacy/attachments';
import { createPrivacyScope, runInPrivacyScope } from '@/lib/orchestration/privacy/scope';
import { invalidateOrchestrationSettingsCache } from '@/lib/orchestration/settings';
import { forgetOrgProviderPolicy } from '@/lib/orchestration/llm/org-provider-policy';
import { registerMediaProcessor } from '@/lib/privacy/adapters/registry';
import type { MediaProcessor, PrivacyPolicy } from '@/lib/privacy/adapters/types';
import { isMultiTenant, runAsOrg, runAsSystem } from '@/lib/tenancy/context';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { writeOrgPrivacyServices } from '@/lib/tenancy/org-settings';
import type { ChatEvent, PrivacySummary } from '@/types/orchestration';
import { privacySummarySchema } from '@/lib/validations/orchestration';
import { readImage } from '@/lib/privacy/media/core-processor';
import { closeOcrWorkers } from '@/lib/privacy/media/ocr';
import {
  closeDocumentWorkers,
  documentWorkerPids,
  setDocumentWorkerEntryForTests,
} from '@/lib/privacy/media/documents';
import path from 'node:path';
import { attachment, DOCX_MEDIA_TYPE, makeDocx, makePdf } from '@/tests/helpers/attachment-files';
import {
  makeLowConfidencePng,
  makeNoTextPng,
  makePayslipPng,
  PAYSLIP_PLAIN,
  PAYSLIP_SEEDED,
} from '@/tests/helpers/attachment-images';

const PREFIX = 'smoke-test-attachments';
const PROVIDER = `${PREFIX}-provider`;
const MODEL = 'smoke-attachments-model';
const AGENT_SLUG = `${PREFIX}-agent`;
const ORG_SLUG = `${PREFIX}-org`;

// Seeded identifiers, a different set in each file, so a leak names its file.
const PDF_NAME = 'Dr Priya Sharma';
const PDF_EMAIL = 'priya.sharma@example.com';
const DOCX_NAME = 'Dr Tomasz Nowak';
const DOCX_NINO = 'TJ 33 15 36 A';
const CSV_EMAIL = 'aisha.bello@example.org';
const TXT_PHONE = '07700 900456';
const TXT_EMAIL = 'liam.walsh@example.net';
const SEEDED = [
  'Priya Sharma',
  PDF_EMAIL,
  'Tomasz Nowak',
  DOCX_NINO,
  CSV_EMAIL,
  TXT_PHONE,
  TXT_EMAIL,
];

let failures = 0;
function check(ok: boolean, label: string): void {
  console.log(`    ${ok ? '✓' : '✗'} ${label}`);
  if (!ok) failures++;
}

async function files() {
  return {
    pdf: attachment(
      'referral letter.pdf',
      'application/pdf',
      makePdf([
        [
          `Referral for ${PDF_NAME}, seen in clinic on Tuesday.`,
          `Please reply to ${PDF_EMAIL} with the appointment details.`,
        ],
      ])
    ),
    scan: attachment('scanned form.pdf', 'application/pdf', makePdf([null])),
    docx: attachment(
      'staff record.docx',
      DOCX_MEDIA_TYPE,
      makeDocx([`Employee: ${DOCX_NAME}`, `NI number ${DOCX_NINO} is on file for payroll.`])
    ),
    csv: attachment(
      'contacts.csv',
      'text/csv',
      Buffer.from(`role,email\nbuyer,${CSV_EMAIL}\n`, 'utf-8')
    ),
    txt: attachment(
      'notes.txt',
      'text/plain',
      Buffer.from(`Call him on ${TXT_PHONE} or write to ${TXT_EMAIL}.`, 'utf-8')
    ),
    md: attachment('readme.md', 'text/markdown', Buffer.from('# Plan\n\nNothing personal.')),
    blurry: attachment('blurry photo.png', 'image/png', await makeLowConfidencePng()),
    landscape: attachment('landscape.png', 'image/png', makeNoTextPng()),
    payslip: attachment('payslip.png', 'image/png', makePayslipPng()),
  };
}

/**
 * The fake provider: records every request whole; asks for one tool on the
 * first request of a turn when `toolLoop` is set; answers with the first
 * PERSON and EMAIL placeholders it was sent, so restoring can be seen.
 */
function recordingProvider(received: LlmMessage[][], toolLoop: { on: boolean }): LlmProvider {
  return {
    name: PROVIDER,
    isLocal: false,
    async chat(): Promise<LlmResponse> {
      throw new Error('the smoke provider streams only');
    },
    async *chatStream(messages: LlmMessage[]): AsyncIterable<StreamChunk> {
      received.push(structuredClone(messages));
      const done = { type: 'done' as const, usage: { inputTokens: 10, outputTokens: 10 } };
      const last = messages[messages.length - 1];
      if (toolLoop.on && last.role === 'user') {
        yield {
          type: 'tool_call',
          toolCall: {
            id: 'call-1',
            name: 'get_pattern_detail',
            arguments: { pattern_number: 999 },
          },
        };
        yield { ...done, finishReason: 'tool_use' };
        return;
      }
      const text = JSON.stringify(messages);
      const person = /\[PERSON_\d+\]/.exec(text)?.[0] ?? 'nobody';
      const email = /\[EMAIL_\d+\]/.exec(text)?.[0] ?? 'nothing';
      yield { type: 'text', content: `Noted ${person} at ${email}.` };
      yield { ...done, finishReason: 'stop' };
    },
    async embed(): Promise<number[]> {
      throw new Error('the smoke provider does not embed');
    },
    async listModels(): Promise<ModelInfo[]> {
      return [];
    },
    async testConnection() {
      return { ok: true, models: [] };
    },
  };
}

async function setMode(privacyMode: string): Promise<void> {
  await prisma.aiOrchestrationSettings.update({
    where: { slug: 'global' },
    data: { privacyMode },
  });
  invalidateOrchestrationSettingsCache();
}

async function makeAgent(userId: string, suffix: string, withTool = false) {
  const tool = withTool
    ? await prisma.aiCapability.findFirst({
        where: { slug: 'get_pattern_detail', isActive: true },
        select: { id: true },
      })
    : null;
  if (withTool && !tool) throw new Error('get_pattern_detail is not seeded: run npm run db:seed');
  return prisma.aiAgent.create({
    data: {
      slug: `${AGENT_SLUG}-${suffix}`,
      name: `Smoke Attachments Agent (${suffix})`,
      description: 'Throwaway agent for scripts/smoke/attachment-privacy.ts — safe to delete.',
      provider: PROVIDER,
      model: MODEL,
      systemInstructions: 'You are a support agent.',
      enableImageInput: true,
      enableDocumentInput: true,
      isActive: true,
      createdBy: userId,
      ...(tool ? { capabilities: { create: { capabilityId: tool.id } } } : {}),
    },
  });
}

async function turn(
  agentSlug: string,
  userId: string,
  message: string,
  attachments: ReturnType<typeof attachment>[]
) {
  const events: ChatEvent[] = [];
  for await (const event of streamChat({ message, agentSlug, userId, attachments })) {
    events.push(event);
  }
  const started = events.find((e) => e.type === 'start');
  const conversationId = started?.type === 'start' ? started.conversationId : null;
  const error = events.find((e) => e.type === 'error');
  const reply = events.map((e) => (e.type === 'content' ? e.delta : '')).join('');
  return { events, conversationId, error, reply };
}

function lastUserParts(request: LlmMessage[]): ContentPart[] {
  const user = [...request].reverse().find((m) => m.role === 'user');
  if (!user || typeof user.content === 'string') return [];
  return user.content;
}

/**
 * The seeded values anywhere in what the provider received: every request,
 * serialised whole, with the bytes of any file part decoded too, since a
 * provider adapter decodes a text document's bytes before sending them.
 */
function leaked(requests: LlmMessage[][]): string[] {
  const decoded = requests
    .flat()
    .flatMap((m) => (typeof m.content === 'string' ? [] : m.content))
    .map((p) =>
      p.type !== 'text' && p.source.type === 'base64'
        ? Buffer.from(p.source.data, 'base64').toString('latin1')
        : ''
    );
  const text = JSON.stringify(requests) + decoded.join('\n');
  return SEEDED.filter((v) => text.includes(v));
}

async function turnSummary(conversationId: string | null): Promise<PrivacySummary | null> {
  if (!conversationId) return null;
  const row = await prisma.aiMessage.findFirst({
    where: { conversationId, role: 'assistant' },
    orderBy: { createdAt: 'desc' },
    select: { metadata: true },
  });
  const metadata = row?.metadata;
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const parsed = privacySummarySchema.safeParse(metadata.privacy);
  return parsed.success ? parsed.data : null;
}

/** Counts how often an app processor reads, wrapping core's text decoding for markdown. */
const markdownReads = { count: 0 };
const markdownReader: MediaProcessor = {
  id: 'smoke.markdown-reader',
  egress: 'in_process',
  mediaTypes: ['text/markdown'],
  async read(input) {
    markdownReads.count++;
    return {
      kind: 'document',
      text: `Read by the app's reader: ${Buffer.from(input.bytes).toString('utf-8')}`,
    };
  },
};

async function pseudonymiseTurn(
  userId: string,
  received: LlmMessage[][],
  toolLoop: { on: boolean }
) {
  console.log('\n════ 1. pseudonymise: PDF, DOCX, CSV, text and markdown, with a tool loop ════');
  await setMode('pseudonymise');
  const agent = await makeAgent(userId, 'pseudonymise', true);
  received.length = 0;
  toolLoop.on = true;
  markdownReads.count = 0;
  const f = await files();
  const result = await turn(agent.slug, userId, 'Please summarise these for me.', [
    f.pdf,
    f.docx,
    f.csv,
    f.txt,
    f.md,
  ]);
  toolLoop.on = false;
  console.log(`    requests: ${received.length}; error: ${JSON.stringify(result.error ?? null)}`);
  console.log(`    reply: ${JSON.stringify(result.reply)}`);
  check(!result.error, 'the turn was answered');
  check(received.length === 2, 'the provider was called twice: the tool loop ran');
  const parts = received.map(lastUserParts);
  check(
    parts.every((p) => p.length === 6 && p.every((part) => part.type === 'text')),
    'every request carried the message and five documents, all as text parts'
  );
  check(
    JSON.stringify(parts[0]) === JSON.stringify(parts[1]),
    'the tool loop resent the same prepared parts'
  );
  const leaks = leaked(received);
  check(leaks.length === 0, `no seeded value reached the provider (${leaks.join(', ') || 'none'})`);
  const text = JSON.stringify(received);
  check(
    [
      '[Document: referral letter.pdf]',
      '[Document: staff record.docx]',
      '[Document: contacts.csv]',
      '[Document: notes.txt]',
    ].every((h) => text.includes(h)),
    'each document is headed with its file name'
  );
  check(
    /\[PERSON_\d+\]/.test(text) && /\[EMAIL_\d+\]/.test(text) && /\[UK_NINO_\d+\]/.test(text),
    'the documents carried placeholders in place of the values'
  );
  check(
    result.reply.includes('Priya Sharma') && result.reply.includes(PDF_EMAIL),
    "the reply's placeholders were put back"
  );
  check(markdownReads.count === 1, "the app's markdown reader was asked once for the turn");
  check(
    text.includes("Read by the app's reader"),
    "the app's processor read the markdown file, before core's"
  );
  const saved = await prisma.aiMessage.findMany({
    where: { conversationId: result.conversationId ?? '' },
    select: { role: true, content: true, metadata: true },
  });
  // The reply is the model's answer, restored, and is meant to be kept; every
  // other column of every row must hold nothing read from a file.
  const stored = JSON.stringify(
    saved.map((m) => (m.role === 'assistant' ? { metadata: m.metadata } : m))
  );
  const kept = [...SEEDED, 'Referral for', 'payroll', "Read by the app's reader"].filter((v) =>
    stored.includes(v)
  );
  check(
    kept.length === 0,
    `nothing read from the files was stored in the turn's rows (${kept.join(', ') || 'none'})`
  );
}

async function offTurn(userId: string, received: LlmMessage[][]) {
  console.log('\n════ 2. off: a DOCX as text, a PDF as the file ════');
  await setMode('off');
  const agent = await makeAgent(userId, 'off');
  received.length = 0;
  const f = await files();
  const result = await turn(agent.slug, userId, 'Here are two files.', [f.docx, f.pdf]);
  const parts = received.length > 0 ? lastUserParts(received[0]) : [];
  console.log(`    parts: ${JSON.stringify(parts.map((p) => p.type))}`);
  check(!result.error, 'the turn was answered');
  const docx = parts[1];
  check(
    docx?.type === 'text' && docx.text.includes(DOCX_NINO) && docx.text.includes('Tomasz Nowak'),
    'the DOCX reached the provider as readable text'
  );
  const pdf = parts[2];
  check(
    pdf?.type === 'document' && pdf.source.mediaType === 'application/pdf',
    'the PDF reached the provider as the file'
  );
  return received.length > 0 ? received[0] : null;
}

async function blockTurn(userId: string, received: LlmMessage[][]) {
  console.log('\n════ 3. block: a message that is only a document holding personal data ════');
  await setMode('block');
  const agent = await makeAgent(userId, 'block');
  received.length = 0;
  const result = await turn(agent.slug, userId, '', [(await files()).docx]);
  console.log(`    requests: ${received.length}; error: ${JSON.stringify(result.error ?? null)}`);
  check(received.length === 0, 'the provider received nothing');
  check(
    result.error?.type === 'error' && result.error.code === 'privacy_blocked',
    'the turn was refused for personal details'
  );
}

async function detectTurn(
  userId: string,
  received: LlmMessage[][],
  offRequest: LlmMessage[] | null
) {
  console.log('\n════ 4. detect: nothing sent changes, and the documents are counted ════');
  await setMode('detect');
  const agent = await makeAgent(userId, 'detect');
  received.length = 0;
  const f = await files();
  const result = await turn(agent.slug, userId, 'Here are two files.', [f.docx, f.pdf]);
  check(!result.error, 'the turn was answered');
  check(
    offRequest !== null &&
      received.length === 1 &&
      JSON.stringify(lastUserParts(received[0])) === JSON.stringify(lastUserParts(offRequest)),
    'the files went exactly as they do under off'
  );
  const summary = await turnSummary(result.conversationId);
  console.log(`    privacy: ${JSON.stringify(summary)}`);
  check(summary?.mode === 'detect', 'the turn has a privacy record in detect');
  check((summary?.counts.UK_NINO ?? 0) >= 1, "the DOCX's NI number was counted");
  check((summary?.counts.EMAIL ?? 0) >= 1, "the PDF's email, sent as the file, was counted");
}

async function unreadableTurns(userId: string, received: LlmMessage[][]) {
  console.log(
    '\n════ 5. pseudonymise: a PDF with no text layer, a blurred image, an image with no text ════'
  );
  await setMode('pseudonymise');
  const agent = await makeAgent(userId, 'unreadable');
  const f = await files();
  for (const [file, label] of [
    [f.scan, 'a PDF with no text layer'],
    [f.blurry, 'a blurred image'],
    [f.landscape, 'an image with no text'],
  ] as const) {
    received.length = 0;
    const before = await prisma.aiConversation.count({ where: { agentId: agent.id } });
    const result = await turn(agent.slug, userId, 'Can you read this?', [file]);
    const after = await prisma.aiConversation.count({ where: { agentId: agent.id } });
    const messages = await prisma.aiMessage.count({
      where: { conversation: { agentId: agent.id } },
    });
    console.log(`    ${label}: ${JSON.stringify(result.error ?? null)}`);
    check(
      result.error?.type === 'error' &&
        result.error.code === 'ATTACHMENT_UNREADABLE' &&
        result.error.message.includes(`"${file.name}"`),
      `${label} ends the turn with an error naming the file`
    );
    check(received.length === 0, `${label}: the provider received nothing`);
    check(before === after && messages === 0, `${label}: no conversation or message was saved`);
  }
}

async function externalProcessor() {
  console.log('\n════ 6. an outside processor an org has not approved is not called ════');
  if (!isMultiTenant()) {
    check(false, 'this case needs TENANCY_MODE=multi (the npm script sets it)');
    return;
  }
  const calls = { count: 0 };
  registerMediaProcessor({
    id: 'smoke.outside-reader',
    egress: 'external',
    jurisdiction: 'UK',
    mediaTypes: ['text/plain'],
    async read() {
      calls.count++;
      return { kind: 'document', text: 'read by the outside service' };
    },
  });
  const org = await runAsSystem('smoke: attachment-privacy setup', () =>
    prisma.org.create({
      data: { name: 'Smoke attachments org', slug: ORG_SLUG },
      select: { id: true },
    })
  );
  const policy: PrivacyPolicy = {
    mode: 'pseudonymise',
    ignoredEntityTypes: [],
    protectLocalProviders: false,
    onDetectorFailure: 'fallback',
    confidentialPersonal: 'allow',
    confidentialCommercial: 'allow',
  };
  const { txt } = await files();
  const prepare = () =>
    runAsOrg(org.id, () =>
      runInPrivacyScope(createPrivacyScope({ scopeId: `${PREFIX}-scope`, orgId: org.id }), () =>
        prepareAttachments([txt], {
          policy: { policy, forwardedUntouched: false },
        })
      )
    );
  const refused = await prepare();
  const first = refused.parts[0];
  check(calls.count === 0, 'not approved: the outside processor was never called');
  check(
    first?.type === 'text' && first.text.includes(TXT_EMAIL),
    "and core's processor read the file instead"
  );
  await runAsOrg(org.id, () => writeOrgPrivacyServices(org.id, ['smoke.outside-reader']));
  forgetOrgProviderPolicy(org.id);
  const approved = await prepare();
  const second = approved.parts[0];
  check(calls.count === 1, 'approved: the outside processor was called');
  check(
    second?.type === 'text' && second.text.includes('read by the outside service'),
    'and its reading was used'
  );
}

/** An agent from {@link makeAgent} with its "Send attachments that cannot be checked" switch set. */
async function makeSwitchAgent(userId: string, suffix: string, on: boolean) {
  const agent = await makeAgent(userId, suffix);
  return prisma.aiAgent.update({
    where: { id: agent.id },
    data: { sendUncheckedAttachments: on },
  });
}

async function switchOffRefuses(userId: string, received: LlmMessage[][]) {
  console.log('\n════ 7a. switch off, pseudonymise: a scan with a readable document ════');
  await setMode('pseudonymise');
  const agent = await makeSwitchAgent(userId, 'switch-off', false);
  received.length = 0;
  const f = await files();
  const result = await turn(agent.slug, userId, 'Here are two files.', [f.docx, f.scan]);
  const messages = await prisma.aiMessage.count({
    where: { conversation: { agentId: agent.id } },
  });
  console.log(`    error: ${JSON.stringify(result.error ?? null)}`);
  check(
    result.error?.type === 'error' &&
      result.error.code === 'ATTACHMENT_UNREADABLE' &&
      result.error.message.includes(`"${f.scan.name}"`) &&
      !result.error.message.includes(f.docx.name),
    'the turn ends with an error naming the scan, and only the scan'
  );
  check(received.length === 0, 'the provider received nothing');
  check(messages === 0, 'nothing was saved');
}

async function switchOnSendsUnchecked(userId: string, received: LlmMessage[][]) {
  console.log('\n════ 7b. switch on, pseudonymise: a scan with two readable documents ════');
  await setMode('pseudonymise');
  const agent = await makeSwitchAgent(userId, 'switch-on', true);
  received.length = 0;
  const f = await files();
  // The text file's bytes hold seeded values as they are, so it would show
  // in the whole-request check below if it went as uploaded.
  const result = await turn(agent.slug, userId, 'Here are three files.', [f.docx, f.txt, f.scan]);
  console.log(`    requests: ${received.length}; error: ${JSON.stringify(result.error ?? null)}`);
  check(!result.error, 'the turn was answered');
  const parts = received.length > 0 ? lastUserParts(received[0]) : [];
  console.log(`    parts: ${JSON.stringify(parts.map((p) => p.type))}`);
  const scan = parts.find((p) => p.type === 'document');
  check(
    scan?.type === 'document' &&
      scan.source.type === 'base64' &&
      scan.source.mediaType === 'application/pdf' &&
      scan.source.data === f.scan.data,
    'the scan reached the provider as uploaded, byte for byte'
  );
  const docx = parts.find(
    (p) => p.type === 'text' && p.text.includes('[Document: staff record.docx]')
  );
  check(
    docx?.type === 'text' && /\[UK_NINO_\d+\]/.test(docx.text),
    'the DOCX went as text, masked'
  );
  check(parts.filter((p) => p.type === 'document').length === 1, 'only the scan went as a file');
  // The whole of every request, serialised, with every file's bytes decoded.
  const leaks = leaked(received);
  check(
    leaks.length === 0,
    `no seeded value is anywhere in the whole request (${leaks.join(', ') || 'none'})`
  );
  const summary = await turnSummary(result.conversationId);
  console.log(`    privacy: ${JSON.stringify(summary)}`);
  check(
    JSON.stringify(summary?.uncheckedAttachments) ===
      JSON.stringify([{ name: f.scan.name, mediaType: 'application/pdf' }]),
    "the turn's privacy summary names the scan as sent unchecked, and nothing else"
  );
  check(summary?.mode === 'pseudonymise', 'the summary is under pseudonymise');
}

async function switchOnUnderBlock(userId: string, received: LlmMessage[][]) {
  console.log('\n════ 7c. switch on, block: a scan is still refused ════');
  await setMode('block');
  const agent = await makeSwitchAgent(userId, 'switch-block', true);
  received.length = 0;
  const f = await files();
  const result = await turn(agent.slug, userId, 'Can you read this?', [f.scan]);
  console.log(`    error: ${JSON.stringify(result.error ?? null)}`);
  check(
    result.error?.type === 'error' &&
      result.error.code === 'ATTACHMENT_UNREADABLE' &&
      result.error.message.includes(`"${f.scan.name}"`),
    'the turn ends with an error naming the scan'
  );
  check(received.length === 0, 'the provider received nothing');
}

/** The image parts of a request's last user message. */
function imageParts(request: LlmMessage[]): Extract<ContentPart, { type: 'image' }>[] {
  return lastUserParts(request).filter(
    (p): p is Extract<ContentPart, { type: 'image' }> => p.type === 'image'
  );
}

/** What core's OCR reads in an image part the provider received: a second pass. */
async function secondPass(part: Extract<ContentPart, { type: 'image' }>): Promise<string> {
  if (part.source.type !== 'base64') return '';
  const read = await readImage(
    { mediaType: part.source.mediaType, bytes: Buffer.from(part.source.data, 'base64') },
    { signal: new AbortController().signal, scopeId: `${PREFIX}-second-pass` }
  );
  return read.kind === 'image' ? read.words.map((w) => w.text).join(' ') : '';
}

async function paintedPayslip(userId: string, received: LlmMessage[][], toolLoop: { on: boolean }) {
  console.log('\n════ 8a. pseudonymise: a payslip image, painted, with a tool loop ════');
  await setMode('pseudonymise');
  const agent = await makeAgent(userId, 'payslip', true);
  received.length = 0;
  toolLoop.on = true;
  const f = await files();
  const started = Date.now();
  const result = await turn(agent.slug, userId, 'What does my payslip say?', [f.payslip]);
  toolLoop.on = false;
  console.log(
    `    requests: ${received.length}; error: ${JSON.stringify(result.error ?? null)}; ${Date.now() - started} ms`
  );
  check(!result.error, 'the turn was answered');
  check(received.length === 2, 'the provider was called twice: the tool loop ran');
  const images = received.map(imageParts);
  check(
    images.every(
      (list) =>
        list.length === 1 &&
        list[0].source.type === 'base64' &&
        list[0].source.mediaType === 'image/png'
    ),
    'every request carried the payslip as one PNG image'
  );
  const [first, second] = images.map((list) => list[0]);
  check(
    first?.source.type === 'base64' &&
      first.source.data !== f.payslip.data &&
      JSON.stringify(first) === JSON.stringify(second),
    'the image sent is not the upload, and the second request resent the same painted image'
  );
  const seen = first ? await secondPass(first) : '';
  console.log(`    second OCR pass: ${JSON.stringify(seen)}`);
  const found = Object.values(PAYSLIP_SEEDED).filter((v) => seen.includes(v));
  check(
    found.length === 0,
    `a second OCR pass finds none of the seeded values (${found.join(', ') || 'none'})`
  );
  check(
    PAYSLIP_PLAIN.every((w) => seen.includes(w)),
    'the text outside the painted boxes still reads'
  );
  const summary = await turnSummary(result.conversationId);
  console.log(`    privacy: ${JSON.stringify(summary)}`);
  check(
    (summary?.counts.EMAIL ?? 0) >= 1 && (summary?.counts.UK_NINO ?? 0) >= 1,
    "what was painted is counted on the turn's privacy record"
  );
}

async function blockedPayslip(userId: string, received: LlmMessage[][]) {
  console.log('\n════ 8b. block: a payslip image holding personal details ════');
  await setMode('block');
  const agent = await makeAgent(userId, 'payslip-block');
  received.length = 0;
  const f = await files();
  const result = await turn(agent.slug, userId, 'What does my payslip say?', [f.payslip]);
  console.log(`    error: ${JSON.stringify(result.error ?? null)}`);
  check(
    result.error?.type === 'error' &&
      result.error.code === 'ATTACHMENT_UNREADABLE' &&
      result.error.message.includes(`"${f.payslip.name}" contains personal details`),
    'the turn ends naming the payslip as holding personal details'
  );
  check(received.length === 0, 'the provider received nothing');
}

async function detectedPayslip(userId: string, received: LlmMessage[][]) {
  console.log('\n════ 8c. detect: a payslip image is sent as uploaded and counted ════');
  await setMode('detect');
  const agent = await makeAgent(userId, 'payslip-detect');
  received.length = 0;
  const f = await files();
  const result = await turn(agent.slug, userId, 'What does my payslip say?', [f.payslip]);
  check(!result.error, 'the turn was answered');
  const image = received.length > 0 ? imageParts(received[0])[0] : undefined;
  check(
    image?.source.type === 'base64' && image.source.data === f.payslip.data,
    'the payslip reached the provider byte for byte as uploaded'
  );
  const summary = await turnSummary(result.conversationId);
  console.log(`    privacy: ${JSON.stringify(summary)}`);
  check(
    (summary?.counts.EMAIL ?? 0) >= 1 && (summary?.counts.PHONE ?? 0) >= 1,
    'what the payslip holds was counted'
  );
}

async function blurryUnchecked(userId: string, received: LlmMessage[][]) {
  console.log('\n════ 8d. switch on, pseudonymise: a blurred image goes unchecked ════');
  await setMode('pseudonymise');
  const agent = await makeSwitchAgent(userId, 'blurry-switch-on', true);
  received.length = 0;
  const f = await files();
  const result = await turn(agent.slug, userId, 'Can you read this?', [f.blurry]);
  check(!result.error, 'the turn was answered');
  const image = received.length > 0 ? imageParts(received[0])[0] : undefined;
  check(
    image?.source.type === 'base64' && image.source.data === f.blurry.data,
    'the blurred image reached the provider as uploaded'
  );
  const summary = await turnSummary(result.conversationId);
  check(
    JSON.stringify(summary?.uncheckedAttachments) ===
      JSON.stringify([{ name: f.blurry.name, mediaType: 'image/png' }]),
    "the turn's privacy summary names it as sent unchecked"
  );
}

async function cleanUp(): Promise<void> {
  const agents = await prisma.aiAgent.findMany({
    where: { slug: { startsWith: AGENT_SLUG } },
    select: { id: true },
  });
  for (const { id } of agents) {
    await prisma.aiMessage.deleteMany({ where: { conversation: { agentId: id } } });
    await prisma.aiCostLog.deleteMany({ where: { agentId: id } });
    await prisma.aiConversation.deleteMany({ where: { agentId: id } });
    await prisma.aiAgent.delete({ where: { id } });
  }
  await prisma.aiProviderModel.deleteMany({ where: { providerSlug: PROVIDER } });
  await runAsSystem('smoke: attachment-privacy cleanup', () =>
    prisma.org.deleteMany({ where: { slug: ORG_SLUG } })
  );
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function documentsInWorker(userId: string, received: LlmMessage[][]) {
  console.log('\n════ 9a. pseudonymise: a PDF and a DOCX, read by a worker process ════');
  await setMode('pseudonymise');
  const agent = await makeAgent(userId, 'worker-docs');
  received.length = 0;
  await closeDocumentWorkers();
  const f = await files();
  const result = await turn(agent.slug, userId, 'Here are two files.', [f.pdf, f.docx]);
  const pids = documentWorkerPids();
  console.log(`    worker pids: ${JSON.stringify(pids)}; this process: ${process.pid}`);
  check(!result.error, 'the turn was answered');
  check(
    pids.length > 0 && !pids.includes(process.pid),
    'the documents were read by a worker process, not this one'
  );
  const parts = received.length > 0 ? lastUserParts(received[0]) : [];
  check(
    parts.length === 3 && parts.every((p) => p.type === 'text'),
    'the message and both documents reached the provider as text parts'
  );
  const leaks = leaked(received);
  check(leaks.length === 0, `no seeded value reached the provider (${leaks.join(', ') || 'none'})`);
  const text = JSON.stringify(received);
  check(
    /\[PERSON_\d+\]/.test(text) && /\[EMAIL_\d+\]/.test(text) && /\[UK_NINO_\d+\]/.test(text),
    'the documents carried placeholders in place of the values'
  );
}

async function hangingDocument(userId: string, received: LlmMessage[][]) {
  console.log('\n════ 9b. pseudonymise: a document whose parse never returns ════');
  await setMode('pseudonymise');
  const agent = await makeAgent(userId, 'worker-hang');
  received.length = 0;
  await setDocumentWorkerEntryForTests(
    path.join(process.cwd(), 'tests', 'fixtures', 'privacy', 'document-workers', 'hang.mjs')
  );
  const f = await files();
  let ticks = 0;
  let worst = 0;
  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    worst = Math.max(worst, now - last);
    last = now;
    ticks++;
  }, 100);
  let hungPid: number | undefined;
  const watch = setInterval(() => {
    hungPid ??= documentWorkerPids()[0];
  }, 50);
  const started = Date.now();
  const result = await turn(agent.slug, userId, 'Here is a file.', [f.pdf]);
  const took = Date.now() - started;
  clearInterval(timer);
  clearInterval(watch);
  await setDocumentWorkerEntryForTests(null);
  console.log(
    `    took ${took} ms; timer ticks ${ticks}, longest gap ${worst} ms; hung worker pid ${hungPid}; error: ${JSON.stringify(result.error ?? null)}`
  );
  check(
    result.error?.type === 'error' &&
      result.error.code === 'ATTACHMENT_UNREADABLE' &&
      result.error.message.includes(`"${f.pdf.name}"`),
    'the turn ends with an error naming the file'
  );
  check(took < 16_000, "inside core's 15 s read timeout");
  check(received.length === 0, 'the provider received nothing');
  // Killed at the hard stop; reaped a moment later.
  let goneAfter = -1;
  for (let waited = 0; hungPid !== undefined && waited <= 2_000; waited += 25) {
    if (!pidAlive(hungPid)) {
      goneAfter = waited;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  console.log(`    hung worker gone ${goneAfter} ms after the turn ended`);
  check(goneAfter >= 0, 'the hung worker process is gone');
  check(worst < 1_000, 'this process kept answering while the worker spun (no gap of a second)');

  received.length = 0;
  const next = await turn(agent.slug, userId, 'Here are two files.', [f.pdf, f.docx]);
  check(!next.error, "the next turn's documents were read");
  const leaks = leaked(received);
  check(
    received.length === 1 && leaks.length === 0,
    `and reached the provider masked (${leaks.join(', ') || 'none'})`
  );
}

async function main(): Promise<void> {
  const user = await prisma.user.findFirst({ select: { id: true } });
  if (!user) throw new Error('No user rows in the dev DB: seed one first.');
  const before = await prisma.aiOrchestrationSettings.findUnique({
    where: { slug: 'global' },
    select: { privacyMode: true },
  });
  if (!before) throw new Error('No orchestration settings row: open the settings page once.');

  await cleanUp();
  try {
    // A model that can read images and PDFs as files, so `off` and `detect`
    // send them; the capability check is asked of what is actually sent.
    await prisma.aiProviderModel.create({
      data: {
        slug: `${PREFIX}-model`,
        providerSlug: PROVIDER,
        modelId: MODEL,
        name: 'Smoke attachments model',
        description:
          'Throwaway model row for scripts/smoke/attachment-privacy.ts — safe to delete.',
        capabilities: ['chat', 'vision', 'documents'],
        tierRole: 'worker',
        reasoningDepth: 'medium',
        latency: 'fast',
        costEfficiency: 'high',
        contextLength: 'high',
        toolUse: 'moderate',
        bestRole: 'Smoke test',
        isDefault: false,
        isActive: true,
        createdBy: user.id,
      },
    });
    registerMediaProcessor(markdownReader);
    const received: LlmMessage[][] = [];
    const toolLoop = { on: false };
    registerProviderInstance(PROVIDER, recordingProvider(received, toolLoop));

    await pseudonymiseTurn(user.id, received, toolLoop);
    const offRequest = await offTurn(user.id, received);
    await blockTurn(user.id, received);
    await detectTurn(user.id, received, offRequest);
    await unreadableTurns(user.id, received);
    await externalProcessor();
    await paintedPayslip(user.id, received, toolLoop);
    await blockedPayslip(user.id, received);
    await detectedPayslip(user.id, received);
    await blurryUnchecked(user.id, received);
    await switchOffRefuses(user.id, received);
    await switchOnSendsUnchecked(user.id, received);
    await switchOnUnderBlock(user.id, received);
    await documentsInWorker(user.id, received);
    await hangingDocument(user.id, received);
  } finally {
    await setMode(before.privacyMode);
    // A turn's reply embedding is fire-and-forget: let it settle first.
    await new Promise((r) => setTimeout(r, 500));
    await cleanUp();
    await closeOcrWorkers();
    await setDocumentWorkerEntryForTests(null);
    console.log(`\n[cleanup] privacy mode restored (${before.privacyMode}); smoke rows removed`);
  }

  await prisma.$disconnect();
  if (failures > 0) {
    console.error(`\n✗ ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\n✓ attachment privacy smoke passed');
}

runAsOrg(INSTALL_ORG_ID, main, { source: 'job' }).catch(async (err) => {
  console.error('\n✗ smoke script failed:', err);
  try {
    await prisma.$disconnect();
  } catch {
    /* ignore */
  }
  process.exit(1);
});
