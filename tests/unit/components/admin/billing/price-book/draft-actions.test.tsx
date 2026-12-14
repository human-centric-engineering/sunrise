// @vitest-environment happy-dom

/**
 * StartDraftButton and DeleteDraftButton (§144 t-1223, design C1).
 *
 * Start posts to the list route and opens the editor on the new draft; it is
 * off, saying why, while a draft exists. Delete asks first, then deletes and
 * refreshes. A refusal shows through SaveError (role=alert) beside the button.
 *
 * @see components/admin/billing/price-book/draft-actions.tsx
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import {
  DeleteDraftButton,
  StartDraftButton,
} from '@/components/admin/billing/price-book/draft-actions';
import { apiClient, APIClientError } from '@/lib/api/client';

vi.mock('@/lib/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/client')>()),
  apiClient: { post: vi.fn(), delete: vi.fn() },
}));

const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push, refresh: nav.refresh }),
}));

describe('StartDraftButton', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('posts to the list route and opens the editor on the draft it made', async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.post).mockResolvedValue({ id: 'draft-9' });
    render(<StartDraftButton draftExists={false} mayChange />);

    await user.click(screen.getByRole('button', { name: 'Start a draft' }));

    expect(apiClient.post).toHaveBeenCalledWith('/api/v1/admin/billing/price-book');
    await waitFor(() => expect(nav.push).toHaveBeenCalledWith('/admin/billing/price-book/draft-9'));
  });

  it('is off while a draft exists, and says only one at a time', async () => {
    const user = userEvent.setup();
    render(<StartDraftButton draftExists mayChange />);

    const button = screen.getByRole('button', { name: 'Start a draft' });
    expect(button).toBeDisabled();
    expect(screen.getByText('There is already a draft. Only one at a time.')).toBeInTheDocument();

    await user.click(button);
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('is on, with no note, when there is no draft', () => {
    render(<StartDraftButton draftExists={false} mayChange />);

    expect(screen.getByRole('button', { name: 'Start a draft' })).toBeEnabled();
    expect(screen.queryByText(/Only one at a time/)).not.toBeInTheDocument();
  });

  it('is off for a viewer who may not change prices, without the one-draft note', () => {
    render(<StartDraftButton draftExists={false} mayChange={false} />);

    expect(screen.getByRole('button', { name: 'Start a draft' })).toBeDisabled();
    expect(screen.queryByText(/Only one at a time/)).not.toBeInTheDocument();
  });

  it('shows "Starting…" and stays off while the request is out, so it cannot be sent twice', async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.post).mockReturnValue(new Promise(() => {}));
    render(<StartDraftButton draftExists={false} mayChange />);

    await user.click(screen.getByRole('button', { name: 'Start a draft' }));

    const pending = await screen.findByRole('button', { name: 'Starting…' });
    expect(pending).toBeDisabled();
    expect(apiClient.post).toHaveBeenCalledTimes(1);
  });

  it('shows the server refusal beside the button, stays on the page, and lets it be tried again', async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.post).mockRejectedValue(
      new APIClientError('There is already a draft', 'CONFLICT', 409)
    );
    render(<StartDraftButton draftExists={false} mayChange />);

    await user.click(screen.getByRole('button', { name: 'Start a draft' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('There is already a draft');
    expect(nav.push).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Start a draft' })).toBeEnabled();
  });

  it('clears the last refusal when it is tried again', async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.post)
      .mockRejectedValueOnce(new APIClientError('Try later', 'INTERNAL_ERROR', 500))
      .mockResolvedValueOnce({ id: 'draft-2' });
    render(<StartDraftButton draftExists={false} mayChange />);

    await user.click(screen.getByRole('button', { name: 'Start a draft' }));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Start a draft' }));

    await waitFor(() => expect(nav.push).toHaveBeenCalledWith('/admin/billing/price-book/draft-2'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('DeleteDraftButton', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const open = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole('button', { name: 'Delete the draft' }));
    return screen.findByRole('alertdialog');
  };

  it('asks first, and deletes nothing until the dialog is confirmed', async () => {
    const user = userEvent.setup();
    render(<DeleteDraftButton draftId="draft-1" mayChange />);

    const dialog = await open(user);

    expect(within(dialog).getByText('Delete the draft?')).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        'Every change in it is lost. The published versions are not touched.'
      )
    ).toBeInTheDocument();
    expect(apiClient.delete).not.toHaveBeenCalled();
  });

  it('deletes that draft by its id and refreshes the page when confirmed', async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.delete).mockResolvedValue(undefined);
    render(<DeleteDraftButton draftId="draft-1" mayChange />);

    const dialog = await open(user);
    await user.click(within(dialog).getByRole('button', { name: 'Delete the draft' }));

    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1));
    expect(apiClient.delete).toHaveBeenCalledWith('/api/v1/admin/billing/price-book/draft-1');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  });

  it('keeps the draft when "Keep the draft" is chosen', async () => {
    const user = userEvent.setup();
    render(<DeleteDraftButton draftId="draft-1" mayChange />);

    const dialog = await open(user);
    await user.click(within(dialog).getByRole('button', { name: 'Keep the draft' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(apiClient.delete).not.toHaveBeenCalled();
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it('shows a refusal inside the dialog, which stays open, and does not refresh', async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.delete).mockRejectedValue(
      new APIClientError('Only a draft can be deleted', 'CONFLICT', 409)
    );
    render(<DeleteDraftButton draftId="draft-1" mayChange />);

    const dialog = await open(user);
    await user.click(within(dialog).getByRole('button', { name: 'Delete the draft' }));

    const alert = await within(await screen.findByRole('alertdialog')).findByRole('alert');
    expect(alert).toHaveTextContent('Only a draft can be deleted');
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it('is off for a viewer who may not change prices, and opens no dialog', async () => {
    const user = userEvent.setup();
    render(<DeleteDraftButton draftId="draft-1" mayChange={false} />);

    const button = screen.getByRole('button', { name: 'Delete the draft' });
    expect(button).toBeDisabled();
    await user.click(button);

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(apiClient.delete).not.toHaveBeenCalled();
  });
});
