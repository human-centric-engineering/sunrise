// @vitest-environment happy-dom

/**
 * Tests for buildMessages — the pure LlmMessage[] composer used by the
 * streaming chat handler.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { logger } = await import('@/lib/logging');
const { buildMessages, buildMessagesAndBreakdown, isLeftOutOfHistory } =
  await import('@/lib/orchestration/chat/message-builder');
const { MAX_HISTORY_MESSAGES } = await import('@/lib/orchestration/chat/types');
const { getTextContent } = await import('@/lib/orchestration/llm/types');
const { estimateTokens } = await import('@/lib/orchestration/chat/token-estimator');

const loggerWarn = logger.warn as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('isLeftOutOfHistory', () => {
  it('leaves out an error marker', () => {
    expect(isLeftOutOfHistory({ error: true, errorCode: 'truncated_no_output' })).toBe(true);
  });

  it('leaves out a row a privacy refusal marked (§127 t-1014)', () => {
    expect(isLeftOutOfHistory({ excludedFromHistory: 'privacy_blocked' })).toBe(true);
    // A reason a later version adds is left out too, not let back in.
    expect(isLeftOutOfHistory({ excludedFromHistory: 'some_later_reason' })).toBe(true);
  });

  it('keeps every other row, including the many with no metadata', () => {
    for (const metadata of [
      null,
      undefined,
      {},
      { error: false },
      { excludedFromHistory: null },
      [],
    ]) {
      expect(isLeftOutOfHistory(metadata)).toBe(false);
    }
  });
});

describe('buildMessagesAndBreakdown sources (t-1017)', () => {
  it('names where every message came from, and each history row by its index in what it was given', () => {
    const history = [
      { role: 'user', content: 'dropped by the cap' },
      { role: 'assistant', content: '' }, // a UI marker: skipped
      { role: 'tool', content: 'orphan', toolCallId: 'gone' }, // no call before it: dropped
      { role: 'user', content: 'kept' },
      { role: 'assistant', content: 'reply' },
    ];
    const { messages, sources } = buildMessagesAndBreakdown({
      systemInstructions: 'sys',
      contextBlock: 'context',
      userMemories: [
        { key: 'k', value: 'v' },
        { key: 'k2', value: 'v2' },
      ],
      conversationSummary: 'summary',
      omittedBeforeHistory: 3,
      history,
      maxHistoryMessages: 4,
      newUserMessage: 'new',
    });

    expect(sources).toEqual([
      { kind: 'system_prompt' },
      { kind: 'context' },
      { kind: 'memories' },
      { kind: 'memory', memoryIndex: 0 },
      { kind: 'memory', memoryIndex: 1 },
      { kind: 'summary' },
      { kind: 'note' },
      { kind: 'history', historyIndex: 3 },
      { kind: 'history', historyIndex: 4 },
      { kind: 'user_message' },
    ]);
    expect(sources).toHaveLength(messages.length);
    sources.forEach((source, i) => {
      if (source.kind === 'history') {
        expect(messages[i].content).toBe(history[source.historyIndex].content);
      }
    });
  });

  it('names a tool row and the call before it, and the unsummarised-rows note', () => {
    const history = [
      { role: 'user', content: 'old' },
      { role: 'user', content: 'q' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c1', name: 'f', arguments: {} }],
      },
      { role: 'tool', content: 'result', toolCallId: 'c1' },
    ];
    const { sources } = buildMessagesAndBreakdown({
      systemInstructions: 'sys',
      contextBlock: null,
      history,
      maxHistoryMessages: 3,
      newUserMessage: 'new',
    });
    expect(sources).toEqual([
      { kind: 'system_prompt' },
      { kind: 'note' },
      { kind: 'history', historyIndex: 1 },
      { kind: 'history', historyIndex: 2 },
      { kind: 'history', historyIndex: 3 },
      { kind: 'user_message' },
    ]);
  });

  it('names an opening turn, and a message with attachments', () => {
    const opening = buildMessagesAndBreakdown({
      systemInstructions: 'sys',
      contextBlock: null,
      history: [],
      newUserMessage: '',
      openingTurn: 'Greet them.',
    });
    expect(opening.sources).toEqual([{ kind: 'system_prompt' }, { kind: 'opening_turn' }]);

    const attached = buildMessagesAndBreakdown({
      systemInstructions: 'sys',
      contextBlock: null,
      history: [],
      newUserMessage: 'look',
      attachments: [{ name: 'a.png', mediaType: 'image/png', data: 'x' }],
    });
    expect(attached.sources).toEqual([{ kind: 'system_prompt' }, { kind: 'user_message' }]);
  });
});

describe('buildMessages', () => {
  it('places system instructions first and new user message last', () => {
    const messages = buildMessages({
      systemInstructions: 'You are a helpful agent.',
      contextBlock: null,
      history: [],
      newUserMessage: 'Hello',
    });

    expect(messages[0]).toEqual({
      role: 'system',
      content: '[Instructions]\nYou are a helpful agent.',
    });
    expect(messages[messages.length - 1]).toEqual({ role: 'user', content: 'Hello' });
  });

  it('appends the context block as a second system message when present', () => {
    const messages = buildMessages({
      systemInstructions: 'System.',
      contextBlock: '=== LOCKED CONTEXT ===\nfoo\n=== END LOCKED CONTEXT ===',
      history: [],
      newUserMessage: 'Hi',
    });

    expect(messages[0].role).toBe('system');
    expect(messages[1]).toEqual({
      role: 'system',
      content: '=== LOCKED CONTEXT ===\nfoo\n=== END LOCKED CONTEXT ===',
    });
    expect(messages[2]).toEqual({ role: 'user', content: 'Hi' });
  });

  it('omits the context block entirely when null', () => {
    const messages = buildMessages({
      systemInstructions: 'System.',
      contextBlock: null,
      history: [],
      newUserMessage: 'Hi',
    });

    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('system');
    expect(messages[1].role).toBe('user');
  });

  it('includes history verbatim when under the cap', () => {
    const history = Array.from({ length: 5 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `msg ${i}`,
    }));

    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history,
      newUserMessage: 'new',
    });

    // 1 system + 5 history + 1 user
    expect(messages).toHaveLength(7);
    expect(messages.slice(1, 6).map((m) => m.content)).toEqual([
      'msg 0',
      'msg 1',
      'msg 2',
      'msg 3',
      'msg 4',
    ]);
    // No truncation marker
    expect(
      messages.find((m) => getTextContent(m.content).includes('older messages omitted'))
    ).toBeUndefined();
  });

  it('truncates history over the cap and inserts an omission marker', () => {
    const history = Array.from({ length: MAX_HISTORY_MESSAGES + 5 }, (_, i) => ({
      role: 'user',
      content: `msg ${i}`,
    }));

    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history,
      newUserMessage: 'new',
    });

    const marker = messages.find((m) =>
      getTextContent(m.content).includes('older messages omitted')
    );
    expect(marker).toMatchObject({ role: 'system' });
    expect(marker?.content).toContain('5 older messages omitted');

    // Last history message must be the newest (msg 24).
    const lastHistory = messages[messages.length - 2];
    expect(lastHistory.content).toBe(`msg ${MAX_HISTORY_MESSAGES + 4}`);
    // First history message after the marker should be msg 5 (oldest kept).
    const markerIdx = messages.indexOf(marker!);
    expect(messages[markerIdx + 1].content).toBe('msg 5');
  });

  describe('maxHistoryMessages override', () => {
    it('uses the per-agent override instead of MAX_HISTORY_MESSAGES when set', () => {
      // Pick a value distinctly lower than the platform default so we can
      // see the override winning even when the agent has plenty of room.
      const cap = 5;
      const history = Array.from({ length: cap + 3 }, (_, i) => ({
        role: 'user',
        content: `msg ${i}`,
      }));

      const messages = buildMessages({
        systemInstructions: 'sys',
        contextBlock: null,
        history,
        newUserMessage: 'new',
        maxHistoryMessages: cap,
      });

      const marker = messages.find((m) =>
        getTextContent(m.content).includes('older messages omitted')
      );
      expect(marker?.content).toContain('3 older messages omitted');
      // Oldest kept is `msg 3` (history length 8, kept 5, dropped 3).
      const markerIdx = messages.indexOf(marker!);
      expect(messages[markerIdx + 1].content).toBe('msg 3');
    });

    it('honours `0` as a stateless agent (drops all verbatim history)', () => {
      const history = Array.from({ length: 3 }, (_, i) => ({
        role: 'user',
        content: `msg ${i}`,
      }));

      const messages = buildMessages({
        systemInstructions: 'sys',
        contextBlock: null,
        history,
        newUserMessage: 'new',
        maxHistoryMessages: 0,
      });

      // No verbatim history rows should survive — only the omission
      // marker plus the new user message.
      const verbatim = messages.filter(
        (m) => m.role === 'user' && getTextContent(m.content).startsWith('msg ')
      );
      expect(verbatim).toHaveLength(0);
      const marker = messages.find((m) =>
        getTextContent(m.content).includes('older messages omitted')
      );
      expect(marker?.content).toContain('3 older messages omitted');
    });

    it('falls back to MAX_HISTORY_MESSAGES when the override is null/undefined', () => {
      const history = Array.from({ length: MAX_HISTORY_MESSAGES + 2 }, (_, i) => ({
        role: 'user',
        content: `msg ${i}`,
      }));

      const messages = buildMessages({
        systemInstructions: 'sys',
        contextBlock: null,
        history,
        newUserMessage: 'new',
        maxHistoryMessages: null,
      });

      const marker = messages.find((m) =>
        getTextContent(m.content).includes('older messages omitted')
      );
      // Platform default kicks in: 2 should be dropped.
      expect(marker?.content).toContain('2 older messages omitted');
    });
  });

  describe("historyDropCount (the rolling summary's own boundary)", () => {
    // The chat handler's summary covers a prefix that deliberately reaches
    // PAST the cap, so it stays reusable for several turns (#654). The prompt
    // has to drop at the boundary the summary reached, or the extra messages
    // would be inside the summary and verbatim below it at the same time.
    const history = Array.from({ length: 20 }, (_, i) => ({
      role: 'user',
      content: `msg ${i}`,
    }));

    function markerOf(messages: ReturnType<typeof buildMessages>) {
      return messages.find((m) => getTextContent(m.content).includes('older messages omitted'));
    }

    it('drops more than the cap requires when the summary covers more', () => {
      const messages = buildMessages({
        systemInstructions: 'sys',
        contextBlock: null,
        history,
        newUserMessage: 'new',
        maxHistoryMessages: 15, // would drop 5 on its own
        historyDropCount: 8,
      });

      expect(markerOf(messages)?.content).toContain('8 older messages omitted');
      const verbatim = messages.filter(
        (m) => m.role === 'user' && /^msg \d+$/.test(getTextContent(m.content))
      );
      expect(getTextContent(verbatim[0].content)).toBe('msg 8');
      expect(verbatim).toHaveLength(12);
    });

    it('is a floor, not an override — the cap still wins when it demands more', () => {
      // A caller that under-reports must never be able to widen the window
      // past the agent's configured cap. Both numbers are floors; the larger
      // one decides.
      const messages = buildMessages({
        systemInstructions: 'sys',
        contextBlock: null,
        history,
        newUserMessage: 'new',
        maxHistoryMessages: 5, // demands 15 dropped
        historyDropCount: 2,
      });

      expect(markerOf(messages)?.content).toContain('15 older messages omitted');
    });

    it('clamps to the history length rather than slicing past the end', () => {
      const messages = buildMessages({
        systemInstructions: 'sys',
        contextBlock: null,
        history,
        newUserMessage: 'new',
        historyDropCount: 999,
      });

      expect(markerOf(messages)?.content).toContain('20 older messages omitted');
      const verbatim = messages.filter(
        (m) => m.role === 'user' && /^msg \d+$/.test(getTextContent(m.content))
      );
      expect(verbatim).toHaveLength(0);
    });

    it('changes nothing when it is absent', () => {
      const messages = buildMessages({
        systemInstructions: 'sys',
        contextBlock: null,
        history,
        newUserMessage: 'new',
        maxHistoryMessages: 15,
      });

      expect(markerOf(messages)?.content).toContain('5 older messages omitted');
    });

    it('never claims the summary covers more messages than it does', () => {
      // Found by /code-review round 2. The label is a claim the model acts on:
      // "summary of 8 earlier messages" over text describing 3 tells it the
      // other five are already accounted for. That gap is reachable two ways —
      // the handler keeping a stale summary when a fresh one could not be
      // produced, and token-budget truncation dropping past the count-based
      // boundary the summary was built for.
      const messages = buildMessages({
        systemInstructions: 'sys',
        contextBlock: null,
        history,
        newUserMessage: 'new',
        maxHistoryMessages: 15,
        historyDropCount: 8,
        conversationSummary: 'They discussed deployment.',
        conversationSummaryCovers: 3,
      });

      const summaryBlock = messages.find((m) =>
        getTextContent(m.content).includes('Conversation summary of')
      );
      const marker = markerOf(messages);

      // Three are summarised...
      expect(summaryBlock?.content).toContain('Conversation summary of 3 earlier messages');
      // ...and the remaining five are announced as omitted, not as covered.
      expect(marker?.content).toContain('5 older messages omitted');
      // Both blocks present, summary first — the gap is the MORE RECENT part of
      // the dropped span, since the summary always covers a prefix.
      expect(messages.indexOf(summaryBlock!)).toBeLessThan(messages.indexOf(marker!));
    });

    it('labels without a count when the summary covers none of this dropped span', () => {
      // /code-review round 3. Zero coverage does not mean "no summary" — it is
      // also what a summary whose pin has scrolled out of the 200-row load
      // window looks like: real context describing messages older than anything
      // still loaded, covering none of what is being dropped *here*. Skipping
      // the block threw that context away; inventing a count would overstate it
      // in the other direction. So it renders, unnumbered.
      const messages = buildMessages({
        systemInstructions: 'sys',
        contextBlock: null,
        history,
        newUserMessage: 'new',
        maxHistoryMessages: 15,
        conversationSummary: 'Everything from before this window.',
        conversationSummaryCovers: 0,
      });

      const summaryBlock = messages.find((m) =>
        getTextContent(m.content).includes('Conversation summary')
      );
      expect(summaryBlock?.content).toContain('[Conversation summary of earlier messages]');
      expect(summaryBlock?.content).not.toMatch(/summary of \d+ earlier/);
      expect(summaryBlock?.content).toContain('Everything from before this window.');
      // ...and all five dropped messages are still announced as omitted.
      expect(markerOf(messages)?.content).toContain('5 older messages omitted');
    });

    it('counts the wider drop in the summary block, so the label is not a lie', () => {
      const messages = buildMessages({
        systemInstructions: 'sys',
        contextBlock: null,
        history,
        newUserMessage: 'new',
        maxHistoryMessages: 15,
        historyDropCount: 8,
        conversationSummary: 'They discussed deployment.',
      });

      const summaryBlock = messages.find((m) =>
        getTextContent(m.content).includes('Conversation summary of')
      );
      expect(summaryBlock?.content).toContain('Conversation summary of 8 earlier messages');
      expect(summaryBlock?.content).toContain('They discussed deployment.');
    });
  });

  it('maps rows with toolCallId to tool-role messages when paired with an assistant tool_calls row', () => {
    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history: [
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'tc_1', name: 'search', arguments: { q: 'x' } }],
        },
        { role: 'tool', content: '{"ok":true}', toolCallId: 'tc_1' },
      ],
      newUserMessage: 'next',
    });

    // Index 0 is the system prompt; the assistant tool_calls row keeps
    // its tool_calls block; the tool row follows.
    expect(messages[1]).toEqual({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'tc_1', name: 'search', arguments: { q: 'x' } }],
    });
    expect(messages[2]).toEqual({
      role: 'tool',
      content: '{"ok":true}',
      toolCallId: 'tc_1',
    });
  });

  it('drops a leading orphaned tool row whose assistant tool_calls are missing', () => {
    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history: [{ role: 'tool', content: '{"ok":true}', toolCallId: 'tc_orphan' }],
      newUserMessage: 'next',
    });

    // The orphaned tool row gets silently stripped — sending it would
    // trigger OpenAI's "messages with role 'tool' must be a response
    // to a preceeding message with 'tool_calls'" 400. No summary
    // marker: the user does not need to know we hid bad state.
    expect(messages.find((m) => m.role === 'tool')).toBeUndefined();
  });

  it('drops a mid-history orphaned tool row (no preceding assistant tool_calls)', () => {
    // Regression for the historic pre-fix bug: assistant turns that
    // emitted only tool_calls (empty text) were never persisted, but
    // their tool result rows were. The forward pass must drop those
    // mid-history orphans the same way it drops leading orphans —
    // otherwise OpenAI rejects the conversation rebuild.
    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history: [
        { role: 'user', content: 'first turn' },
        // No assistant tool_calls row here — the historic bug stripped it.
        { role: 'tool', content: '{"ok":true}', toolCallId: 'tc_orphan' },
        { role: 'user', content: 'second turn' },
      ],
      newUserMessage: 'third turn',
    });

    expect(messages.find((m) => m.role === 'tool')).toBeUndefined();
    // The user turns survive.
    expect(messages.filter((m) => m.role === 'user').length).toBeGreaterThanOrEqual(3);
  });

  it('strips assistant tool_calls whose response messages are missing from history', () => {
    // Per-turn cap aborts can leave an assistant tool_calls row in the
    // DB with no corresponding tool response rows. The builder must
    // strip those orphaned tool_calls so the LLM request stays valid.
    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history: [
        {
          role: 'assistant',
          content: 'partial answer',
          toolCalls: [{ id: 'tc_unresponded', name: 'search', arguments: {} }],
        },
      ],
      newUserMessage: 'next',
    });

    const assistant = messages.find((m) => m.role === 'assistant');
    expect(assistant).toEqual({ role: 'assistant', content: 'partial answer' });
  });

  it('drops a tool-call-only assistant row entirely when its responses are missing', () => {
    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history: [
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'tc_unresponded', name: 'search', arguments: {} }],
        },
      ],
      newUserMessage: 'next',
    });

    expect(messages.find((m) => m.role === 'assistant')).toBeUndefined();
  });

  // ── conversationSummary integration ──────────────────────────────────────

  it('uses conversation summary instead of marker when history exceeds cap', () => {
    const history = Array.from({ length: MAX_HISTORY_MESSAGES + 3 }, (_, i) => ({
      role: 'user',
      content: `msg ${i}`,
    }));

    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history,
      newUserMessage: 'new',
      conversationSummary: 'User asked about deployment; assistant explained Docker.',
    });

    const summaryMsg = messages.find((m) =>
      getTextContent(m.content).includes('Conversation summary')
    );
    expect(summaryMsg).toMatchObject({ role: 'system' });
    expect(summaryMsg?.content).toContain('3 earlier messages');
    expect(summaryMsg?.content).toContain('User asked about deployment');

    // Old marker should NOT appear
    expect(
      messages.find((m) => getTextContent(m.content).includes('older messages omitted'))
    ).toBeUndefined();
  });

  it('renders a conversationSummary the caller passes even when no loaded row is dropped', () => {
    // The handler reads history from the summary's pin onward, so the summary
    // describes rows older than every loaded one (#655). Whether one applies is
    // the caller's call; leaving it out is how a stored summary is ignored.
    const history = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ];

    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history,
      newUserMessage: 'new',
      conversationSummary: 'Some summary of older rows.',
    });

    const block = messages.find((m) => getTextContent(m.content).includes('Conversation summary'));
    expect(getTextContent(block!.content)).toContain('[Conversation summary of earlier messages]');
    expect(getTextContent(block!.content)).toContain('Some summary of older rows.');
    expect(messages.filter((m) => getTextContent(m.content).includes('omitted'))).toHaveLength(0);
  });

  it('announces omittedBeforeHistory as omitted, with or without a summary', () => {
    const history = [{ role: 'user', content: 'hi' }];

    const bare = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history,
      newUserMessage: 'new',
      omittedBeforeHistory: 7,
    });
    expect(
      bare.some((m) => getTextContent(m.content).includes('up to 7 earlier messages omitted'))
    ).toBe(true);

    const withSummary = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history,
      newUserMessage: 'new',
      conversationSummary: 'older stuff',
      omittedBeforeHistory: 7,
    });
    expect(
      withSummary.some((m) =>
        getTextContent(m.content).includes('up to 7 earlier messages omitted')
      )
    ).toBe(true);
    expect(withSummary.some((m) => getTextContent(m.content).includes('older stuff'))).toBe(true);
  });

  it('falls back to old marker when history exceeds cap but no summary provided', () => {
    const history = Array.from({ length: MAX_HISTORY_MESSAGES + 2 }, (_, i) => ({
      role: 'user',
      content: `msg ${i}`,
    }));

    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history,
      newUserMessage: 'new',
    });

    const marker = messages.find((m) =>
      getTextContent(m.content).includes('older messages omitted')
    );
    expect(marker).toBeDefined();
    expect(marker?.content).toContain('2 older messages omitted');
  });

  it('coerces unknown roles to user and warns', () => {
    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history: [{ role: 'moderator', content: 'weird row' }],
      newUserMessage: 'next',
    });

    expect(messages[1]).toEqual({ role: 'user', content: 'weird row' });
    expect(loggerWarn).toHaveBeenCalledWith(
      'buildMessages: unknown role, coercing to user',
      expect.objectContaining({ role: 'moderator' })
    );
  });

  // ── userMemories injection ────────────────────────────────────────────────

  it('injects user memories after the context block: a heading, then one system message each (t-1018)', () => {
    const messages = buildMessages({
      systemInstructions: 'System.',
      contextBlock: '=== LOCKED CONTEXT ===\nfoo\n=== END LOCKED CONTEXT ===',
      history: [],
      newUserMessage: 'Hi',
      userMemories: [
        { key: 'language', value: 'TypeScript' },
        { key: 'topic', value: 'agents' },
      ],
    });

    // Expected order: system instructions → context block → memories → user
    expect(messages[0].role).toBe('system'); // instructions
    expect(messages[1].role).toBe('system'); // context block
    expect(messages[1].content).toContain('LOCKED CONTEXT');

    // One message per memory, so a refusal can say which held details.
    expect(messages.slice(2, 5)).toEqual([
      {
        role: 'system',
        content:
          '[User memories]\nThe following are things you have previously remembered about this user:',
      },
      { role: 'system', content: '- language: TypeScript' },
      { role: 'system', content: '- topic: agents' },
    ]);

    expect(messages[5]).toEqual({ role: 'user', content: 'Hi' });
  });

  it('counts the memories in the breakdown as the one block they read as joined (t-1018)', () => {
    const userMemories = [
      { key: 'language', value: 'TypeScript' },
      { key: 'topic', value: 'agents' },
    ];
    const { breakdown } = buildMessagesAndBreakdown({
      systemInstructions: 'sys',
      contextBlock: null,
      history: [],
      newUserMessage: 'hi',
      userMemories,
    });
    const block =
      '[User memories]\nThe following are things you have previously remembered about this user:\n- language: TypeScript\n- topic: agents';
    expect(breakdown.userMemories).toMatchObject({ content: block, chars: block.length, count: 2 });
  });

  it('formats each memory as a "- key: value" bullet', () => {
    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history: [],
      newUserMessage: 'go',
      userMemories: [
        { key: 'preferred_language', value: 'Python' },
        { key: 'project_name', value: 'sunrise' },
      ],
    });

    const texts = messages.map((m) => getTextContent(m.content));
    expect(texts).toContain('- preferred_language: Python');
    expect(texts).toContain('- project_name: sunrise');
  });

  it('does not inject a memory message when userMemories is undefined', () => {
    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history: [],
      newUserMessage: 'hi',
    });

    expect(
      messages.find((m) => getTextContent(m.content).includes('[User memories]'))
    ).toBeUndefined();
    // Only system instructions + user message
    expect(messages).toHaveLength(2);
  });

  it('does not inject a memory message when userMemories is an empty array', () => {
    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history: [],
      newUserMessage: 'hi',
      userMemories: [],
    });

    expect(
      messages.find((m) => getTextContent(m.content).includes('[User memories]'))
    ).toBeUndefined();
    expect(messages).toHaveLength(2);
  });

  // ── brandVoiceInstructions injection ─────────────────────────────────────

  it('appends brand voice instructions to system prompt', () => {
    const messages = buildMessages({
      systemInstructions: 'You are a helpful agent.',
      contextBlock: null,
      history: [],
      newUserMessage: 'Hi',
      brandVoiceInstructions: 'Always respond in a friendly, casual tone. Use simple language.',
    });

    expect(messages[0].role).toBe('system');
    expect(messages[0].content).toContain('You are a helpful agent.');
    expect(messages[0].content).toContain('[Brand Voice]');
    expect(messages[0].content).toContain('Always respond in a friendly, casual tone.');
  });

  it('does not add brand voice section when null', () => {
    const messages = buildMessages({
      systemInstructions: 'You are a helpful agent.',
      contextBlock: null,
      history: [],
      newUserMessage: 'Hi',
      brandVoiceInstructions: null,
    });

    expect(messages[0].content).toBe('[Instructions]\nYou are a helpful agent.');
    expect(messages[0].content).not.toContain('[Brand Voice]');
  });

  it('does not add brand voice section when omitted', () => {
    const messages = buildMessages({
      systemInstructions: 'System.',
      contextBlock: null,
      history: [],
      newUserMessage: 'Hi',
    });

    expect(messages[0].content).toBe('[Instructions]\nSystem.');
    expect(messages[0].content).not.toContain('[Brand Voice]');
  });

  // ── persona + guardrails injection (profile inheritance surface) ────────

  it('prepends persona under a [Persona] header when set', () => {
    const messages = buildMessages({
      systemInstructions: 'Help with billing.',
      contextBlock: null,
      history: [],
      newUserMessage: 'Hi',
      persona: 'You are Sky, a calm senior support specialist.',
    });

    const content = messages[0].content as string;
    expect(content).toContain('[Persona]\nYou are Sky');
    expect(content.indexOf('[Persona]')).toBeLessThan(content.indexOf('Help with billing.'));
  });

  it('appends guardrails under a [Guardrails] header after instructions', () => {
    const messages = buildMessages({
      systemInstructions: 'Help with billing.',
      contextBlock: null,
      history: [],
      newUserMessage: 'Hi',
      guardrails: 'Never quote unreleased pricing.',
    });

    const content = messages[0].content as string;
    expect(content).toContain('[Guardrails]\nNever quote unreleased pricing.');
    expect(content.indexOf('Help with billing.')).toBeLessThan(content.indexOf('[Guardrails]'));
  });

  it('composes all four sections in canonical order: persona, instructions, guardrails, voice', () => {
    const messages = buildMessages({
      systemInstructions: 'Help with billing.',
      contextBlock: null,
      history: [],
      newUserMessage: 'Hi',
      persona: 'You are Sky.',
      guardrails: 'Never quote unreleased pricing.',
      brandVoiceInstructions: 'Friendly and concise.',
    });

    const content = messages[0].content as string;
    expect(content).toBe(
      '[Persona]\nYou are Sky.\n\n' +
        '[Instructions]\nHelp with billing.\n\n' +
        '[Guardrails]\nNever quote unreleased pricing.\n\n' +
        '[Brand Voice]\nFriendly and concise.'
    );
  });

  it('omits absent sections cleanly when only some are provided', () => {
    const messages = buildMessages({
      systemInstructions: 'Just do the task.',
      contextBlock: null,
      history: [],
      newUserMessage: 'Hi',
      persona: null,
      guardrails: undefined,
      brandVoiceInstructions: null,
    });

    expect(messages[0].content).toBe('[Instructions]\nJust do the task.');
    expect(messages[0].content).not.toContain('[Persona]');
    expect(messages[0].content).not.toContain('[Guardrails]');
    expect(messages[0].content).not.toContain('[Brand Voice]');
  });

  it('honours pre-resolved append text (joined `${profile}\\n\\n${agent}`) verbatim', () => {
    // Caller is expected to pre-resolve via resolveEffectivePrompt — the
    // message builder simply embeds whatever string is passed under the
    // section header. This guards against accidental re-composition.
    const joinedGuardrails = 'Never give medical advice.\n\nAlso never quote internal pricing.';
    const messages = buildMessages({
      systemInstructions: 'Help with billing.',
      contextBlock: null,
      history: [],
      newUserMessage: 'Hi',
      guardrails: joinedGuardrails,
    });

    expect(messages[0].content).toContain(`[Guardrails]\n${joinedGuardrails}`);
  });

  // ── token-aware truncation ─────────────────────────────────────────────────

  it('applies token-aware truncation when contextWindowTokens is set', () => {
    // Arrange: build 6 history messages, each roughly 10 tokens
    const history = Array.from({ length: 6 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: 'short msg', // ~7 tokens
    }));

    // Use a tight context window that only fits ~2 history messages
    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history,
      newUserMessage: 'new',
      contextWindowTokens: 50, // very tight
      reserveTokens: 10,
    });

    // With a tight window, some history must be dropped
    // Total messages = system (1) + some history + user (1)
    // We only care that the last user message is present and order is correct
    const lastMsg = messages[messages.length - 1];
    expect(lastMsg).toEqual({ role: 'user', content: 'new' });
    expect(messages[0].role).toBe('system');
  });

  it('drops all history when contextWindowTokens budget is zero or negative after overhead', () => {
    // Arrange: very tight context window that can't fit any history
    const history = [
      { role: 'user', content: 'message one' },
      { role: 'assistant', content: 'message two' },
    ];

    const messages = buildMessages({
      systemInstructions: 'A very long system instruction that takes up many tokens.',
      contextBlock: 'A very long context block that takes up many more tokens.',
      history,
      newUserMessage: 'hi',
      contextWindowTokens: 10, // tiny — no room for history
      reserveTokens: 9,
    });

    // No history should remain (all dropped), but an omission marker appears
    // or just the system + user messages
    const lastMsg = messages[messages.length - 1];
    expect(lastMsg).toEqual({ role: 'user', content: 'hi' });
    // No history messages in the output (they were all dropped)
    const historyMsgs = messages.filter(
      (m) => m.content === 'message one' || m.content === 'message two'
    );
    expect(historyMsgs).toHaveLength(0);
  });

  it('accounts for attachment token overhead in history budget', () => {
    // Arrange: a budget that can fit history without attachments but not with
    const history = [
      { role: 'user', content: 'old message' },
      { role: 'assistant', content: 'old reply' },
    ];

    // Without attachments — history fits
    const withoutAttachments = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history,
      newUserMessage: 'hi',
      contextWindowTokens: 200,
      reserveTokens: 50,
    });
    const historyWithout = withoutAttachments.filter(
      (m) => m.content === 'old message' || m.content === 'old reply'
    );
    expect(historyWithout.length).toBeGreaterThan(0);

    // With 50 attachments — 50 × 1600 = 80 000 tokens of overhead blows the budget
    const withAttachments = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history,
      newUserMessage: 'hi',
      attachments: Array.from({ length: 50 }, (_, i) => ({
        name: `img-${i}.png`,
        mediaType: 'image/png' as const,
        data: 'base64data',
      })),
      contextWindowTokens: 200,
      reserveTokens: 50,
    });
    const historyWith = withAttachments.filter(
      (m) =>
        (typeof m.content === 'string' && m.content === 'old message') ||
        (typeof m.content === 'string' && m.content === 'old reply')
    );
    expect(historyWith).toHaveLength(0);
  });

  // ── attachment handling ────────────────────────────────────────────────────

  it('builds a multimodal user message with an image attachment', () => {
    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history: [],
      newUserMessage: 'Describe this image',
      attachments: [{ name: 'photo.png', mediaType: 'image/png', data: 'base64data' }],
    });

    // Last message should be multimodal (ContentPart[])
    const userMsg = messages[messages.length - 1];
    expect(userMsg.role).toBe('user');
    expect(Array.isArray(userMsg.content)).toBe(true);
    const parts = userMsg.content as Array<{ type: string }>;
    expect(parts[0]).toEqual({ type: 'text', text: 'Describe this image' });
    expect(parts[1]).toMatchObject({ type: 'image' });
  });

  it('builds a multimodal user message with a document attachment', () => {
    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history: [],
      newUserMessage: 'Summarize this PDF',
      attachments: [{ name: 'report.pdf', mediaType: 'application/pdf', data: 'pdfdata' }],
    });

    const userMsg = messages[messages.length - 1];
    expect(Array.isArray(userMsg.content)).toBe(true);
    const parts = userMsg.content as Array<{ type: string; name?: string }>;
    expect(parts[0]).toEqual({ type: 'text', text: 'Summarize this PDF' });
    expect(parts[1]).toMatchObject({ type: 'document', name: 'report.pdf' });
  });

  it('builds a multimodal user message with mixed image and document attachments', () => {
    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history: [],
      newUserMessage: 'Analyze both',
      attachments: [
        { name: 'photo.jpg', mediaType: 'image/jpeg', data: 'imgdata' },
        { name: 'doc.pdf', mediaType: 'application/pdf', data: 'pdfdata' },
      ],
    });

    const userMsg = messages[messages.length - 1];
    const parts = userMsg.content as Array<{ type: string }>;
    expect(parts).toHaveLength(3); // text + image + document
    expect(parts[0].type).toBe('text');
    expect(parts[1].type).toBe('image');
    expect(parts[2].type).toBe('document');
  });

  it('uses plain string content when attachments array is empty', () => {
    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history: [],
      newUserMessage: 'Just text',
      attachments: [],
    });

    const userMsg = messages[messages.length - 1];
    expect(typeof userMsg.content).toBe('string');
    expect(userMsg.content).toBe('Just text');
  });

  // ── per-provider tokeniser integration (item #9) ───────────────────────────

  it('honours modelId in token-aware truncation — Anthropic drops at least as many as OpenAI', () => {
    // The chat handler resolves the agent's model and threads it into
    // buildMessages so that pre-call truncation runs through the right
    // provider tokeniser. We stage a history with non-English content
    // (the headline divergence case for the heuristic) and a budget
    // tight enough to force truncation, then prove that the same
    // input produces equal-or-greater drops under Anthropic's
    // calibrated approximator than under OpenAI's exact tokeniser.
    const history = Array.from({ length: 8 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Turn ${i}: ${'pad '.repeat(15)}¿Cómo estás? Estoy bien, gracias por preguntar.`,
    }));

    const baseArgs = {
      systemInstructions: 'sys',
      contextBlock: null,
      history,
      newUserMessage: 'next turn',
      contextWindowTokens: 250,
      reserveTokens: 50,
    } as const;

    const openai = buildMessages({ ...baseArgs, modelId: 'gpt-4o-mini' });
    const anthropic = buildMessages({ ...baseArgs, modelId: 'claude-haiku-4-5' });

    // Count how many of the original history rows survived in each.
    const surviving = (built: ReturnType<typeof buildMessages>) =>
      built.filter((m) => typeof m.content === 'string' && m.content.startsWith('Turn ')).length;

    const openaiSurvived = surviving(openai);
    const anthropicSurvived = surviving(anthropic);

    // Anthropic's higher per-token estimate => fewer messages fit.
    expect(anthropicSurvived).toBeLessThanOrEqual(openaiSurvived);
    // Sanity: at least one was truncated under each provider.
    expect(openaiSurvived).toBeLessThan(history.length);
  });

  it('omits modelId without crashing — falls back to the heuristic path', () => {
    // Back-compat: a caller (or an old test, or a workflow tool path)
    // that doesn't pass modelId still gets a working buildMessages
    // call routing through the chars/3.5 heuristic.
    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history: [{ role: 'user', content: 'old' }],
      newUserMessage: 'new',
      contextWindowTokens: 200,
      reserveTokens: 50,
    });
    expect(messages[messages.length - 1]).toEqual({ role: 'user', content: 'new' });
  });

  it('injects memories before history messages', () => {
    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history: [
        { role: 'user', content: 'earlier message' },
        { role: 'assistant', content: 'earlier reply' },
      ],
      newUserMessage: 'new',
      userMemories: [{ key: 'lang', value: 'Go' }],
    });

    const memIdx = messages.findIndex((m) => getTextContent(m.content).includes('[User memories]'));
    const histIdx = messages.findIndex((m) => m.content === 'earlier message');

    expect(memIdx).toBeGreaterThan(-1);
    expect(histIdx).toBeGreaterThan(memIdx);
  });

  it('skips empty-content assistant messages from history (synthetic approval markers)', () => {
    // The chat handler persists an empty-content assistant message
    // with `metadata.pendingApproval` set when a workflow paused for
    // approval. Anthropic's Messages API rejects empty content blocks,
    // so the next chat turn (after the user's follow-up) must NOT
    // forward those rows to the LLM.
    const messages = buildMessages({
      systemInstructions: 'sys',
      contextBlock: null,
      history: [
        { role: 'user', content: 'Refund order #1234' },
        { role: 'assistant', content: 'Kicking off refund.' },
        { role: 'tool', content: '{"ok":true}', toolCallId: 'tc-1' },
        { role: 'assistant', content: '' }, // synthetic approval marker
      ],
      newUserMessage: 'Workflow approved. Result: { ... }',
    });

    // No empty-content messages in the output
    for (const m of messages) {
      if (m.role === 'assistant' && typeof m.content === 'string') {
        expect(m.content.length).toBeGreaterThan(0);
      }
    }
    // Non-empty assistant text from history is still present
    const assistantTextRow = messages.find(
      (m) => m.role === 'assistant' && m.content === 'Kicking off refund.'
    );
    expect(assistantTextRow).toBeDefined();
  });
});

describe('attachmentParts (§129)', () => {
  const base = {
    systemInstructions: 'sys',
    contextBlock: null,
    history: [] as never[],
  };

  const docText = {
    type: 'text' as const,
    text: '[Document: notes.txt]\nPlain notes about the order.',
  };
  const pdf = {
    type: 'document' as const,
    name: 'a.pdf',
    source: { type: 'base64' as const, mediaType: 'application/pdf', data: 'pdfdata' },
  };
  const img = {
    type: 'image' as const,
    source: { type: 'base64' as const, mediaType: 'image/png', data: 'imgdata' },
  };

  it('puts the parts after the user text in one user message, in the order given', () => {
    const { messages, sources } = buildMessagesAndBreakdown({
      ...base,
      newUserMessage: 'Please read these',
      attachmentParts: [img, docText, pdf],
    });

    const userMessages = messages.filter((m) => m.role === 'user');
    expect(userMessages).toHaveLength(1);
    expect(messages[messages.length - 1]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'Please read these' }, img, docText, pdf],
    });
    expect(sources[sources.length - 1]).toEqual({ kind: 'user_message' });
  });

  it('ignores `attachments` when `attachmentParts` is given', () => {
    const { messages, breakdown } = buildMessagesAndBreakdown({
      ...base,
      newUserMessage: 'hello',
      attachments: [
        { name: 'ignored.png', mediaType: 'image/png', data: 'RAW-UPLOAD' },
        { name: 'ignored.pdf', mediaType: 'application/pdf', data: 'RAW-UPLOAD' },
      ],
      attachmentParts: [docText],
    });

    const content = messages[messages.length - 1].content;
    expect(content).toEqual([{ type: 'text', text: 'hello' }, docText]);
    expect(JSON.stringify(messages)).not.toContain('RAW-UPLOAD');
    // Counted from the parts, not from the two uploads.
    expect(breakdown.attachments?.count).toBe(1);
  });

  it("counts the parts, not the uploads, in the breakdown's attachment count", () => {
    const { breakdown } = buildMessagesAndBreakdown({
      ...base,
      newUserMessage: 'x',
      attachments: [{ name: 'a.png', mediaType: 'image/png', data: 'd' }],
      attachmentParts: [docText, img, pdf],
    });
    expect(breakdown.attachments?.count).toBe(3);
  });

  it('estimates a text part from its length and each file part at 1600 tokens', () => {
    const { breakdown } = buildMessagesAndBreakdown({
      ...base,
      newUserMessage: 'x',
      attachmentParts: [docText, img, pdf],
    });

    expect(breakdown.attachments?.tokens).toBe(estimateTokens(docText.text) + 2 * 1600);
  });

  it('charges nothing flat for a turn whose only parts are text', () => {
    const { breakdown } = buildMessagesAndBreakdown({
      ...base,
      newUserMessage: 'x',
      attachmentParts: [docText],
    });
    expect(breakdown.attachments?.tokens).toBe(estimateTokens(docText.text));
    expect(breakdown.attachments?.tokens).toBeLessThan(1600);
  });

  it('charges a longer text part more than a shorter one', () => {
    const long = { type: 'text' as const, text: 'word '.repeat(2000) };
    const short = buildMessagesAndBreakdown({
      ...base,
      newUserMessage: 'x',
      attachmentParts: [docText],
    });
    const longer = buildMessagesAndBreakdown({
      ...base,
      newUserMessage: 'x',
      attachmentParts: [long],
    });
    expect(longer.breakdown.attachments!.tokens).toBeGreaterThan(
      short.breakdown.attachments!.tokens * 10
    );
  });

  it('adds the attachment tokens into the breakdown total', () => {
    const without = buildMessagesAndBreakdown({ ...base, newUserMessage: 'x' });
    const withParts = buildMessagesAndBreakdown({
      ...base,
      newUserMessage: 'x',
      attachmentParts: [img],
    });
    expect(withParts.breakdown.totalEstimated - without.breakdown.totalEstimated).toBe(1600);
  });

  it('sends a plain string user message for an empty attachmentParts array', () => {
    const { messages, breakdown, sources } = buildMessagesAndBreakdown({
      ...base,
      newUserMessage: 'Just text',
      attachmentParts: [],
    });

    expect(messages[messages.length - 1]).toEqual({ role: 'user', content: 'Just text' });
    expect(breakdown.attachments).toBeUndefined();
    expect(sources[sources.length - 1]).toEqual({ kind: 'user_message' });
  });

  it('sends a plain string for an empty attachmentParts array even when `attachments` is given', () => {
    // The turn's files were all dealt with by preparation: the raw uploads
    // must not come back through the old path.
    const { messages } = buildMessagesAndBreakdown({
      ...base,
      newUserMessage: 'Just text',
      attachments: [{ name: 'a.png', mediaType: 'image/png', data: 'RAW-UPLOAD' }],
      attachmentParts: [],
    });
    expect(messages[messages.length - 1]).toEqual({ role: 'user', content: 'Just text' });
  });
});
