// @vitest-environment happy-dom

/**
 * OrgProvidersForm (§120 t-745) — a platform admin edits an org's approved
 * providers and jurisdictions through `PUT /api/v1/admin/orgs/[id]/providers`.
 *
 * @see components/admin/orgs/org-providers-form.tsx
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import {
  OrgProvidersForm,
  type OrgProviderOption,
  type OrgProviderPolicyView,
} from '@/components/admin/orgs/org-providers-form';
import { apiClient } from '@/lib/api/client';

vi.mock('@/lib/api/client', () => ({
  apiClient: { put: vi.fn() },
  APIClientError: class APIClientError extends Error {
    constructor(
      message: string,
      public code?: string,
      public status?: number,
      public details?: Record<string, unknown>
    ) {
      super(message);
    }
  },
}));

const ORG = 'cmorg00000000000000grant';

const PROVIDERS: OrgProviderOption[] = [
  { id: 'id-anthropic', slug: 'anthropic', name: 'Anthropic', isActive: true, jurisdiction: 'US' },
  { id: 'id-mistral', slug: 'mistral', name: 'Mistral', isActive: true, jurisdiction: 'EU' },
  { id: 'id-local', slug: 'local', name: 'Local', isActive: false, jurisdiction: null },
];

function policy(overrides: Partial<OrgProviderPolicyView> = {}): OrgProviderPolicyView {
  return {
    orgId: ORG,
    unrestricted: false,
    enforced: true,
    approved: [{ id: 'id-anthropic', slug: 'anthropic' }],
    jurisdictions: null,
    ...overrides,
  };
}

function renderForm(view: OrgProviderPolicyView = policy()) {
  const user = userEvent.setup();
  render(<OrgProvidersForm orgId={ORG} policy={view} providers={PROVIDERS} />);
  return user;
}

describe('OrgProvidersForm', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('ticks the providers the org is approved for, and only those', () => {
    renderForm();
    expect(screen.getByRole('checkbox', { name: /Anthropic/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /Mistral/ })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: /Local/ })).not.toBeChecked();
    expect(screen.getByRole('switch', { name: /Restrict to jurisdictions/ })).not.toBeChecked();
  });

  it('replaces the policy by slug and shows what the API saved', async () => {
    vi.mocked(apiClient.put).mockResolvedValue(
      policy({
        approved: [
          { id: 'id-anthropic', slug: 'anthropic' },
          { id: 'id-mistral', slug: 'mistral' },
        ],
      })
    );
    const user = renderForm();

    await user.click(screen.getByRole('checkbox', { name: /Mistral/ }));
    await user.click(screen.getByRole('button', { name: 'Save approved providers' }));

    expect(apiClient.put).toHaveBeenCalledWith(`/api/v1/admin/orgs/${ORG}/providers`, {
      body: { approved: ['anthropic', 'mistral'], jurisdictions: null },
    });
    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /Mistral/ })).toBeChecked();
  });

  it('sends the jurisdictions when restricted, and flags an approved provider outside them', async () => {
    vi.mocked(apiClient.put).mockResolvedValue(policy({ jurisdictions: ['EU', 'UK'] }));
    const user = renderForm();

    await user.click(screen.getByRole('switch', { name: /Restrict to jurisdictions/ }));
    await user.type(screen.getByRole('textbox', { name: 'Jurisdictions' }), 'eu, uk');

    // Anthropic is approved but recorded in the US: still refused.
    expect(screen.getByRole('checkbox', { name: /Anthropic/ }).closest('label')).toHaveTextContent(
      'outside the jurisdictions below'
    );
    expect(
      screen.getByRole('checkbox', { name: /Mistral/ }).closest('label')
    ).not.toHaveTextContent('outside the jurisdictions');

    await user.click(screen.getByRole('button', { name: 'Save approved providers' }));
    expect(apiClient.put).toHaveBeenCalledWith(`/api/v1/admin/orgs/${ORG}/providers`, {
      body: { approved: ['anthropic'], jurisdictions: ['eu', 'uk'] },
    });
    expect(await screen.findByRole('textbox', { name: 'Jurisdictions' })).toHaveValue('EU, UK');
  });

  it('shows what was wrong with a refused field, not only "Invalid request body"', async () => {
    const { APIClientError } = await import('@/lib/api/client');
    vi.mocked(apiClient.put).mockRejectedValue(
      new APIClientError('Invalid request body', 'VALIDATION_ERROR', 400, {
        errors: [
          {
            path: 'jurisdictions.0',
            message: 'Jurisdiction must be a short code of letters, digits and hyphens',
          },
        ],
      })
    );
    const user = renderForm();

    await user.click(screen.getByRole('switch', { name: /Restrict to jurisdictions/ }));
    await user.type(screen.getByRole('textbox', { name: 'Jurisdictions' }), '1we');
    await user.click(screen.getByRole('button', { name: 'Save approved providers' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      'Jurisdiction must be a short code of letters, digits and hyphens'
    );
    expect(alert).not.toHaveTextContent('Invalid request body');
    expect(screen.getByRole('textbox', { name: 'Jurisdictions' })).toHaveValue('1we');
  });

  it('shows the API’s refusal and keeps the edit', async () => {
    const { APIClientError } = await import('@/lib/api/client');
    vi.mocked(apiClient.put).mockRejectedValue(
      new APIClientError('Jurisdiction must be a short code')
    );
    const user = renderForm();

    await user.click(screen.getByRole('checkbox', { name: /Mistral/ }));
    await user.click(screen.getByRole('button', { name: 'Save approved providers' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Jurisdiction must be a short code');
    expect(screen.getByRole('checkbox', { name: /Mistral/ })).toBeChecked();
    expect(screen.queryByText('Saved')).not.toBeInTheDocument();
  });

  it('keeps a grant for a provider the list does not show, rather than revoking it', async () => {
    vi.mocked(apiClient.put).mockResolvedValue(policy());
    const user = renderForm(
      policy({
        approved: [
          { id: 'id-anthropic', slug: 'anthropic' },
          // Approved, but past the page of providers the form loaded.
          { id: 'id-far', slug: 'far-provider' },
          // Deleted: nothing to carry over.
          { id: 'id-gone', slug: null },
        ],
      })
    );

    await user.click(screen.getByRole('button', { name: 'Save approved providers' }));

    expect(apiClient.put).toHaveBeenCalledWith(`/api/v1/admin/orgs/${ORG}/providers`, {
      body: { approved: ['anthropic', 'far-provider'], jurisdictions: null },
    });
  });

  it('matches a provider’s jurisdiction case-insensitively, as the runtime does', async () => {
    const user = userEvent.setup();
    render(
      <OrgProvidersForm
        orgId={ORG}
        policy={policy({ approved: [{ id: 'id-old', slug: 'old' }] })}
        providers={[{ id: 'id-old', slug: 'old', name: 'Old', isActive: true, jurisdiction: 'eu' }]}
      />
    );

    await user.click(screen.getByRole('switch', { name: /Restrict to jurisdictions/ }));
    await user.type(screen.getByRole('textbox', { name: 'Jurisdictions' }), 'EU');

    expect(screen.getByRole('checkbox', { name: /Old/ }).closest('label')).not.toHaveTextContent(
      'outside the jurisdictions'
    );
  });

  it('flags no provider as outside the jurisdictions until one is named', async () => {
    const user = renderForm();

    await user.click(screen.getByRole('switch', { name: /Restrict to jurisdictions/ }));

    expect(screen.queryByText(/outside the jurisdictions/)).not.toBeInTheDocument();
  });

  it('says the policy is not enforced at single, and still lets it be edited', () => {
    renderForm(policy({ enforced: false }));
    expect(screen.getByText(/Provider policy is not enforced on this install/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /Mistral/ })).toBeEnabled();
  });

  it('says nothing about enforcement where the policy applies', () => {
    renderForm();
    expect(screen.queryByText(/not enforced/)).not.toBeInTheDocument();
  });

  it('says the install org is unrestricted, with nothing to edit', () => {
    renderForm(policy({ unrestricted: true, approved: [] }));
    expect(screen.getByText(/may use every provider by rule/)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Save/ })).not.toBeInTheDocument();
  });

  it('says a grant to a deleted provider is inert and that saving drops it', () => {
    renderForm(
      policy({
        approved: [
          { id: 'id-anthropic', slug: 'anthropic' },
          { id: 'id-gone', slug: null },
        ],
      })
    );
    expect(
      screen.getByText(/1 grant names a provider that has since been deleted/)
    ).toHaveTextContent('saving removes it');
  });

  it('explains both fields', () => {
    renderForm();
    expect(screen.getAllByRole('button', { name: 'More information' })).toHaveLength(2);
  });
});

describe('OrgProvidersForm — the page after a save (§128 t-1248)', () => {
  it('reloads the page once a save lands, so the privacy services card reads the new policy', async () => {
    const { useRouter } = await import('next/navigation');
    const { createMockRouter } = await import('@/tests/types/mocks');
    const router = createMockRouter();
    vi.mocked(useRouter).mockReturnValue(router);
    vi.mocked(apiClient.put).mockResolvedValue(policy({ jurisdictions: ['EU'] }));
    const user = renderForm();

    await user.click(screen.getByRole('button', { name: 'Save approved providers' }));

    await screen.findByText('Saved');
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it('does not reload after a failed save', async () => {
    const { useRouter } = await import('next/navigation');
    const { createMockRouter } = await import('@/tests/types/mocks');
    const router = createMockRouter();
    vi.mocked(useRouter).mockReturnValue(router);
    vi.mocked(apiClient.put).mockRejectedValue(new Error('nope'));
    const user = renderForm();

    await user.click(screen.getByRole('button', { name: 'Save approved providers' }));

    await screen.findByRole('alert');
    expect(router.refresh).not.toHaveBeenCalled();
  });
});
