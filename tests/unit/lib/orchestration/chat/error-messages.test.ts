import { describe, it, expect } from 'vitest';

import { getUserFacingError, keepsTypedMessage } from '@/lib/orchestration/chat/error-messages';

describe('getUserFacingError', () => {
  const KNOWN_CODES = [
    'budget_exceeded',
    'budget_exceeded_per_turn',
    'all_providers_exhausted',
    'agent_not_found',
    'conversation_not_found',
    'tool_loop_cap',
    'internal_error',
    'stream_error',
    'rate_limited',
    'input_blocked',
    'output_blocked',
    'truncated_no_output',
    'conversation_length_cap_reached',
    'conversation_cap_reached',
    'provider_not_found',
    'provider_disabled',
    'missing_api_key',
    'missing_base_url',
    'unknown_provider_type',
    'http_400',
    'http_401',
    'http_403',
    'http_404',
    'http_429',
    'http_500',
    'http_502',
    'http_503',
    'http_504',
    'provider_error',
    'timeout',
  ];

  it.each(KNOWN_CODES)('returns structured error for "%s"', (code) => {
    const result = getUserFacingError(code);
    expect(result.title).toBeTruthy();
    expect(result.message).toBeTruthy();
    expect(typeof result.title).toBe('string');
    expect(typeof result.message).toBe('string');
  });

  it('returns action string for budget_exceeded', () => {
    const result = getUserFacingError('budget_exceeded');
    expect(result.action).toBeTruthy();
    expect(result.action).toContain('admin');
  });

  it('returns action string for all_providers_exhausted', () => {
    const result = getUserFacingError('all_providers_exhausted');
    expect(result.action).toBeTruthy();
  });

  it('falls back to internal_error for unknown codes', () => {
    const result = getUserFacingError('some_weird_code');
    const internal = getUserFacingError('internal_error');
    expect(result).toEqual(internal);
  });

  it('falls back to internal_error for empty string', () => {
    const result = getUserFacingError('');
    const internal = getUserFacingError('internal_error');
    expect(result).toEqual(internal);
  });

  it('falls back to provider_error for unmapped http_* codes', () => {
    // Provider errors should never collapse to the scary
    // "Something Went Wrong" default — bucket them under provider_error
    // so the user knows the issue sits upstream.
    const result = getUserFacingError('http_418');
    const providerError = getUserFacingError('provider_error');
    expect(result).toEqual(providerError);
  });

  it('returns a specific cap message for budget_exceeded_per_turn', () => {
    const result = getUserFacingError('budget_exceeded_per_turn');
    expect(result.title).toContain('Cost Limit');
    expect(result.message).toMatch(/per-turn|stopped early/i);
    expect(result.action).toBeTruthy();
  });

  it('distinguishes monthly budget vs per-turn cap copy', () => {
    const monthly = getUserFacingError('budget_exceeded');
    const perTurn = getUserFacingError('budget_exceeded_per_turn');
    expect(monthly.title).not.toBe(perTurn.title);
  });

  it('http_400 surfaces a "start a new conversation" hint', () => {
    // The most common cause of an in-the-wild 400 from OpenAI is a
    // malformed conversation history (orphaned tool messages, etc.) —
    // start-a-new-conversation is the actionable first step.
    const result = getUserFacingError('http_400');
    expect(result.action?.toLowerCase()).toContain('new conversation');
  });

  it('tells the reader a privacy_blocked turn can be asked again in the same conversation (§127 t-1014)', () => {
    // The refused turn is left out of later history, so a new conversation is
    // no longer the remedy.
    const blocked = getUserFacingError('privacy_blocked');
    expect(blocked.action).toContain('this conversation');
    expect(blocked.action).not.toMatch(/new conversation/i);
    expect(blocked.message).not.toMatch(/conversation contains/i);
  });

  it('tells the reader an earlier part of the conversation was left out, and that asking again works (t-1017)', () => {
    const earlier = getUserFacingError('privacy_blocked_earlier');
    expect(earlier.message).toMatch(/earlier messages in this conversation/i);
    expect(earlier.action).toMatch(/^Ask again/);
    // The assistant has forgotten that part (owner ruling 2026-11-12), and says so.
    expect(earlier.action).toMatch(/may not remember/);
    expect(earlier.action).not.toMatch(/administrator|new conversation/i);
  });

  it('sends the reader to an administrator when the details are in the setup (t-1017)', () => {
    const setup = getUserFacingError('privacy_blocked_setup');
    expect(setup.message).toMatch(/assistant's setup/);
    expect(setup.action).toMatch(/administrator/);
    expect(setup.action).toMatch(/Rephrasing won't help/);
    // A memory is its own case now (t-1018), with a remedy the reader has.
    expect(setup.message).not.toMatch(/remembers/i);
  });

  it('tells the reader a memory holding details was forgotten, and that asking again works (t-1018)', () => {
    const memory = getUserFacingError('privacy_blocked_memory');
    expect(memory.message).toMatch(/remembered about you/);
    expect(memory.message).toMatch(/has now forgotten it/);
    expect(memory.action).toMatch(/^Ask again/);
    // Nobody can delete a memory by hand, so an administrator is no remedy.
    expect(memory.action).not.toMatch(/administrator|new conversation/i);
  });

  it('tells the reader a file could not be checked and the message was not sent (§129)', () => {
    const result = getUserFacingError('ATTACHMENT_UNREADABLE');
    expect(result.message).toBe(
      'An attached file could not be checked for personal details, so your message was not sent.'
    );
    expect(result).not.toEqual(getUserFacingError('internal_error'));
  });

  it("shows the stream's own sentence naming the file for ATTACHMENT_UNREADABLE when given (t-1259)", () => {
    const sentence =
      '"scan.pdf" could not be checked for personal details, so your message was not sent.';
    const result = getUserFacingError('ATTACHMENT_UNREADABLE', undefined, sentence);
    expect(result.message).toBe(sentence);
    expect(result.title).toBe('File Not Sent');
  });

  it.each([undefined, '', '   ', 42])(
    'keeps the generic ATTACHMENT_UNREADABLE sentence for a stream message of %j',
    (streamMessage) => {
      expect(getUserFacingError('ATTACHMENT_UNREADABLE', undefined, streamMessage).message).toBe(
        'An attached file could not be checked for personal details, so your message was not sent.'
      );
    }
  );

  it("never shows another code's stream message, which is for operators", () => {
    expect(
      getUserFacingError('internal_error', undefined, 'stack trace at db.ts:12').message
    ).not.toContain('db.ts');
    expect(
      getUserFacingError('IMAGE_NOT_SUPPORTED', undefined, 'secret detail').message
    ).not.toContain('secret');
  });

  it('keeps the typed message only for a refusal that sent and saved nothing', () => {
    expect(keepsTypedMessage('ATTACHMENT_UNREADABLE')).toBe(true);
    expect(keepsTypedMessage('internal_error')).toBe(false);
    expect(keepsTypedMessage('privacy_blocked')).toBe(false);
  });

  it('returns distinct messages for input_blocked vs output_blocked', () => {
    const input = getUserFacingError('input_blocked');
    const output = getUserFacingError('output_blocked');
    expect(input.title).not.toBe(output.title);
  });

  it('returns actionable provider setup messages', () => {
    const notFound = getUserFacingError('provider_not_found');
    expect(notFound.title).toContain('No Provider');
    expect(notFound.action).toContain('Providers');

    const disabled = getUserFacingError('provider_disabled');
    expect(disabled.title).toContain('Disabled');

    const missingKey = getUserFacingError('missing_api_key');
    expect(missingKey.title).toContain('API Key');
    expect(missingKey.action).toContain('API key');
  });

  it('returns conversation-specific messages for cap errors', () => {
    const lengthCap = getUserFacingError('conversation_length_cap_reached');
    const convCap = getUserFacingError('conversation_cap_reached');
    expect(lengthCap.message).toContain('maximum number of messages');
    expect(convCap.message).toContain('maximum number of conversations');
  });

  it('gives truncated_no_output its own copy without disclosing the cap', () => {
    // The underlying ProviderError names the model and the exact token cap;
    // that goes to the server log and the trace. This registry is rendered by
    // whatever client is attached — including a fork's end-user surface — so
    // the copy must stay actionable without assuming an admin audience.
    const truncated = getUserFacingError('truncated_no_output');
    const generic = getUserFacingError('internal_error');

    expect(truncated.title).not.toBe(generic.title);
    expect(truncated.action).toMatch(/max tokens/i);
    // No model id, no numeric cap.
    const all = `${truncated.title} ${truncated.message} ${truncated.action ?? ''}`;
    expect(all).not.toMatch(/\d/);
    expect(all).not.toMatch(/gpt|claude|max_completion_tokens/i);
  });

  it('never returns empty title or message', () => {
    for (const code of KNOWN_CODES) {
      const result = getUserFacingError(code);
      expect(result.title.length).toBeGreaterThan(0);
      expect(result.message.length).toBeGreaterThan(0);
    }
  });
});
