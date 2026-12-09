// @vitest-environment happy-dom

/**
 * PublishDialog (§144 t-1223, design C3) — publishing the draft through
 * `POST /api/v1/admin/billing/price-book/[id]/publish`.
 *
 * @see components/admin/billing/price-book/publish-dialog.tsx
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import {
  PublishDialog,
  utcFromLocalInput,
  type PublishDialogProps,
} from '@/components/admin/billing/price-book/publish-dialog';
import { describeProblemPath } from '@/components/admin/billing/price-book/price-book-view';
import { apiClient, APIClientError } from '@/lib/api/client';
import { chargingView, fullContent } from '@/tests/helpers/price-book-fixtures';
import { translatorFor } from '@/tests/helpers/i18n';
import type { PriceBookT } from '@/components/admin/billing/price-book/price-book-view';

vi.mock('@/lib/api/client', () => ({
  apiClient: { post: vi.fn() },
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

const mockPush = vi.hoisted(() => vi.fn());
const mockRefresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, refresh: mockRefresh }),
}));

const DRAFT = 'cmdraft000000000000000001';
const PUBLISH_PATH = `/api/v1/admin/billing/price-book/${DRAFT}/publish`;
const t = translatorFor('englishOnly.staff.priceBook') as unknown as PriceBookT;

function renderDialog(overrides: Partial<PublishDialogProps> = {}) {
  const props: PublishDialogProps = {
    draftId: DRAFT,
    open: true,
    onOpenChange: vi.fn(),
    nextNumber: 6,
    base: { number: 5, effectiveFrom: '2026-10-01T00:00:00.000Z' },
    changes: ['Partner tier, markup: 20% becomes 22%'],
    describePath: (path) => describeProblemPath(path, fullContent(), chargingView(), t),
    ...overrides,
  };
  render(<PublishDialog {...props} />);
  return props;
}

const publishButton = () => screen.getByRole('button', { name: 'Publish version 6' });
const tick = () => screen.getByRole('checkbox', { name: /I have checked these prices/ });
const noteBox = () => screen.getByRole('textbox', { name: /Note/ });

describe('utcFromLocalInput', () => {
  it('reads a datetime-local value as UTC', () => {
    expect(utcFromLocalInput('2027-02-01T00:00')?.toISOString()).toBe('2027-02-01T00:00:00.000Z');
    expect(utcFromLocalInput('2027-12-31T23:59')?.toISOString()).toBe('2027-12-31T23:59:00.000Z');
  });

  it.each([
    '',
    '2027-02-01',
    '2027-02-01T00:00:00',
    '2027-02-01 00:00',
    '2027-13-01T00:00',
    '2027-01-01T25:00',
    'later',
  ])('returns null for %j', (value) => {
    expect(utcFromLocalInput(value)).toBeNull();
  });
});

describe('PublishDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('names the version it publishes and says it cannot be undone', () => {
    renderDialog();

    expect(
      screen.getByRole('heading', { name: 'Publish this price list as version 6?' })
    ).toBeInTheDocument();
    const warning = screen.getByRole('note');
    expect(warning).toHaveTextContent('This cannot be undone');
    expect(warning).toHaveTextContent('A published version can never be edited or deleted');
  });

  it('lists what changes from the version before', () => {
    renderDialog({ changes: ['Partner tier, markup: 20% becomes 22%', 'New: Pack Trial'] });

    expect(screen.getByText('What changes from version 5')).toBeInTheDocument();
    const items = within(screen.getByTestId('publish-changes')).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([
      'Partner tier, markup: 20% becomes 22%',
      'New: Pack Trial',
    ]);
  });

  it('says so when nothing differs from the version before', () => {
    renderDialog({ changes: [] });

    expect(screen.getByText('Nothing differs from the version before.')).toBeInTheDocument();
    expect(screen.queryByTestId('publish-changes')).not.toBeInTheDocument();
  });

  it('says every price is new for the first version', () => {
    renderDialog({ base: null, changes: null, nextNumber: 1 });

    expect(
      screen.getByText('This is the first version: every price in it is new.')
    ).toBeInTheDocument();
    expect(screen.queryByTestId('publish-changes')).not.toBeInTheDocument();
    expect(screen.getByText(/Until it takes effect, AI use cannot be charged/)).toBeInTheDocument();
  });

  it('says the date it must be after, in UTC', () => {
    renderDialog();

    expect(screen.getByText(/after version 5 starts on 1 October 2026/)).toBeInTheDocument();
  });

  it('keeps the publish button off until the tick box is ticked', async () => {
    const user = userEvent.setup();
    renderDialog();

    expect(tick()).not.toBeChecked();
    expect(publishButton()).toBeDisabled();

    await user.click(tick());
    expect(publishButton()).toBeEnabled();

    await user.click(tick());
    expect(publishButton()).toBeDisabled();
  });

  it('sends nothing when the disabled publish button is pressed', async () => {
    const user = userEvent.setup();
    renderDialog();
    await user.type(noteBox(), 'A note');

    await user.click(publishButton());

    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('publishes now with the note alone, then opens the published version', async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.post).mockResolvedValue({ id: 'cmver000000000000000000006' });
    const props = renderDialog();

    await user.type(noteBox(), '  Raised the partner markup  ');
    await user.click(tick());
    await user.click(publishButton());

    expect(apiClient.post).toHaveBeenCalledTimes(1);
    const [path, options] = vi.mocked(apiClient.post).mock.calls[0];
    expect(path).toBe(PUBLISH_PATH);
    // The note is trimmed, and "Now" sends no date at all.
    expect(options).toEqual({ body: { note: 'Raised the partner markup' } });
    expect(options?.body).not.toHaveProperty('effectiveFrom');
    expect(mockPush).toHaveBeenCalledWith('/admin/billing/price-book/cmver000000000000000000006');
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
  });

  it('publishes later at the chosen UTC moment', async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.post).mockResolvedValue({ id: 'v6' });
    renderDialog();

    const at = screen.getByLabelText('Takes effect on (UTC)');
    // Off until "Later" is chosen.
    expect(at).toBeDisabled();
    await user.click(screen.getByRole('radio', { name: 'Later, on' }));
    expect(at).toBeEnabled();
    fireEvent.change(at, { target: { value: '2027-02-01T00:00' } });
    await user.type(noteBox(), 'New year prices');
    await user.click(tick());
    await user.click(publishButton());

    expect(apiClient.post).toHaveBeenCalledWith(PUBLISH_PATH, {
      body: { note: 'New year prices', effectiveFrom: '2027-02-01T00:00:00.000Z' },
    });
    expect(mockPush).toHaveBeenCalledWith('/admin/billing/price-book/v6');
  });

  it('sends no date after going back from Later to Now', async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.post).mockResolvedValue({ id: 'v6' });
    renderDialog();

    await user.click(screen.getByRole('radio', { name: 'Later, on' }));
    fireEvent.change(screen.getByLabelText('Takes effect on (UTC)'), {
      target: { value: '2027-02-01T00:00' },
    });
    await user.click(screen.getByRole('radio', { name: 'Now' }));
    await user.type(noteBox(), 'Back to now');
    await user.click(tick());
    await user.click(publishButton());

    expect(apiClient.post).toHaveBeenCalledWith(PUBLISH_PATH, { body: { note: 'Back to now' } });
  });

  it('blocks an empty note without a request and says why', async () => {
    const user = userEvent.setup();
    renderDialog();

    await user.type(noteBox(), '   ');
    await user.click(tick());
    await user.click(publishButton());

    expect(apiClient.post).not.toHaveBeenCalled();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Enter a note: what changed and why.'
    );
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('blocks Later with no date without a request', async () => {
    const user = userEvent.setup();
    renderDialog();

    await user.click(screen.getByRole('radio', { name: 'Later, on' }));
    await user.type(noteBox(), 'A note');
    await user.click(tick());
    await user.click(publishButton());

    expect(apiClient.post).not.toHaveBeenCalled();
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose when it takes effect.');
  });

  it('names the field a server refusal is about, beside the button', async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.post).mockRejectedValue(
      new APIClientError('Validation failed', 'VALIDATION_ERROR', 400, {
        errors: [{ path: 'effectiveFrom', message: 'Must be after version 5 starts' }],
      })
    );
    const props = renderDialog();

    await user.type(noteBox(), 'A note');
    await user.click(tick());
    await user.click(publishButton());

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Takes effect: Must be after version 5 starts');
    // The dialog stays open, so the refusal is read where it was made.
    expect(props.onOpenChange).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('names a content field when the publish check refuses the draft', async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.post).mockRejectedValue(
      new APIClientError('Validation failed', 'VALIDATION_ERROR', 400, {
        errors: [{ path: 'content.packs.0.priceLookupKey', message: 'Needs a lookup key' }],
      })
    );
    renderDialog();

    await user.type(noteBox(), 'A note');
    await user.click(tick());
    await user.click(publishButton());

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Pack Starter, Price reference at the payment provider: Needs a lookup key'
    );
  });

  it('says the publish failed when the server gave no reason', async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.post).mockRejectedValue(new Error('network down'));
    renderDialog();

    await user.type(noteBox(), 'A note');
    await user.click(tick());
    await user.click(publishButton());

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The draft could not be published. Try again.'
    );
  });

  it('shows publishing and stops a second press while the request is out', async () => {
    const user = userEvent.setup();
    let finish: (value: { id: string }) => void = () => {};
    vi.mocked(apiClient.post).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    renderDialog();

    await user.type(noteBox(), 'A note');
    await user.click(tick());
    await user.click(publishButton());

    const busy = await screen.findByRole('button', { name: 'Publishing…' });
    expect(busy).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Go back to the draft' })).toBeDisabled();
    await user.click(busy);
    expect(apiClient.post).toHaveBeenCalledTimes(1);

    finish({ id: 'v6' });
    await vi.waitFor(() => expect(mockPush).toHaveBeenCalled());
  });

  it('closes without a request when going back to the draft', async () => {
    const user = userEvent.setup();
    const props = renderDialog();

    await user.click(screen.getByRole('button', { name: 'Go back to the draft' }));

    expect(props.onOpenChange).toHaveBeenCalledWith(false);
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('limits a note to the route’s 2000 characters', () => {
    renderDialog();

    expect(noteBox()).toHaveAttribute('maxlength', '2000');
  });
});

describe('PublishDialog when the version before could not be read', () => {
  it('keeps its number and says what changes is not listed, never "first version"', () => {
    renderDialog({ changes: null });

    expect(screen.getByText('What changes from version 5')).toBeInTheDocument();
    expect(screen.getByText(/The version before could not be read/)).toBeInTheDocument();
    expect(screen.queryByText(/This is the first version/)).not.toBeInTheDocument();
  });
});
