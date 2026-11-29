// @vitest-environment happy-dom

/**
 * Platform staff's subdomain screens (§140 t-1137): the table on the review
 * queue and an org's page (approve, refuse with a reason, revoke), and the
 * blocked-names list.
 *
 * @see components/admin/subdomains/staff-subdomains-table.tsx
 * @see components/admin/subdomains/blocked-names.tsx
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import {
  StaffSubdomainsTable,
  type StaffSubdomainRow,
} from '@/components/admin/subdomains/staff-subdomains-table';
import { BlockedNames, type BlockedNameRow } from '@/components/admin/subdomains/blocked-names';
import { apiClient, APIClientError } from '@/lib/api/client';

const mockRefresh = vi.fn();

vi.mock('next/navigation', async () => {
  const { createMockRouter } = await import('@/tests/types/mocks');
  return { useRouter: () => createMockRouter({ refresh: mockRefresh }) };
});

vi.mock('@/lib/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/client')>();
  return { ...actual, apiClient: { post: vi.fn(), delete: vi.fn() } };
});

const ORG = { id: 'org-1', name: 'Acme Ltd', slug: 'acme' };

const row = (over: Partial<StaffSubdomainRow>): StaffSubdomainRow => ({
  id: 'sub-held',
  name: 'acme-bank',
  status: 'HELD_FOR_REVIEW',
  primary: false,
  liveAt: null,
  createdAt: '2026-11-20T12:00:00.000Z',
  claimedBy: { id: 'u-1', name: 'Olive Owner' },
  org: ORG,
  ...over,
});

const HELD = row({});
const PRIMARY = row({ id: 'sub-primary', name: 'acme', status: 'LIVE', primary: true });

beforeEach(() => vi.clearAllMocks());

describe('StaffSubdomainsTable', () => {
  it('offers approve and refuse on a held name, revoke on a live one, and links the org', () => {
    render(<StaffSubdomainsTable rows={[HELD, PRIMARY]} showOrg empty="none" />);
    const [, held, live] = screen.getAllByRole('row');
    expect(held).toHaveTextContent('Awaiting review');
    expect(within(held).getByRole('link', { name: 'Acme Ltd' })).toHaveAttribute(
      'href',
      '/admin/orgs/org-1'
    );
    expect(within(held).getByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(within(held).getByRole('button', { name: 'Refuse' })).toBeInTheDocument();
    expect(within(held).queryByRole('button', { name: 'Revoke' })).toBeNull();
    expect(live).toHaveTextContent('Primary');
    expect(within(live).getByRole('button', { name: 'Revoke' })).toBeInTheDocument();
    expect(within(live).queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('leaves the org column out on an org’s own page, and says when there are none', () => {
    render(<StaffSubdomainsTable rows={[]} showOrg={false} empty="No names here." />);
    expect(screen.queryByText('Organisation')).toBeNull();
    expect(screen.getByText('No names here.')).toBeInTheDocument();
  });

  it('approves, then refreshes', async () => {
    vi.mocked(apiClient.post).mockResolvedValue({});
    const user = userEvent.setup();
    render(<StaffSubdomainsTable rows={[HELD]} showOrg empty="none" />);
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    expect(apiClient.post).toHaveBeenCalledWith('/api/v1/admin/subdomains/sub-held/approve');
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled());
  });

  it('shows a refused approval as the API worded it, naming the name', async () => {
    vi.mocked(apiClient.post).mockRejectedValue(
      new APIClientError(
        'Switch to the install organisation to make this change.',
        'FORBIDDEN',
        403
      )
    );
    const user = userEvent.setup();
    render(<StaffSubdomainsTable rows={[HELD]} showOrg empty="none" />);
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Couldn\'t approve "acme-bank": Switch to the install organisation'
    );
  });

  it('will not refuse without a reason, and sends the reason when given', async () => {
    vi.mocked(apiClient.post).mockResolvedValue({});
    const user = userEvent.setup();
    render(<StaffSubdomainsTable rows={[HELD]} showOrg empty="none" />);
    await user.click(screen.getByRole('button', { name: 'Refuse' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Refuse acme-bank?');
    expect(dialog).toHaveTextContent('The organisation is not told why.');

    await user.click(within(dialog).getByRole('button', { name: 'Refuse' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Say why the name is refused'
    );
    expect(apiClient.post).not.toHaveBeenCalled();

    await user.type(
      within(dialog).getByRole('textbox', { name: /^Reason/ }),
      '  Looks like a bank  '
    );
    await user.click(within(dialog).getByRole('button', { name: 'Refuse' }));
    expect(apiClient.post).toHaveBeenCalledWith('/api/v1/admin/subdomains/sub-held/refuse', {
      body: { reason: 'Looks like a bank' },
    });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(mockRefresh).toHaveBeenCalled();

    // The next refusal starts with an empty reason, not this one's.
    await user.click(screen.getByRole('button', { name: 'Refuse' }));
    const next = await screen.findByRole('alertdialog');
    expect(within(next).getByRole('textbox', { name: /^Reason/ })).toHaveValue('');
  });

  it('says revoking the primary promotes another name and emails the owners', async () => {
    vi.mocked(apiClient.post).mockResolvedValue({});
    const user = userEvent.setup();
    render(<StaffSubdomainsTable rows={[PRIMARY]} showOrg={false} empty="none" />);
    await user.click(screen.getByRole('button', { name: 'Revoke' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Acme Ltd cannot take it back');
    expect(dialog).toHaveTextContent('its owners are emailed');
    await user.click(within(dialog).getByRole('button', { name: 'Revoke' }));
    expect(apiClient.post).toHaveBeenCalledWith('/api/v1/admin/subdomains/sub-primary/revoke');
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled());
  });

  it('keeps the revoke dialog open with the API’s refusal in it', async () => {
    vi.mocked(apiClient.post).mockRejectedValue(
      new APIClientError('Subdomain not found', 'SUBDOMAIN_NOT_FOUND', 404)
    );
    const user = userEvent.setup();
    render(<StaffSubdomainsTable rows={[PRIMARY]} showOrg={false} empty="none" />);
    await user.click(screen.getByRole('button', { name: 'Revoke' }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Revoke' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Subdomain not found');
    expect(mockRefresh).not.toHaveBeenCalled();
  });
});

describe('BlockedNames', () => {
  const BLOCKED: BlockedNameRow[] = [
    {
      id: 'b-1',
      name: 'bigbank',
      reason: 'Trademark complaint',
      createdAt: '2026-11-01T12:00:00.000Z',
      blockedBy: null,
    },
  ];

  it('lists each blocked name with its reason, and says when there are none', () => {
    const { unmount } = render(<BlockedNames blocked={BLOCKED} />);
    const [, blocked] = screen.getAllByRole('row');
    expect(blocked).toHaveTextContent('bigbank');
    expect(blocked).toHaveTextContent('Trademark complaint');
    expect(blocked).toHaveTextContent('Deleted account');
    unmount();
    render(<BlockedNames blocked={[]} />);
    expect(screen.getByText('No names are blocked.')).toBeInTheDocument();
  });

  it('requires a name and a reason', async () => {
    const user = userEvent.setup();
    render(<BlockedNames blocked={[]} />);
    await user.click(screen.getByRole('button', { name: 'Block name' }));
    expect(await screen.findByText('Enter a name')).toBeInTheDocument();
    expect(screen.getByText('Say why the name is blocked')).toBeInTheDocument();
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('blocks a name and says when it was taken from an org', async () => {
    vi.mocked(apiClient.post).mockResolvedValue({
      blocked: { id: 'b-2', name: 'acme' },
      takenAway: { name: 'acme', orgId: 'org-1' },
    });
    const user = userEvent.setup();
    render(<BlockedNames blocked={[]} />);
    await user.type(screen.getByRole('textbox', { name: /^Name/ }), 'acme');
    await user.type(screen.getByRole('textbox', { name: /^Reason/ }), 'Trademark');
    await user.click(screen.getByRole('button', { name: 'Block name' }));
    expect(apiClient.post).toHaveBeenCalledWith('/api/v1/admin/subdomains/blocked', {
      body: { name: 'acme', reason: 'Trademark' },
    });
    expect(await screen.findByRole('status')).toHaveTextContent(
      'acme is blocked, and was taken from the organisation that held it.'
    );
    expect(mockRefresh).toHaveBeenCalled();
  });

  it('shows a refused block by Block name', async () => {
    vi.mocked(apiClient.post).mockRejectedValue(
      new APIClientError('That name is already blocked', 'SUBDOMAIN_ALREADY_BLOCKED', 409)
    );
    const user = userEvent.setup();
    render(<BlockedNames blocked={BLOCKED} />);
    await user.type(screen.getByRole('textbox', { name: /^Name/ }), 'bigbank');
    await user.type(screen.getByRole('textbox', { name: /^Reason/ }), 'Again');
    await user.click(screen.getByRole('button', { name: 'Block name' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That name is already blocked');
  });

  it('says a name is blocked when no org held it, naming it as the server stored it', async () => {
    vi.mocked(apiClient.post).mockResolvedValue({
      blocked: { id: 'b-2', name: 'spare' },
      takenAway: null,
    });
    const user = userEvent.setup();
    render(<BlockedNames blocked={[]} />);
    await user.type(screen.getByRole('textbox', { name: /^Name/ }), ' Spare ');
    await user.type(screen.getByRole('textbox', { name: /^Reason/ }), 'Abuse');
    await user.click(screen.getByRole('button', { name: 'Block name' }));
    expect(await screen.findByRole('status')).toHaveTextContent('spare is blocked.');
  });

  it('shows a refused unblock above the list, naming the name', async () => {
    vi.mocked(apiClient.delete).mockRejectedValue(
      new APIClientError('That name is not blocked', 'SUBDOMAIN_NOT_BLOCKED', 404)
    );
    const user = userEvent.setup();
    render(<BlockedNames blocked={BLOCKED} />);
    await user.click(screen.getByRole('button', { name: 'Unblock' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Couldn\'t unblock "bigbank": That name is not blocked'
    );
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('names a blocker with no name as unnamed', () => {
    render(<BlockedNames blocked={[{ ...BLOCKED[0], blockedBy: { id: 'u-9', name: null } }]} />);
    expect(screen.getAllByRole('row')[1]).toHaveTextContent('Unnamed');
  });

  it('still says the name is blocked when the answer cannot be read', async () => {
    vi.mocked(apiClient.post).mockResolvedValue({ unexpected: true });
    const user = userEvent.setup();
    render(<BlockedNames blocked={[]} />);
    await user.type(screen.getByRole('textbox', { name: /^Name/ }), 'spare');
    await user.type(screen.getByRole('textbox', { name: /^Reason/ }), 'Abuse');
    await user.click(screen.getByRole('button', { name: 'Block name' }));
    expect(await screen.findByRole('status')).toHaveTextContent('spare is blocked.');
  });

  it('says it is unblocking while the request runs, and offers no second unblock', async () => {
    let finish: (value: unknown) => void = () => {};
    vi.mocked(apiClient.delete).mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const user = userEvent.setup();
    render(<BlockedNames blocked={BLOCKED} />);
    await user.click(screen.getByRole('button', { name: 'Unblock' }));
    expect(screen.getByRole('button', { name: 'Unblocking…' })).toBeDisabled();
    finish({});
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled());
  });

  it('unblocks a name, then refreshes', async () => {
    vi.mocked(apiClient.delete).mockResolvedValue({});
    const user = userEvent.setup();
    render(<BlockedNames blocked={BLOCKED} />);
    await user.click(screen.getByRole('button', { name: 'Unblock' }));
    expect(apiClient.delete).toHaveBeenCalledWith('/api/v1/admin/subdomains/blocked/bigbank');
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled());
  });
});
