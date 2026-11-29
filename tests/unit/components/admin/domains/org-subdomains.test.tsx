// @vitest-environment happy-dom

/**
 * The org's Domains page body (§140 t-1137): its names and their status,
 * make primary and release, its released names, and the claim form's every
 * answer, each refusal in the words the org reads.
 *
 * @see components/admin/domains/org-subdomains.tsx
 * @see components/admin/domains/subdomain-claim-form.tsx
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import {
  OrgSubdomains,
  type OrgSubdomainsData,
  type OrgSubdomainRow,
} from '@/components/admin/domains/org-subdomains';
import { apiClient, APIClientError } from '@/lib/api/client';

const mockRefresh = vi.fn();

vi.mock('next/navigation', async () => {
  const { createMockRouter } = await import('@/tests/types/mocks');
  return { useRouter: () => createMockRouter({ refresh: mockRefresh }) };
});

vi.mock('@/lib/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/client')>();
  return { ...actual, apiClient: { post: vi.fn(), patch: vi.fn(), delete: vi.fn() } };
});

const ORG = 'org-1';

const row = (over: Partial<OrgSubdomainRow>): OrgSubdomainRow => ({
  id: 'sub-primary',
  name: 'acme',
  status: 'LIVE',
  primary: true,
  liveAt: '2026-11-01T12:00:00.000Z',
  createdAt: '2026-11-01T12:00:00.000Z',
  ...over,
});

const DATA: OrgSubdomainsData = {
  subdomains: [
    row({}),
    row({ id: 'sub-other', name: 'acme-shop', primary: false }),
    row({
      id: 'sub-held',
      name: 'acme-bank',
      status: 'HELD_FOR_REVIEW',
      primary: false,
      liveAt: null,
    }),
  ],
  holds: [
    { name: 'old-acme', heldUntil: '2027-01-20T12:00:00.000Z', reclaimable: true },
    { name: 'taken-acme', heldUntil: '2027-02-01T12:00:00.000Z', reclaimable: false },
  ],
  used: 3,
  limit: 5,
};

function refusal(code: string, status: number, details?: Record<string, unknown>) {
  return new APIClientError('server words', code, status, details);
}

async function claim(name: string) {
  const user = userEvent.setup();
  await user.type(screen.getByRole('textbox', { name: /^Name/ }), name);
  await user.click(screen.getByRole('button', { name: 'Claim' }));
  return user;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('the list', () => {
  it('marks the primary, a live name and one awaiting review, with the actions each allows', () => {
    render(<OrgSubdomains orgId={ORG} data={DATA} />);
    const table = screen.getAllByRole('table')[0];
    const [, primary, live, held] = within(table).getAllByRole('row');

    expect(primary).toHaveTextContent('Primary');
    expect(within(primary).queryByRole('button', { name: 'Make primary' })).toBeNull();
    expect(within(primary).getByRole('button', { name: 'Release' })).toBeInTheDocument();

    expect(live).toHaveTextContent('Live');
    expect(within(live).getByRole('button', { name: 'Make primary' })).toBeInTheDocument();

    expect(held).toHaveTextContent('Awaiting review');
    expect(within(held).queryByRole('button', { name: 'Make primary' })).toBeNull();
    expect(within(held).getByRole('button', { name: 'Release' })).toBeInTheDocument();
  });

  it('says how many of the limit are used, or that the limit could not be checked', () => {
    const { unmount } = render(<OrgSubdomains orgId={ORG} data={DATA} />);
    expect(screen.getByText('3 of 5 subdomains used')).toBeInTheDocument();
    unmount();
    render(<OrgSubdomains orgId={ORG} data={{ ...DATA, limit: null }} />);
    expect(screen.getByText(/limit could not be checked/)).toBeInTheDocument();
    // Every claim would be refused, so none is offered.
    expect(screen.queryByRole('button', { name: 'Claim' })).toBeNull();
  });

  it('says an org with no names opens on the platform’s address', () => {
    render(<OrgSubdomains orgId={ORG} data={{ ...DATA, subdomains: [], holds: [] }} />);
    expect(screen.getByText(/no subdomains yet/)).toBeInTheDocument();
    expect(screen.queryByText('Released names')).toBeNull();
  });

  it('lists released names: one the org can take back, one staff removed', () => {
    render(<OrgSubdomains orgId={ORG} data={DATA} />);
    const holds = screen.getAllByRole('table')[1];
    const [, reclaimable, revoked] = within(holds).getAllByRole('row');
    expect(reclaimable).toHaveTextContent('old-acme');
    expect(reclaimable).toHaveTextContent('take it back by claiming it again');
    expect(revoked).toHaveTextContent('taken-acme');
    expect(revoked).toHaveTextContent('Removed by platform staff');
  });

  it('makes a live name primary, then refreshes', async () => {
    vi.mocked(apiClient.patch).mockResolvedValue({});
    const user = userEvent.setup();
    render(<OrgSubdomains orgId={ORG} data={DATA} />);
    await user.click(screen.getByRole('button', { name: 'Make primary' }));
    expect(apiClient.patch).toHaveBeenCalledWith('/api/v1/orgs/org-1/subdomains/sub-other', {
      body: { primary: true },
    });
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled());
  });

  it('shows a failed make-primary above the table, naming the name', async () => {
    vi.mocked(apiClient.patch).mockRejectedValue(refusal('SUBDOMAIN_CONFLICT', 409));
    const user = userEvent.setup();
    render(<OrgSubdomains orgId={ORG} data={DATA} />);
    await user.click(screen.getByRole('button', { name: 'Make primary' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not make acme-shop primary: server words'
    );
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('releases a live name after saying it is held for 90 days', async () => {
    vi.mocked(apiClient.delete).mockResolvedValue({});
    const user = userEvent.setup();
    render(<OrgSubdomains orgId={ORG} data={DATA} />);
    const live = within(screen.getAllByRole('table')[0]).getAllByRole('row')[2];
    await user.click(within(live).getByRole('button', { name: 'Release' }));

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Release acme-shop?');
    expect(dialog).toHaveTextContent('For 90 days no other organisation can claim it');
    await user.click(within(dialog).getByRole('button', { name: 'Release' }));

    expect(apiClient.delete).toHaveBeenCalledWith('/api/v1/orgs/org-1/subdomains/sub-other');
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('says a name awaiting review is withdrawn and freed, not held', async () => {
    const user = userEvent.setup();
    render(<OrgSubdomains orgId={ORG} data={DATA} />);
    const held = within(screen.getAllByRole('table')[0]).getAllByRole('row')[3];
    await user.click(within(held).getByRole('button', { name: 'Release' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(
      'acme-bank will be withdrawn from review and freed now.'
    );
  });

  it('keeps the dialog open and says to choose another primary when the primary is refused', async () => {
    vi.mocked(apiClient.delete).mockRejectedValue(refusal('SUBDOMAIN_PRIMARY_IN_USE', 409));
    const user = userEvent.setup();
    render(<OrgSubdomains orgId={ORG} data={DATA} />);
    const primary = within(screen.getAllByRole('table')[0]).getAllByRole('row')[1];
    await user.click(within(primary).getByRole('button', { name: 'Release' }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Release' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Make another name primary before releasing this one.'
    );
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('says why a release past the held-names cap is refused', async () => {
    vi.mocked(apiClient.delete).mockRejectedValue(refusal('SUBDOMAIN_HOLD_LIMIT', 409));
    const user = userEvent.setup();
    render(<OrgSubdomains orgId={ORG} data={DATA} />);
    const live = within(screen.getAllByRole('table')[0]).getAllByRole('row')[2];
    await user.click(within(live).getByRole('button', { name: 'Release' }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Release' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'as many released names held as its subdomain limit'
    );
  });
});

describe('claiming', () => {
  beforeEach(() => render(<OrgSubdomains orgId={ORG} data={DATA} />));

  it('explains the name rules beside the field', async () => {
    const user = userEvent.setup();
    const label = screen.getByText('Name', { selector: 'label' });
    await user.click(within(label).getByRole('button'));
    expect(await screen.findByText(/3 to 63 lower-case letters/)).toBeInTheDocument();
    expect(screen.getByText(/kept for the platform/)).toBeInTheDocument();
  });

  it('requires a name before sending', async () => {
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Claim' }));
    expect(await screen.findByText('Enter a name')).toBeInTheDocument();
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('claims a name, says it is the org’s, and refreshes', async () => {
    vi.mocked(apiClient.post).mockResolvedValue({
      subdomain: { name: 'acme-new', status: 'LIVE' },
      reclaimed: false,
    });
    await claim('acme-new');
    expect(apiClient.post).toHaveBeenCalledWith('/api/v1/orgs/org-1/subdomains', {
      body: { name: 'acme-new' },
    });
    expect(await screen.findByRole('status')).toHaveTextContent(
      "acme-new is now your organisation's."
    );
    expect(mockRefresh).toHaveBeenCalled();
  });

  it('says a name sent to review will not open the org’s pages until approved', async () => {
    vi.mocked(apiClient.post).mockResolvedValue({
      subdomain: { name: 'acme-loans', status: 'HELD_FOR_REVIEW' },
      reclaimed: false,
    });
    await claim('acme-loans');
    expect(await screen.findByRole('status')).toHaveTextContent(
      'acme-loans is awaiting review by platform staff. It will not open'
    );
  });

  it('says a released name was taken back', async () => {
    vi.mocked(apiClient.post).mockResolvedValue({
      subdomain: { name: 'old-acme', status: 'LIVE' },
      reclaimed: true,
    });
    await claim('old-acme');
    expect(await screen.findByRole('status')).toHaveTextContent('You took back old-acme.');
  });

  it.each([
    ['not_allowed', 'That name is not allowed. It does not follow the name rules'],
    ['taken', 'Another organisation already has that name.'],
    ['not_available_yet', 'A name is held for 90 days after it stops being used'],
  ])('says what a %s refusal means', async (reason, words) => {
    vi.mocked(apiClient.post).mockRejectedValue(refusal('SUBDOMAIN_UNAVAILABLE', 409, { reason }));
    await claim('www');
    expect(await screen.findByRole('alert')).toHaveTextContent(words);
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('says the org has all the names it is allowed', async () => {
    vi.mocked(apiClient.post).mockRejectedValue(
      refusal('SUBDOMAIN_LIMIT_REACHED', 403, { reason: 'meter_limit_reached', limit: 5 })
    );
    await claim('acme-six');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Your organisation has all the subdomains it is allowed (5). Release one to claim another.'
    );
  });

  it('says the org already has the name', async () => {
    vi.mocked(apiClient.post).mockRejectedValue(refusal('SUBDOMAIN_ALREADY_HELD', 409));
    await claim('acme');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Your organisation already has that name.'
    );
  });

  it('says to wait after too many claims', async () => {
    vi.mocked(apiClient.post).mockRejectedValue(refusal('RATE_LIMIT_EXCEEDED', 429));
    await claim('acme-x');
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many claims in the last hour');
  });

  it('shows any other failure as the server worded it', async () => {
    vi.mocked(apiClient.post).mockRejectedValue(refusal('SUBDOMAIN_LIMIT_UNREADABLE', 503));
    await claim('acme-x');
    expect(await screen.findByRole('alert')).toHaveTextContent('server words');
  });
});
