// @vitest-environment happy-dom

/**
 * OrgPrivacyServicesForm (§128 t-1248) — a platform admin ticks the outside
 * privacy services an org allows, through t-1247's
 * `PUT /api/v1/admin/orgs/[id]/privacy-services`.
 *
 * Each state the agreed design names: services to approve, none to approve,
 * the install org or a single-org install, and a ticked service outside the
 * org's countries; plus a failed save through `<SaveError>`.
 *
 * @see components/admin/orgs/org-privacy-services-form.tsx
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import {
  OrgPrivacyServicesForm,
  type OrgPrivacyServicesView,
} from '@/components/admin/orgs/org-privacy-services-form';

// The real APIClientError, so the form reads `details` as it would in the app.
vi.mock('@/lib/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/client')>()),
  apiClient: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

const ORG = 'cmorg0000000000000000svc';

function view(overrides: Partial<OrgPrivacyServicesView> = {}): OrgPrivacyServicesView {
  return {
    orgId: ORG,
    unrestricted: false,
    enforced: true,
    unreadable: false,
    approved: ['acme.comprehend'],
    jurisdictions: null,
    appInitFailed: false,
    services: [
      {
        id: 'acme.comprehend',
        kind: 'detector',
        jurisdiction: 'US',
        approved: true,
        permitted: true,
      },
      {
        id: 'acme.azure-pii',
        kind: 'detector',
        jurisdiction: 'EU',
        approved: false,
        permitted: false,
      },
      {
        id: 'acme.topics',
        kind: 'classifier',
        jurisdiction: null,
        approved: false,
        permitted: false,
      },
    ],
    ...overrides,
  };
}

function renderForm(v: OrgPrivacyServicesView = view()) {
  const user = userEvent.setup();
  render(<OrgPrivacyServicesForm orgId={ORG} view={v} />);
  return user;
}

const OUTSIDE = /Outside the countries this organisation allows/;

describe('OrgPrivacyServicesForm', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
  });

  it('lists each outside service with its country, ticked as approved', () => {
    renderForm();
    const comprehend = screen.getByRole('checkbox', { name: /acme\.comprehend/ });
    expect(comprehend).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /acme\.azure-pii/ })).not.toBeChecked();
    expect(screen.getByText('· another company · US')).toBeInTheDocument();
    expect(screen.getByText('· another company · EU')).toBeInTheDocument();
    expect(screen.getByText('· another company · no country recorded')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Services the app runs itself, and checks that stay inside the app, need no approval and are not listed.'
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(OUTSIDE)).not.toBeInTheDocument();
  });

  it('gives the list a help popover', async () => {
    const user = renderForm();
    await user.click(screen.getByRole('button', { name: /more information/i }));
    expect(await screen.findByText('Approving an outside privacy service')).toBeInTheDocument();
  });

  it('Save replaces the list with what is ticked, and shows the answer', async () => {
    const { apiClient } = await import('@/lib/api/client');
    vi.mocked(apiClient.put).mockResolvedValue(
      view({
        approved: ['acme.azure-pii'],
        services: view().services.map((s) => ({
          ...s,
          approved: s.id === 'acme.azure-pii',
          permitted: s.id === 'acme.azure-pii',
        })),
      })
    );
    const user = renderForm(
      // A stale approval for a service the app no longer registers is dropped.
      view({ approved: ['acme.comprehend', 'acme.gone'] })
    );
    await user.click(screen.getByRole('checkbox', { name: /acme\.comprehend/ }));
    await user.click(screen.getByRole('checkbox', { name: /acme\.azure-pii/ }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(apiClient.put).toHaveBeenCalledWith(`/api/v1/admin/orgs/${ORG}/privacy-services`, {
      body: { approved: ['acme.azure-pii'] },
    });
    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /acme\.azure-pii/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /acme\.comprehend/ })).not.toBeChecked();
  });

  it('locks the ticks while a save runs, since its answer replaces them', async () => {
    const { apiClient } = await import('@/lib/api/client');
    let finish: (v: OrgPrivacyServicesView) => void = () => {};
    vi.mocked(apiClient.put).mockReturnValue(
      new Promise<OrgPrivacyServicesView>((resolve) => {
        finish = resolve;
      })
    );
    const user = renderForm();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('checkbox', { name: /acme\.azure-pii/ })).toBeDisabled();
    finish(view());
    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /acme\.azure-pii/ })).toBeEnabled();
  });

  it('says a ticked service outside the org’s countries is still refused, as the route reports it', () => {
    renderForm(
      view({
        approved: ['acme.comprehend', 'acme.azure-pii'],
        jurisdictions: ['UK', 'US'],
        services: [
          {
            id: 'acme.comprehend',
            kind: 'detector',
            jurisdiction: 'US',
            approved: true,
            permitted: true,
          },
          {
            id: 'acme.azure-pii',
            kind: 'detector',
            jurisdiction: 'EU',
            approved: true,
            permitted: false,
          },
        ],
      })
    );
    const azure = screen.getByRole('checkbox', { name: /acme\.azure-pii/ });
    expect(azure).toHaveAccessibleName(
      /Outside the countries this organisation allows \(UK, US\), so still refused/
    );
    expect(screen.getByRole('checkbox', { name: /acme\.comprehend/ })).not.toHaveAccessibleName(
      OUTSIDE
    );
  });

  it('drops the outside line once that service is unticked', async () => {
    const user = renderForm(
      view({
        approved: ['acme.azure-pii'],
        jurisdictions: ['UK'],
        services: [
          {
            id: 'acme.azure-pii',
            kind: 'detector',
            jurisdiction: 'EU',
            approved: true,
            permitted: false,
          },
        ],
      })
    );
    expect(screen.getByText(OUTSIDE)).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: /acme\.azure-pii/ }));
    expect(screen.queryByText(OUTSIDE)).not.toBeInTheDocument();
  });

  it('with no outside service: says there is nothing to approve, and offers no Save', () => {
    renderForm(view({ approved: [], services: [] }));
    expect(
      screen.getByText(
        'This app sends text and files to no outside privacy service, so there is nothing to approve.'
      )
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('on the install org: says every service is allowed, with no list', () => {
    renderForm(view({ unrestricted: true }));
    expect(
      screen.getByText(
        'This organisation runs the install. Every service the app has added is allowed for it.'
      )
    ).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('on a single-organisation install: says no approval is needed, with no list', () => {
    renderForm(view({ enforced: false }));
    expect(
      screen.getByText(/runs as a single organisation, so no approval is needed/)
    ).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('while the app’s init has failed, or the provider policy cannot be read: says so, with no list', () => {
    const { unmount } = render(
      <OrgPrivacyServicesForm orgId={ORG} view={view({ appInitFailed: true, services: [] })} />
    );
    expect(
      screen.getByText(/privacy adapters failed to set up, so none of its services can be approved/)
    ).toBeInTheDocument();
    unmount();
    render(<OrgPrivacyServicesForm orgId={ORG} view={view({ unreadable: true })} />);
    expect(screen.getByText(/provider policy cannot be read/)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('shows a failed save beside Save through SaveError, and keeps the ticks', async () => {
    const { apiClient, APIClientError } = await import('@/lib/api/client');
    vi.mocked(apiClient.put).mockRejectedValue(
      new APIClientError(
        "This org's provider policy cannot be read, so nothing is approved; save its providers first",
        'POLICY_UNREADABLE',
        409
      )
    );
    const user = renderForm();
    await user.click(screen.getByRole('checkbox', { name: /acme\.azure-pii/ }));
    await user.click(screen.getByRole('button', { name: 'Save' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/save its providers first/);
    expect(alert).toHaveFocus();
    expect(screen.queryByText('Saved')).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /acme\.azure-pii/ })).toBeChecked();
  });
});
