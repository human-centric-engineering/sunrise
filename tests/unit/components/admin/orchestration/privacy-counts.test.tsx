// @vitest-environment happy-dom

/**
 * Tests: the privacy counts line on the conversation and execution traces
 * (§127), and the confidential content it shows (§130).
 */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';

import { PrivacyCounts } from '@/components/admin/orchestration/privacy-counts';
import { ConversationTraceViewer } from '@/components/admin/orchestration/conversation-trace-viewer';
import type { PrivacySummary } from '@/types/orchestration';

const SUMMARY: PrivacySummary = {
  mode: 'detect',
  calls: 2,
  counts: { PERSON: 3, EMAIL: 1 },
  embeddingCalls: 1,
  embeddingCounts: { PERSON: 1 },
};

describe('PrivacyCounts', () => {
  it('shows the mode, the counts by type and the calls, chat and embeddings apart', () => {
    render(<PrivacyCounts summary={SUMMARY} />);
    const line = screen.getByTestId('privacy-counts');
    expect(line).toHaveTextContent('Privacy (detect): 1 EMAIL · 3 PERSON found across 2 calls');
    expect(line).toHaveTextContent('embeddings: 1 PERSON found across 1 call');
    expect(line).not.toHaveTextContent('degraded');
  });

  it('says when nothing was found, and when a call went ahead degraded', () => {
    render(
      <PrivacyCounts
        summary={{
          ...SUMMARY,
          calls: 1,
          counts: {},
          embeddingCalls: 0,
          embeddingCounts: {},
          degraded: true,
          failedAdapters: ['core.lists'],
        }}
      />
    );
    const line = screen.getByTestId('privacy-counts');
    expect(line).toHaveTextContent('nothing found across 1 call');
    expect(line).toHaveTextContent('degraded (core.lists)');
    expect(line).not.toHaveTextContent('embeddings');
  });
});

describe('PrivacyCounts with only embedding calls', () => {
  it('leaves out the chat clause rather than say nothing was sent', () => {
    render(
      <PrivacyCounts
        summary={{
          ...SUMMARY,
          calls: 0,
          counts: {},
          embeddingCalls: 1,
          embeddingCounts: { PERSON: 2 },
        }}
      />
    );
    const line = screen.getByTestId('privacy-counts');
    expect(line).toHaveTextContent('Privacy (detect): embeddings: 2 PERSON found across 1 call');
    expect(line).not.toHaveTextContent('0 calls');
  });
});

describe('PrivacyCounts refusals, unresolved placeholders and verbs', () => {
  const base: PrivacySummary = {
    mode: 'detect',
    calls: 1,
    counts: { PERSON: 1 },
    embeddingCalls: 0,
    embeddingCounts: {},
  };

  it('spells a known refusal reason out', () => {
    render(<PrivacyCounts summary={{ ...base, refused: ['content_blocked'] }} />);
    expect(screen.getByTestId('privacy-refused')).toHaveTextContent(
      'refused: personal data found (block mode)'
    );
  });

  it('shows an unknown reason as itself, and joins several', () => {
    render(
      <PrivacyCounts summary={{ ...base, refused: ['content_blocked', 'brand_new_reason'] }} />
    );
    expect(screen.getByTestId('privacy-refused')).toHaveTextContent(
      'personal data found (block mode); brand_new_reason'
    );
  });

  it('does not treat an inherited property name as a known reason', () => {
    render(<PrivacyCounts summary={{ ...base, refused: ['toString'] }} />);
    expect(screen.getByTestId('privacy-refused')).toHaveTextContent('refused: toString');
  });

  it('shows no refusal text when none were refused', () => {
    render(<PrivacyCounts summary={{ ...base, refused: [] }} />);
    expect(screen.queryByTestId('privacy-refused')).toBeNull();
  });

  it('pluralises unresolved placeholders, and omits the clause for zero or absent', () => {
    const { rerender } = render(<PrivacyCounts summary={{ ...base, unresolved: 2 }} />);
    expect(screen.getByTestId('privacy-counts')).toHaveTextContent(
      '2 placeholders left unrestored'
    );
    rerender(<PrivacyCounts summary={{ ...base, unresolved: 1 }} />);
    expect(screen.getByTestId('privacy-counts')).toHaveTextContent('1 placeholder left unrestored');
    expect(screen.getByTestId('privacy-counts')).not.toHaveTextContent('placeholders left');
    rerender(<PrivacyCounts summary={{ ...base, unresolved: 0 }} />);
    expect(screen.getByTestId('privacy-counts')).not.toHaveTextContent('unrestored');
    rerender(<PrivacyCounts summary={base} />);
    expect(screen.getByTestId('privacy-counts')).not.toHaveTextContent('unrestored');
  });

  // The mode is the strictest any call in the scope ran under, so a verb
  // read from it ("masked") would overclaim for a scope that mixed modes.
  it.each(['pseudonymise', 'redact', 'detect', 'block'] as const)(
    'mode %s says what was found, never claiming it was masked',
    (mode) => {
      render(<PrivacyCounts summary={{ ...base, mode }} />);
      const line = screen.getByTestId('privacy-counts');
      expect(line).toHaveTextContent('1 PERSON found across 1 call');
      expect(line).not.toHaveTextContent('masked');
    }
  );

  it('reads "no call sent" for a refusal with no calls scanned', () => {
    render(
      <PrivacyCounts
        summary={{ ...base, mode: 'block', calls: 0, counts: {}, refused: ['content_blocked'] }}
      />
    );
    expect(screen.getByTestId('privacy-counts')).toHaveTextContent('Privacy (block): no call sent');
  });
});

