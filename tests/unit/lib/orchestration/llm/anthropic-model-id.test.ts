/**
 * Unit Test: toAnthropicApiModelId (#1116)
 *
 * @see lib/orchestration/llm/anthropic-model-id.ts
 */

import { describe, it, expect } from 'vitest';

import { toAnthropicApiModelId } from '@/lib/orchestration/llm/anthropic-model-id';

describe('toAnthropicApiModelId', () => {
  it('turns a dotted version into the dashed one', () => {
    expect(toAnthropicApiModelId('claude-haiku-5.5')).toBe('claude-haiku-5-5');
    expect(toAnthropicApiModelId('claude-3.5-sonnet')).toBe('claude-3-5-sonnet');
  });

  it('returns an id the API already accepts unchanged', () => {
    expect(toAnthropicApiModelId('claude-haiku-5-5')).toBe('claude-haiku-5-5');
    expect(toAnthropicApiModelId('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5-20251001');
  });

  it('leaves an OpenRouter variant alone, since the API has no id for it', () => {
    expect(toAnthropicApiModelId('claude-3.7-sonnet:thinking')).toBe('claude-3.7-sonnet:thinking');
  });

  it('only rewrites a dot between two digits', () => {
    expect(toAnthropicApiModelId('claude.haiku-5')).toBe('claude.haiku-5');
  });
});
