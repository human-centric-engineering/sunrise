// @vitest-environment happy-dom

/**
 * Tests: EnterSupportButton — enter an org as support (§121 t-824)
 *
 * The click switches the session into the org, then loads the console there.
 * A refusal is shown as the route worded it; any other failure in the
 * catalogue's English-only words (#1450), which an app can reword.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/lib/api/client', () => ({
  apiClient: { post: vi.fn() },
  APIClientError: class APIClientError extends Error {},
}));

import { EnterSupportButton } from '@/components/admin/orgs/enter-support-button';
import { apiClient, APIClientError } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';

const assign = vi.fn();
const originalLocation = window.location;

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...originalLocation, assign },
  });
});

afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
});

describe('EnterSupportButton', () => {
  it('switches into the org and loads the console there', async () => {
    vi.mocked(apiClient.post).mockResolvedValue({});
    render(<EnterSupportButton orgId="org-1" orgName="Customer Ltd" />);

    await userEvent.click(screen.getByRole('button', { name: 'Enter Customer Ltd as support' }));

    expect(apiClient.post).toHaveBeenCalledWith(API.ORGS.SWITCH, { body: { orgId: 'org-1' } });
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/admin'));
  });

  it('shows a refusal as the route worded it, and can be tried again', async () => {
    vi.mocked(apiClient.post).mockRejectedValue(new APIClientError('The grant has ended'));
    render(<EnterSupportButton orgId="org-1" orgName="Customer Ltd" />);

    await userEvent.click(screen.getByRole('button'));

    expect(await screen.findByText('The grant has ended')).toBeInTheDocument();
    expect(screen.getByRole('button')).toBeEnabled();
    expect(assign).not.toHaveBeenCalled();
  });

  it('says it could not enter the organisation on any other failure', async () => {
    vi.mocked(apiClient.post).mockRejectedValue(new Error('network'));
    render(<EnterSupportButton orgId="org-1" orgName="Customer Ltd" />);

    await userEvent.click(screen.getByRole('button'));

    expect(await screen.findByText('Could not enter the organisation')).toBeInTheDocument();
  });
});