describe('PrivacyCounts confidential content', () => {
  const offOnly: PrivacySummary = {
    mode: 'off',
    calls: 0,
    counts: {},
    embeddingCalls: 0,
    embeddingCounts: {},
  };

  it('shows each group with its categories in words, beside the counts', () => {
    render(
      <PrivacyCounts
        summary={{
          ...SUMMARY,
          sensitivity: { personal: ['health', 'hr_matter'], commercial: ['not_public'] },
        }}
      />
    );
    expect(screen.getByTestId('privacy-counts')).toHaveTextContent('3 PERSON found across 2 calls');
    expect(screen.getByTestId('privacy-confidential')).toHaveTextContent(
      'confidential, personal: health, HR matter · commercial: not public'
    );
  });

  it('says nothing about calls in mode off, where the only finding is confidential content', () => {
    render(<PrivacyCounts summary={{ ...offOnly, sensitivity: { personal: ['health'] } }} />);
    const line = screen.getByTestId('privacy-counts');
    expect(line).toHaveTextContent('Privacy (off)');
    expect(line).not.toHaveTextContent('no call sent');
    expect(line).not.toHaveTextContent('found across');
    expect(screen.getByTestId('privacy-confidential')).toHaveTextContent(
      'confidential, personal: health'
    );
  });

  it("shows an app's own category as its name, spaced", () => {
    render(
      <PrivacyCounts summary={{ ...offOnly, sensitivity: { commercial: ['client_codename'] } }} />
    );
    expect(screen.getByTestId('privacy-confidential')).toHaveTextContent(
      'commercial: client codename'
    );
  });

  it("shows what each group's policy did beside it (§130 t-1037)", () => {
    render(
      <PrivacyCounts
        summary={{
          ...offOnly,
          refused: ['confidential_not_permitted'],
          sensitivity: { personal: ['health'], commercial: ['not_public'] },
          confidential: { personal: ['allowed', 'refused'], commercial: ['warned'] },
        }}
      />
    );
    expect(screen.getByTestId('privacy-confidential')).toHaveTextContent(
      'confidential, personal: health (allowed, refused) · commercial: not public (warned)'
    );
    expect(screen.getByTestId('privacy-refused')).toHaveTextContent(
      "refused: confidential content its group's policy does not send to this provider"
    );
  });

  it('names a refusal because a classifier failed, without saying anything was found', () => {
    render(<PrivacyCounts summary={{ ...offOnly, refused: ['confidential_unchecked'] }} />);
    expect(screen.getByTestId('privacy-refused')).toHaveTextContent(
      'refused: a confidential-content classifier failed under a strict policy'
    );
  });

  it('names a block-policy refusal, and shows a decision it does not know as written', () => {
    render(
      <PrivacyCounts
        summary={{
          ...offOnly,
          refused: ['confidential_blocked'],
          sensitivity: { personal: ['health'] },
          confidential: { personal: ['rerouted'] as never },
        }}
      />
    );
    expect(screen.getByTestId('privacy-refused')).toHaveTextContent(
      'refused: confidential content (block policy)'
    );
    expect(screen.getByTestId('privacy-confidential')).toHaveTextContent('health (rerouted)');
  });

  it('shows no confidential clause when nothing confidential was found', () => {
    render(<PrivacyCounts summary={SUMMARY} />);
    expect(screen.queryByTestId('privacy-confidential')).toBeNull();
  });

  it('shows a failed classifier as degraded, in mode off too, without claiming nothing was sent', () => {
    render(
      <PrivacyCounts
        summary={{ ...offOnly, degraded: true, failedAdapters: ['acme.classifier'] }}
      />
    );
    const line = screen.getByTestId('privacy-counts');
    expect(line).toHaveTextContent('degraded (acme.classifier)');
    expect(line).not.toHaveTextContent('no call sent');
  });

  it('says an outside classifier skipped as not approved was not approved for the organisation, not that it failed (§128 t-1255)', () => {
    render(
      <PrivacyCounts summary={{ ...SUMMARY, degraded: true, notApprovedAdapters: ['app.cloud'] }} />
    );
    const line = screen.getByTestId('privacy-counts');
    expect(line).toHaveTextContent('degraded (app.cloud not approved for this organisation)');
  });

  it('names each attachment sent unchecked, with its type, and does not call it degraded (§129 t-1259)', () => {
    render(
      <PrivacyCounts
        summary={{
          ...SUMMARY,
          mode: 'pseudonymise',
          uncheckedAttachments: [
            { name: 'scan.pdf', mediaType: 'application/pdf' },
            { name: 'photo.png', mediaType: 'image/png' },
          ],
        }}
      />
    );
    expect(screen.getByTestId('privacy-unchecked')).toHaveTextContent(
      '2 attachments sent unchecked: "scan.pdf" (application/pdf), "photo.png" (image/png)'
    );
    expect(screen.getByTestId('privacy-counts')).not.toHaveTextContent('degraded');
  });

  it('says one attachment in the singular, and nothing when none was sent unchecked', () => {
    const { unmount } = render(
      <PrivacyCounts
        summary={{
          ...SUMMARY,
          uncheckedAttachments: [{ name: 'scan.pdf', mediaType: 'application/pdf' }],
        }}
      />
    );
    expect(screen.getByTestId('privacy-unchecked')).toHaveTextContent(
      '1 attachment sent unchecked: "scan.pdf" (application/pdf)'
    );
    unmount();
    render(<PrivacyCounts summary={{ ...SUMMARY, uncheckedAttachments: [] }} />);
    expect(screen.queryByTestId('privacy-unchecked')).toBeNull();
  });

  it('lists failed adapters first, then those not approved, when both degraded the calls', () => {
    render(
      <PrivacyCounts
        summary={{
          ...SUMMARY,
          degraded: true,
          failedAdapters: ['core.lists'],
          notApprovedAdapters: ['app.a', 'app.b'],
        }}
      />
    );
    expect(screen.getByTestId('privacy-counts')).toHaveTextContent(
      'degraded (core.lists; app.a, app.b not approved for this organisation)'
    );
  });
});

describe('the conversation trace', () => {
  function message(metadata: Record<string, unknown> | null) {
    return {
      id: 'm1',
      role: 'assistant',
      content: 'Hello',
      capabilitySlug: null,
      toolCallId: null,
      metadata,
      provenance: null,
      modelId: 'm',
      providerSlug: 'openai',
      agentVersionId: null,
      workflowExecutionId: null,
      workflowVersionId: null,
      createdAt: new Date().toISOString(),
    };
  }

  it("shows an assistant message's privacy counts", () => {
    render(<ConversationTraceViewer messages={[message({ privacy: SUMMARY })]} />);
    expect(screen.getByTestId('privacy-counts')).toHaveTextContent('3 PERSON');
  });

  it('shows the confidential content stored on a message, read back through its schema', () => {
    render(
      <ConversationTraceViewer
        messages={[
          message({
            privacy: {
              mode: 'off',
              calls: 0,
              counts: {},
              embeddingCalls: 0,
              embeddingCounts: {},
              sensitivity: { personal: ['health'] },
            },
          }),
        ]}
      />
    );
    expect(screen.getByTestId('privacy-confidential')).toHaveTextContent('personal: health');
  });

  it('shows a skipped, not-approved classifier stored on a message, read back through its schema', () => {
    render(
      <ConversationTraceViewer
        messages={[
          message({
            privacy: { ...SUMMARY, degraded: true, notApprovedAdapters: ['app.cloud'] },
          }),
        ]}
      />
    );
    expect(screen.getByTestId('privacy-counts')).toHaveTextContent(
      'degraded (app.cloud not approved for this organisation)'
    );
  });

  it('still shows the line when a stored summary names a group this build does not know', () => {
    render(
      <ConversationTraceViewer
        messages={[
          message({
            privacy: {
              ...SUMMARY,
              sensitivity: { personal: ['health'], someday_group: ['x'] },
            },
          }),
        ]}
      />
    );
    expect(screen.getByTestId('privacy-counts')).toHaveTextContent('3 PERSON');
    expect(screen.getByTestId('privacy-confidential')).toHaveTextContent('personal: health');
    expect(screen.getByTestId('privacy-confidential')).not.toHaveTextContent('someday');
  });

  it('shows nothing for a message without counts, or with malformed ones', () => {
    render(
      <ConversationTraceViewer
        messages={[message(null), message({ privacy: { mode: 'detect', calls: 'x' } })]}
      />
    );
    expect(screen.queryByTestId('privacy-counts')).toBeNull();
  });
});
