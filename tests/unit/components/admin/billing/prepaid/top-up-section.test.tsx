// @vitest-environment happy-dom

/**
 * PrepaidTopUpSection (§144 t-1219, design A1 §3, A2, A3).
 *
 * Pinned: one box per state the server reports; controls only when the server
 * says this viewer may change top-up (everyone else sees the same boxes
 * read-only); the terms fetched again whenever a setting changes and shown
 * exactly as sent; Agree held until terms are shown and the box is ticked;
 * the save sending decimal strings with the digest of the terms on screen;
 * a `terms_changed` refusal showing the new terms and asking again.
 *
 * @see components/admin/billing/prepaid/top-up-section.tsx
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/lib/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/client')>()),
  apiClient: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

import { PrepaidTopUpSection } from '@/components/admin/billing/prepaid/top-up-section';
import type { TopUpJson } from '@/components/admin/billing/prepaid/types';
import { APIClientError, apiClient } from '@/lib/api/client';
import { UNIT_MEASURE, credits, makeTopUp, makeTopUpOn } from '@/tests/helpers/prepaid-billing';

const ORG = 'org-1';
const URL = '/api/v1/orgs/org-1/billing/top-up';
const CONSENT = {
  id: 'cons1',
  agreedAt: '2026-11-01T10:00:00.000Z',
  userId: 'u1',
  text: 'First paragraph of the agreed terms.\n\nSecond paragraph.',
  locale: 'en',
};

function renderSection(topUp: TopUpJson | null, extra: { buyHref?: string } = {}) {
  return render(
    <PrepaidTopUpSection
      orgId={ORG}
      orgName="Acme"
      topUp={topUp}
      measure={UNIT_MEASURE}
      termsDelayMs={0}
      {...extra}
    />
  );
}

const threshold = () => screen.getByRole('textbox', { name: /When the balance falls below/ });
const maximum = () => screen.getByRole('textbox', { name: /At most each month/ });

/** The terms the server would send for the settings in the request's query. */
function termsFor(path: string, text?: string): TopUpJson {
  const query = new URLSearchParams(path.split('?')[1] ?? '');
  return makeTopUp({
    terms: {
      text:
        text ??
        `Terms: below ${query.get('thresholdMicros')}, max ${query.get('monthlyMaximumMinor')}.\n\nSecond paragraph.`,
      locale: 'en',
      digest: `digest-${query.get('thresholdMicros')}-${query.get('monthlyMaximumMinor')}`,
      packKey: query.get('packKey') ?? '',
      packLabel: 'Starter',
      currency: 'gbp',
      priceMinor: '1000',
      taxInclusive: false,
      maximumIncludesTax: true,
    },
  });
}

/** Types the threshold and the maximum, and waits for the terms of exactly those. */
async function fillSettings(below = '20', most = '50') {
  await userEvent.type(threshold(), below);
  await userEvent.type(maximum(), most);
}

describe('PrepaidTopUpSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
  });

  it('renders by itself from props, with no request on mount', () => {
    renderSection(makeTopUpOn());

    expect(screen.getByTestId('prepaid-top-up')).toBeInTheDocument();
    expect(apiClient.get).not.toHaveBeenCalled();
    expect(apiClient.put).not.toHaveBeenCalled();
    expect(apiClient.delete).not.toHaveBeenCalled();
  });

  it('says it could not be loaded when there is no view', () => {
    renderSection(null);

    expect(screen.getByRole('alert')).toHaveTextContent('could not be loaded');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  describe('the state box', () => {
    const inFlight = {
      paymentId: 'p1',
      status: 'PENDING' as const,
      createdAt: '2026-12-01T10:00:00.000Z',
    };
    const on = makeTopUpOn();

    it.each<[string, TopUpJson, RegExp]>([
      ['off', makeTopUp(), /buys a pack for you when the balance runs low/],
      ['on', on, /^When the balance falls below 20 credits, the Starter pack is bought for you\.$/],
      [
        'in_flight',
        makeTopUpOn({ state: 'in_flight', inFlight }),
        /A top-up was sent on Dec 1, 2026\. The balance rises once the payment is confirmed\./,
      ],
      [
        'needs_customer',
        makeTopUpOn({
          state: 'needs_customer',
          inFlight: { ...inFlight, status: 'NEEDS_CUSTOMER' },
        }),
        /confirm a top-up of £10\.00\. The organisation's owners were emailed a link on Dec 1, 2026/,
      ],
      ['card_needed', makeTopUpOn({ state: 'card_needed' }), /no card is saved for it yet/],
      [
        'paused',
        makeTopUpOn({
          state: 'paused',
          settings: { ...on.settings, pausedAt: '2026-12-03T08:00:00.000Z' },
        }),
        /A top-up was declined on Dec 3, 2026, so nothing more is charged/,
      ],
      [
        'at_maximum',
        makeTopUpOn({
          state: 'at_maximum',
          month: { ...on.month, chargedMinor: '5000', maximumMinor: '5000' },
        }),
        /£50\.00 of this month's £50\.00 has been charged/,
      ],
      [
        'unavailable',
        makeTopUp({ available: false, unavailable: { reason: 'x', message: 'Not here' } }),
        /Automatic top-up cannot be offered at the moment\. You can still buy a pack\./,
      ],
    ])('says what the %s state means', (_state, view, words) => {
      renderSection(view);

      expect(screen.getByTestId('top-up-state')).toHaveTextContent(words);
    });

    it('offers a way to buy a pack when a card is needed, to a viewer who may change top-up', () => {
      renderSection(makeTopUpOn({ state: 'card_needed' }), { buyHref: '#buy' });

      expect(screen.getByRole('link', { name: 'Buy a pack' })).toHaveAttribute('href', '#buy');
    });

    it('offers no way to buy to a viewer the server says may not change top-up', () => {
      renderSection(makeTopUpOn({ state: 'paused', mayChange: false }), { buyHref: '#buy' });

      expect(screen.queryByRole('link', { name: 'Buy a pack' })).not.toBeInTheDocument();
    });
  });

  describe('who gets controls', () => {
    it('gives a viewer who may change top-up Change settings and Turn off while it is on', () => {
      renderSection(makeTopUpOn());

      expect(screen.getByRole('button', { name: 'Change settings' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Turn off' })).toBeEnabled();
    });

    it('gives them Turn on while it is off', () => {
      renderSection(makeTopUp());

      expect(screen.getByRole('button', { name: 'Turn on automatic top-up' })).toBeEnabled();
    });

    it.each<[string, TopUpJson]>([
      ['off', makeTopUp({ mayChange: false })],
      ['on', makeTopUpOn({ mayChange: false, consent: CONSENT, agreedBy: 'Ada Owner' })],
      ['paused', makeTopUpOn({ mayChange: false, state: 'paused' })],
    ])(
      'shows a viewer the server says may not change it the same boxes with no controls (%s)',
      (_state, view) => {
        renderSection(view);

        expect(screen.getByTestId('top-up-state')).toBeInTheDocument();
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
        expect(
          screen.queryByRole('textbox', { name: /When the balance falls below/ })
        ).not.toBeInTheDocument();
      }
    );

    it('lets an owner turn top-up off, but not change it, while it is on and cannot be offered', () => {
      renderSection(
        makeTopUpOn({
          available: false,
          unavailable: { reason: 'x', message: 'Not here' },
        })
      );

      expect(screen.getByRole('button', { name: 'Turn off' })).toBeEnabled();
      expect(screen.queryByRole('button', { name: 'Change settings' })).not.toBeInTheDocument();
    });

    it('gives a viewer who may not change top-up no Turn off, whatever its state', () => {
      renderSection(makeTopUpOn({ available: false, mayChange: false }));

      expect(screen.queryByRole('button', { name: 'Turn off' })).not.toBeInTheDocument();
    });

    it('shows no controls when top-up is not available, even to a viewer who may change it', () => {
      renderSection(makeTopUp({ available: false, mayChange: true }));

      expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });
  });

  describe('what is on while it is on', () => {
    it('shows the settings, the month so far as a bar, and who agreed and when', () => {
      renderSection(makeTopUpOn({ consent: CONSENT, agreedBy: 'Ada Owner' }));

      expect(screen.getByText('20 credits', { selector: 'dd' })).toBeInTheDocument();
      expect(screen.getByText('Starter, 100 credits for £10.00 plus tax')).toBeInTheDocument();
      expect(screen.getByText('£50.00, including tax')).toBeInTheDocument();
      expect(screen.getByText('This month: £25.00 of £50.00 charged.')).toBeInTheDocument();
      expect(
        screen.getByRole('img', { name: "50 percent of this month's maximum used" })
      ).toBeInTheDocument();
      expect(screen.getByText('Ada Owner agreed to the terms on Nov 1, 2026.')).toBeInTheDocument();
    });

    it('discloses the agreed terms word for word', () => {
      renderSection(makeTopUpOn({ consent: CONSENT, agreedBy: 'Ada Owner' }));

      expect(screen.getByTestId('top-up-agreed-terms').textContent).toBe(CONSENT.text);
    });

    it('says only when the terms were agreed when the server names no one', () => {
      renderSection(makeTopUpOn({ consent: CONSENT, agreedBy: null }));

      expect(screen.getByText('The terms were agreed on Nov 1, 2026.')).toBeInTheDocument();
      expect(screen.queryByText(/agreed to the terms on/)).not.toBeInTheDocument();
    });

    it('caps the month’s bar at 100 percent when more than the maximum was charged', () => {
      const view = makeTopUpOn();
      renderSection({ ...view, month: { ...view.month, chargedMinor: '9000' } });

      expect(
        screen.getByRole('img', { name: "100 percent of this month's maximum used" })
      ).toBeInTheDocument();
    });

    it('draws no bar when there is no monthly maximum', () => {
      const view = makeTopUpOn();
      renderSection({ ...view, month: { ...view.month, maximumMinor: null } });

      expect(screen.queryByRole('img')).not.toBeInTheDocument();
    });
  });

  describe('turning it on', () => {
    it('fetches the terms for the settings typed, and shows their text exactly as sent', async () => {
      vi.mocked(apiClient.get).mockImplementation(async (path: string) => termsFor(path));
      renderSection(makeTopUp());

      await userEvent.click(screen.getByRole('button', { name: 'Turn on automatic top-up' }));
      expect(screen.getByText('Fill in the three settings to see the terms.')).toBeInTheDocument();
      expect(apiClient.get).not.toHaveBeenCalled();
      await fillSettings('20', '50');

      await waitFor(() =>
        expect(screen.getByTestId('top-up-terms').textContent).toBe(
          'Terms: below 20000000, max 5000.\n\nSecond paragraph.'
        )
      );
      expect(apiClient.get).toHaveBeenLastCalledWith(
        `${URL}?thresholdMicros=20000000&packKey=starter&monthlyMaximumMinor=5000`
      );
    });

    it('fetches the terms again when a setting changes, and never shows the old ones for the new settings', async () => {
      vi.mocked(apiClient.get).mockImplementation(async (path: string) => termsFor(path));
      renderSection(makeTopUp());
      await userEvent.click(screen.getByRole('button', { name: 'Turn on automatic top-up' }));
      await fillSettings('20', '50');
      await waitFor(() => expect(screen.getByTestId('top-up-terms')).toHaveTextContent('max 5000'));

      await userEvent.selectOptions(screen.getByRole('combobox', { name: /We buy/ }), 'pro');

      await waitFor(() =>
        expect(apiClient.get).toHaveBeenLastCalledWith(
          `${URL}?thresholdMicros=20000000&packKey=pro&monthlyMaximumMinor=5000`
        )
      );
      // Changing a setting also withdraws the agreement.
      expect(screen.getByRole('checkbox')).not.toBeChecked();
    });

    it('keeps the terms shown when a setting is typed another way but reads the same', async () => {
      vi.mocked(apiClient.get).mockImplementation(async (path: string) => termsFor(path));
      renderSection(makeTopUp());
      await userEvent.click(screen.getByRole('button', { name: 'Turn on automatic top-up' }));
      await fillSettings('20', '50');
      await waitFor(() => expect(screen.getByTestId('top-up-terms')).toHaveTextContent('max 5000'));
      const asked = vi.mocked(apiClient.get).mock.calls.length;

      fireEvent.change(screen.getByRole('textbox', { name: /At most each month/ }), {
        target: { value: '50.00' },
      });

      expect(screen.getByTestId('top-up-terms')).toHaveTextContent('max 5000');
      expect(screen.getByRole('checkbox')).toBeEnabled();
      expect(vi.mocked(apiClient.get).mock.calls.length).toBe(asked);
    });

    it('holds Agree until terms are shown and the box is ticked', async () => {
      vi.mocked(apiClient.get).mockImplementation(async (path: string) => termsFor(path));
      renderSection(makeTopUp());
      await userEvent.click(screen.getByRole('button', { name: 'Turn on automatic top-up' }));

      expect(screen.getByRole('checkbox')).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Agree and turn on' })).toBeDisabled();

      await fillSettings();
      await waitFor(() => expect(screen.getByRole('checkbox')).toBeEnabled());
      expect(screen.getByRole('button', { name: 'Agree and turn on' })).toBeDisabled();

      await userEvent.click(screen.getByRole('checkbox'));
      expect(screen.getByRole('button', { name: 'Agree and turn on' })).toBeEnabled();
      expect(screen.getByText('I agree to these terms on behalf of Acme')).toBeInTheDocument();
    });

    it('sends the settings as decimal strings with the digest of the terms on screen, then shows the view it is given', async () => {
      vi.mocked(apiClient.get).mockImplementation(async (path: string) => termsFor(path));
      vi.mocked(apiClient.put).mockResolvedValue(makeTopUpOn({ consent: CONSENT }));
      renderSection(makeTopUp());
      await userEvent.click(screen.getByRole('button', { name: 'Turn on automatic top-up' }));
      await fillSettings('20', '50');
      await waitFor(() => expect(screen.getByRole('checkbox')).toBeEnabled());
      await userEvent.click(screen.getByRole('checkbox'));

      await userEvent.click(screen.getByRole('button', { name: 'Agree and turn on' }));

      expect(apiClient.put).toHaveBeenCalledOnce();
      expect(apiClient.put).toHaveBeenCalledWith(URL, {
        body: {
          thresholdMicros: '20000000',
          packKey: 'starter',
          monthlyMaximumMinor: '5000',
          termsDigest: 'digest-20000000-5000',
        },
      });
      expect(await screen.findByTestId('top-up-state')).toHaveTextContent(
        'When the balance falls below 20 credits, the Starter pack is bought for you.'
      );
      expect(
        screen.queryByRole('textbox', { name: /When the balance falls below/ })
      ).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Change settings' })).toBeInTheDocument();
    });

    it('blocks Save, saying which setting is not an amount, and sends nothing', async () => {
      renderSection(makeTopUp());
      await userEvent.click(screen.getByRole('button', { name: 'Turn on automatic top-up' }));
      await userEvent.type(threshold(), 'abc');

      // Agree is held, so the guard is reached the way Enter in a field reaches it.
      fireEvent.submit(threshold().closest('form') as HTMLFormElement);

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Enter an amount above zero.');
      expect(alert).toHaveTextContent('Enter an amount of money above zero.');
      expect(apiClient.put).not.toHaveBeenCalled();
      expect(apiClient.get).not.toHaveBeenCalled();
    });

    it('says the terms are not shown yet when Save is pressed before they arrive', async () => {
      vi.mocked(apiClient.get).mockReturnValue(new Promise(() => {}));
      renderSection(makeTopUp());
      await userEvent.click(screen.getByRole('button', { name: 'Turn on automatic top-up' }));
      await fillSettings();

      fireEvent.submit(threshold().closest('form') as HTMLFormElement);

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'The terms for these settings are not shown yet'
      );
      expect(apiClient.put).not.toHaveBeenCalled();
    });

    it('asks for the box to be ticked when Save is pressed with terms shown but not agreed', async () => {
      vi.mocked(apiClient.get).mockImplementation(async (path: string) => termsFor(path));
      renderSection(makeTopUp());
      await userEvent.click(screen.getByRole('button', { name: 'Turn on automatic top-up' }));
      await fillSettings();
      await waitFor(() => expect(screen.getByRole('checkbox')).toBeEnabled());

      fireEvent.submit(threshold().closest('form') as HTMLFormElement);

      expect(await screen.findByRole('alert')).toBeInTheDocument();
      expect(apiClient.put).not.toHaveBeenCalled();
    });

    it('shows the server’s refusal beside Save, and keeps the form open', async () => {
      vi.mocked(apiClient.get).mockImplementation(async (path: string) => termsFor(path));
      vi.mocked(apiClient.put).mockRejectedValue(
        new APIClientError('That pack is not on sale', 'VALIDATION_ERROR', 400)
      );
      renderSection(makeTopUp());
      await userEvent.click(screen.getByRole('button', { name: 'Turn on automatic top-up' }));
      await fillSettings();
      await waitFor(() => expect(screen.getByRole('checkbox')).toBeEnabled());
      await userEvent.click(screen.getByRole('checkbox'));

      await userEvent.click(screen.getByRole('button', { name: 'Agree and turn on' }));

      expect(await screen.findByRole('alert')).toHaveTextContent('That pack is not on sale');
      expect(threshold()).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Agree and turn on' })).toBeInTheDocument();
    });

    it('says why when the terms could not be fetched, and holds Agree', async () => {
      vi.mocked(apiClient.get).mockRejectedValue(new Error('The price list is not published'));
      renderSection(makeTopUp());
      await userEvent.click(screen.getByRole('button', { name: 'Turn on automatic top-up' }));

      await fillSettings();

      expect(await screen.findByText('The price list is not published')).toHaveAttribute(
        'role',
        'alert'
      );
      expect(screen.getByRole('checkbox')).toBeDisabled();
    });

    it('says why when the server sends no terms and a reason instead', async () => {
      vi.mocked(apiClient.get).mockResolvedValue(
        makeTopUp({ termsUnavailable: { reason: 'no_price_book', message: 'No price list yet' } })
      );
      renderSection(makeTopUp());
      await userEvent.click(screen.getByRole('button', { name: 'Turn on automatic top-up' }));

      await fillSettings();

      expect(await screen.findByText('No price list yet')).toBeInTheDocument();
      expect(screen.queryByTestId('top-up-terms')).not.toBeInTheDocument();
    });

    it('closes the form on Cancel without a request', async () => {
      renderSection(makeTopUp());
      await userEvent.click(screen.getByRole('button', { name: 'Turn on automatic top-up' }));

      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

      expect(
        screen.queryByRole('textbox', { name: /When the balance falls below/ })
      ).not.toBeInTheDocument();
      expect(apiClient.put).not.toHaveBeenCalled();
    });
  });

  describe('a refusal because the terms changed', () => {
    it('fetches and shows the new terms, withdraws the agreement and says so', async () => {
      let current = 'Old terms.';
      vi.mocked(apiClient.get).mockImplementation(async (path: string) => termsFor(path, current));
      vi.mocked(apiClient.put).mockRejectedValue(
        new APIClientError('The terms changed', 'CONFLICT', 409, { reason: 'terms_changed' })
      );
      renderSection(makeTopUpOn());
      await userEvent.click(screen.getByRole('button', { name: 'Change settings' }));
      await userEvent.clear(threshold());
      await userEvent.type(threshold(), '30');
      await waitFor(() =>
        expect(screen.getByTestId('top-up-terms')).toHaveTextContent('Old terms.')
      );
      await userEvent.click(screen.getByRole('checkbox'));
      current = 'New terms.';

      await userEvent.click(screen.getByRole('button', { name: 'Agree and save' }));

      await waitFor(() =>
        expect(screen.getByTestId('top-up-terms').textContent).toBe('New terms.')
      );
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'The terms changed while this page was open. Read the new terms above, then agree again.'
      );
      expect(screen.getByRole('checkbox')).not.toBeChecked();
      expect(screen.getByRole('button', { name: 'Agree and save' })).toBeDisabled();
      expect(apiClient.put).toHaveBeenCalledOnce();
    });
  });

  describe('changing it while on', () => {
    it('offers Agree and save, not turn on, and sends the digest', async () => {
      vi.mocked(apiClient.get).mockImplementation(async (path: string) => termsFor(path));
      vi.mocked(apiClient.put).mockResolvedValue(makeTopUpOn());
      renderSection(makeTopUpOn());
      await userEvent.click(screen.getByRole('button', { name: 'Change settings' }));

      // Opens on the settings in force.
      expect(threshold()).toHaveValue('20');
      expect(maximum()).toHaveValue('50');
      await waitFor(() => expect(screen.getByRole('checkbox')).toBeEnabled());
      await userEvent.click(screen.getByRole('checkbox'));
      await userEvent.click(screen.getByRole('button', { name: 'Agree and save' }));

      expect(apiClient.put).toHaveBeenCalledWith(URL, {
        body: {
          thresholdMicros: '20000000',
          packKey: 'starter',
          monthlyMaximumMinor: '5000',
          termsDigest: 'digest-20000000-5000',
        },
      });
    });
  });

  describe('turning it off', () => {
    it('sends DELETE and shows the view it answers with', async () => {
      vi.mocked(apiClient.delete).mockResolvedValue(makeTopUp());
      renderSection(makeTopUpOn());

      await userEvent.click(screen.getByRole('button', { name: 'Turn off' }));

      expect(apiClient.delete).toHaveBeenCalledWith(URL);
      expect(await screen.findByRole('button', { name: 'Turn on automatic top-up' })).toBeEnabled();
      expect(screen.getByTestId('top-up-state')).toHaveTextContent(
        'buys a pack for you when the balance runs low'
      );
      expect(screen.queryByRole('button', { name: 'Turn off' })).not.toBeInTheDocument();
    });

    it('sends DELETE even while top-up cannot be offered', async () => {
      vi.mocked(apiClient.delete).mockResolvedValue(makeTopUp({ available: false }));
      renderSection(makeTopUpOn({ available: false }));

      await userEvent.click(screen.getByRole('button', { name: 'Turn off' }));

      expect(apiClient.delete).toHaveBeenCalledWith(URL);
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Turn off' })).not.toBeInTheDocument()
      );
    });

    it('shows a failure beside the controls and stays on', async () => {
      vi.mocked(apiClient.delete).mockRejectedValue(
        new APIClientError('Could not turn it off', 'INTERNAL_ERROR', 500)
      );
      renderSection(makeTopUpOn());

      await userEvent.click(screen.getByRole('button', { name: 'Turn off' }));

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Could not turn it off');
      expect(
        within(screen.getByTestId('prepaid-top-up')).getByRole('button', { name: 'Turn off' })
      ).toBeEnabled();
    });
  });

  it('keeps the threshold in the amounts the server sent when the unit is micros-precise', () => {
    const view = makeTopUpOn();
    renderSection({ ...view, settings: { ...view.settings, thresholdMicros: credits(1.25) } });

    expect(screen.getByTestId('top-up-state')).toHaveTextContent('falls below 1.25 credits');
  });
});

describe('PrepaidTopUpSection: a viewer the server says may not buy (t-1228)', () => {
  // The section reads only the server's `mayChange`: the same view under
  // Sunrise's rule and under an app's own answer to who may buy.
  const IN_FLIGHT: TopUpJson['inFlight'] = {
    paymentId: 'pay-1',
    status: 'NEEDS_CUSTOMER',
    createdAt: '2026-12-02T10:00:00.000Z',
  };
  const told =
    /owner|buy a pack|you can still|turn it on|raise the maximum|you agreed|agree to|choose/i;

  it.each<[string, TopUpJson]>([
    ['off', makeTopUp({ mayChange: false })],
    ['on', makeTopUpOn({ mayChange: false })],
    ['in_flight', makeTopUpOn({ mayChange: false, state: 'in_flight', inFlight: IN_FLIGHT })],
    [
      'needs_customer',
      makeTopUpOn({ mayChange: false, state: 'needs_customer', inFlight: IN_FLIGHT }),
    ],
    ['card_needed', makeTopUpOn({ mayChange: false, state: 'card_needed' })],
    ['paused', makeTopUpOn({ mayChange: false, state: 'paused' })],
    ['at_maximum', makeTopUpOn({ mayChange: false, state: 'at_maximum' })],
    [
      'unavailable',
      makeTopUp({ mayChange: false, available: false, unavailable: { reason: 'x', message: 'x' } }),
    ],
  ])('reads %s with nothing telling them to buy, agree or raise, and no owner', (_state, view) => {
    renderSection(view, { buyHref: '#buy' });

    const state = screen.getByTestId('top-up-state');
    expect(state.textContent).not.toMatch(told);
    expect(screen.queryByRole('link', { name: 'Buy a pack' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('words each state for them: what happened, and that a purchase starts it again', () => {
    const cases: [TopUpJson, string][] = [
      [
        makeTopUpOn({ mayChange: false, state: 'card_needed' }),
        'Automatic top-up was agreed, but no card is saved for it yet. It starts once a pack is bought.',
      ],
      [
        makeTopUp({ mayChange: false, available: false }),
        'Automatic top-up cannot be offered at the moment.',
      ],
    ];
    for (const [view, words] of cases) {
      const { unmount } = renderSection(view);
      expect(screen.getByTestId('top-up-state')).toHaveTextContent(words);
      unmount();
    }
  });

  it.each<[string, TopUpJson, RegExp]>([
    ['card_needed', makeTopUpOn({ state: 'card_needed' }), /Buy any pack once/],
    ['paused', makeTopUpOn({ state: 'paused' }), /Buy a pack to save a working card/],
    ['at_maximum', makeTopUpOn({ state: 'at_maximum' }), /Raise the maximum/],
    ['unavailable', makeTopUp({ available: false }), /You can still buy a pack/],
    [
      'needs_customer',
      makeTopUpOn({ state: 'needs_customer', inFlight: IN_FLIGHT }),
      /owners were emailed/,
    ],
  ])('still tells a viewer who may buy what to do (%s)', (_state, view, words) => {
    renderSection(view);

    expect(screen.getByTestId('top-up-state')).toHaveTextContent(words);
  });
});

describe('PrepaidTopUpSection: paused because the price rose (t-1229)', () => {
  const RISE = {
    pausedAt: '2026-12-06T08:00:00.000Z',
    currency: 'gbp',
    agreedMinor: '1000',
    currentMinor: '1250',
    cause: 'price' as const,
    packLabel: 'Starter',
  };
  const short = (iso: string) =>
    new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short', year: 'numeric' }).format(
      new Date(iso)
    );

  it('shows both prices and the way to agree again to a viewer who may buy', async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.get).mockImplementation(async (path: string) => termsFor(path));
    renderSection(makeTopUpOn({ state: 'price_rose', priceRise: RISE }), { buyHref: '#buy' });

    expect(screen.getByText('Paused: the price rose')).toBeInTheDocument();
    expect(screen.getByTestId('top-up-state')).toHaveTextContent(
      `The Starter pack now costs £12.50, more than the £10.00 agreed to, so since ${short(RISE.pausedAt)} no top-up has been charged. Read the terms at the new price and agree to them to start again.`
    );
    // Buying a pack does not resume it, so it is not offered as the way back.
    expect(
      within(screen.getByTestId('top-up-state')).queryByRole('link', { name: 'Buy a pack' })
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Read the new terms' }));
    // The settings form, fetching the terms at the price now for the settings in force.
    expect(await screen.findByTestId('top-up-terms')).toBeInTheDocument();
    expect(vi.mocked(apiClient.get)).toHaveBeenCalledWith(
      expect.stringContaining('packKey=starter')
    );
    expect(screen.queryByRole('button', { name: 'Read the new terms' })).not.toBeInTheDocument();
  });

  it('reads the same facts to a viewer who may not buy, with nothing to press', () => {
    renderSection(makeTopUpOn({ state: 'price_rose', priceRise: RISE, mayChange: false }), {
      buyHref: '#buy',
    });

    const state = screen.getByTestId('top-up-state');
    expect(state).toHaveTextContent(
      `The Starter pack now costs £12.50, more than the £10.00 agreed to, so since ${short(RISE.pausedAt)} no top-up has been charged. It starts again once the new price is agreed to.`
    );
    expect(state.textContent).not.toMatch(/agree to|buy a pack|owner/i);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('does not claim a rise once the price is back at or below the price agreed (review round 2)', () => {
    const back = { ...RISE, currentMinor: '1000' };
    const { unmount } = renderSection(makeTopUpOn({ state: 'price_rose', priceRise: back }));
    const state = screen.getByTestId('top-up-state');
    expect(state).toHaveTextContent(
      `The Starter pack’s price rose above the £10.00 agreed to, so since ${short(RISE.pausedAt)} no top-up has been charged. It now costs £10.00. Read the terms at this price and agree to them to start again.`
    );
    expect(state.textContent).not.toMatch(/more than/);
    unmount();
    renderSection(makeTopUpOn({ state: 'price_rose', priceRise: back, mayChange: false }));
    expect(screen.getByTestId('top-up-state')).toHaveTextContent(
      'It now costs £10.00. Top-up starts again once the terms are agreed to again.'
    );
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('says the pack is no longer on sale when it has no price now', () => {
    const gone = { ...RISE, currentMinor: null };
    const { unmount } = renderSection(makeTopUpOn({ state: 'price_rose', priceRise: gone }));
    expect(screen.getByTestId('top-up-state')).toHaveTextContent(
      `The Starter pack is no longer on sale at the £10.00 agreed to, so since ${short(RISE.pausedAt)} no top-up has been charged. Choose a pack and agree to its terms to start again.`
    );
    unmount();
    renderSection(makeTopUpOn({ state: 'price_rose', priceRise: gone, mayChange: false }));
    expect(screen.getByTestId('top-up-state')).toHaveTextContent(
      'It starts again once new terms are agreed to.'
    );
  });
});

describe('PrepaidTopUpSection: paused because the pack is not sold, or the price now adds tax (t-1241)', () => {
  const BASE = {
    pausedAt: '2026-12-06T08:00:00.000Z',
    currency: 'gbp',
    agreedMinor: '1000',
    packLabel: 'Starter',
  };
  const short = (iso: string) =>
    new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short', year: 'numeric' }).format(
      new Date(iso)
    );

  it('says the pack is no longer sold, and offers choosing another, to a viewer who may buy', () => {
    renderSection(
      makeTopUpOn({
        state: 'price_rose',
        priceRise: { ...BASE, currentMinor: null, cause: 'withdrawn' },
      }),
      { buyHref: '#buy' }
    );
    expect(screen.getByText('Paused: the pack is not sold')).toBeInTheDocument();
    expect(screen.getByTestId('top-up-state')).toHaveTextContent(
      `The Starter pack is no longer sold, so since ${short(BASE.pausedAt)} no top-up has been charged. Choose another pack and agree to its terms to start again.`
    );
    expect(screen.getByRole('button', { name: 'Choose another pack' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Read the new terms' })).not.toBeInTheDocument();
  });

  it('names a pack no longer on sale as the server names it, not by its key (review round 1)', () => {
    const view = makeTopUpOn({
      state: 'price_rose',
      priceRise: { ...BASE, currentMinor: null, cause: 'withdrawn', packLabel: 'Old pack' },
    });
    renderSection({ ...view, settings: { ...view.settings, packKey: 'old_pack_key' } });
    const state = screen.getByTestId('top-up-state');
    expect(state).toHaveTextContent('The Old pack pack is no longer sold');
    expect(state.textContent).not.toContain('old_pack_key');
    // And the settings summary beside it (review round 2).
    expect(screen.getByTestId('prepaid-top-up').textContent).not.toContain('old_pack_key');
  });

  it('reads the same to a viewer who may not buy, with nothing to press', () => {
    renderSection(
      makeTopUpOn({
        state: 'price_rose',
        priceRise: { ...BASE, currentMinor: null, cause: 'withdrawn' },
        mayChange: false,
      })
    );
    const state = screen.getByTestId('top-up-state');
    expect(state).toHaveTextContent('The Starter pack is no longer sold, so since');
    expect(state).toHaveTextContent(
      'It starts again once another pack is chosen and its terms are agreed to.'
    );
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('says the pack has no price in the currency agreed, not a new price', () => {
    const { unmount } = renderSection(
      makeTopUpOn({
        state: 'price_rose',
        priceRise: { ...BASE, currentMinor: null, cause: 'no_price' },
      })
    );
    expect(screen.getByText('Paused: the pack is not sold')).toBeInTheDocument();
    const state = screen.getByTestId('top-up-state');
    expect(state).toHaveTextContent(
      `The Starter pack has no price in GBP, so since ${short(BASE.pausedAt)} no top-up has been charged. Choose another pack and agree to its terms to start again.`
    );
    expect(state.textContent).not.toMatch(/costs/);
    unmount();
    renderSection(
      makeTopUpOn({
        state: 'price_rose',
        priceRise: { ...BASE, currentMinor: null, cause: 'no_price' },
        mayChange: false,
      })
    );
    expect(screen.getByTestId('top-up-state')).toHaveTextContent('has no price in GBP');
  });

  it('says the price now adds tax where the price agreed included it, at the same amount', () => {
    const { unmount } = renderSection(
      makeTopUpOn({
        state: 'price_rose',
        priceRise: { ...BASE, currentMinor: '1000', cause: 'tax' },
      })
    );
    expect(screen.getByText('Paused: the price now adds tax')).toBeInTheDocument();
    const state = screen.getByTestId('top-up-state');
    expect(state).toHaveTextContent(
      `The Starter pack now costs £10.00 plus tax, where the £10.00 agreed to included tax, so since ${short(BASE.pausedAt)} no top-up has been charged. Read the terms at the new price and agree to them to start again.`
    );
    // Not the "back at or below the price agreed" wording an equal amount would get.
    expect(state.textContent).not.toMatch(/rose above/);
    expect(screen.getByRole('button', { name: 'Read the new terms' })).toBeInTheDocument();
    unmount();
    renderSection(
      makeTopUpOn({
        state: 'price_rose',
        priceRise: { ...BASE, currentMinor: '1000', cause: 'tax' },
        mayChange: false,
      })
    );
    expect(screen.getByTestId('top-up-state')).toHaveTextContent(
      'It starts again once the new price is agreed to.'
    );
  });
});

describe('PrepaidTopUpSection: paused because the billing currency changed (t-1245)', () => {
  // Agreed in GBP (`priceRise.currency`); the org is billed in USD now (`currency`).
  const MOVED = {
    pausedAt: '2026-12-06T08:00:00.000Z',
    currency: 'gbp',
    agreedMinor: '1000',
    currentMinor: null,
    cause: 'currency' as const,
    packLabel: 'Starter',
  };
  const short = (iso: string) =>
    new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short', year: 'numeric' }).format(
      new Date(iso)
    );

  it('says the billing currency changed and asks a viewer who may buy to agree again in it', () => {
    renderSection(makeTopUpOn({ state: 'price_rose', priceRise: MOVED, currency: 'usd' }), {
      buyHref: '#buy',
    });
    expect(screen.getByText('Paused: the billing currency changed')).toBeInTheDocument();
    const state = screen.getByTestId('top-up-state');
    expect(state).toHaveTextContent(
      `The billing currency is now USD, but the terms for automatic top-up, with their monthly maximum, were agreed in GBP, so since ${short(MOVED.pausedAt)} no top-up has been charged. Read the terms in USD and agree to them to start again.`
    );
    // Not a price, nor a pack no longer sold.
    expect(state.textContent).not.toMatch(/costs|no longer|£/);
    expect(screen.getByRole('button', { name: 'Read the new terms' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Choose another pack' })).not.toBeInTheDocument();
  });

  it('does not carry the maximum agreed in GBP into the form as dollars (review round 1)', async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.get).mockImplementation(async (path: string) => termsFor(path));
    renderSection(makeTopUpOn({ state: 'price_rose', priceRise: MOVED, currency: 'usd' }), {
      buyHref: '#buy',
    });
    await user.click(screen.getByRole('button', { name: 'Read the new terms' }));
    // 5000 minor was £50.00; as USD it would read $50.00, an amount never agreed.
    expect(maximum()).toHaveValue('');
  });

  it('shows the maximum and the month in the currency agreed, not the org’s new one (review round 2)', () => {
    renderSection(makeTopUpOn({ state: 'price_rose', priceRise: MOVED, currency: 'usd' }));
    const card = screen.getByTestId('prepaid-top-up');
    expect(card).toHaveTextContent('£50.00');
    expect(card.textContent).not.toContain('$50.00');
  });

  it('reads the same to a viewer who may not buy, with nothing to press', () => {
    renderSection(
      makeTopUpOn({ state: 'price_rose', priceRise: MOVED, currency: 'usd', mayChange: false })
    );
    expect(screen.getByText('Paused: the billing currency changed')).toBeInTheDocument();
    const state = screen.getByTestId('top-up-state');
    expect(state).toHaveTextContent(
      `The billing currency is now USD, but the terms for automatic top-up, with their monthly maximum, were agreed in GBP, so since ${short(MOVED.pausedAt)} no top-up has been charged. It starts again once the terms are agreed to again in USD.`
    );
    expect(state.textContent).not.toMatch(/agree to them|buy a pack|owner/i);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});

describe('PrepaidTopUpSection: the currency changed, before the job has paused (t-1246)', () => {
  // The server's view before the job wrote the pause: no date.
  const NOT_YET = {
    pausedAt: null,
    currency: 'gbp',
    agreedMinor: '1000',
    currentMinor: null,
    cause: 'currency' as const,
    packLabel: 'Starter',
  };

  it('says the currency changed with no date, and offers the new terms, to a viewer who may buy', () => {
    renderSection(makeTopUpOn({ state: 'price_rose', priceRise: NOT_YET, currency: 'usd' }), {
      buyHref: '#buy',
    });
    expect(screen.getByText('Paused: the billing currency changed')).toBeInTheDocument();
    const state = screen.getByTestId('top-up-state');
    expect(state).toHaveTextContent(
      'The billing currency is now USD, but the terms for automatic top-up, with their monthly maximum, were agreed in GBP, so no top-up will be charged under them. Read the terms in USD and agree to them to start again.'
    );
    // No date it does not have, nor a stand-in for one.
    expect(state.textContent).not.toMatch(/since|—|\d{4}/);
    expect(screen.getByRole('button', { name: 'Read the new terms' })).toBeInTheDocument();
  });

  it('reads the same to a viewer who may not buy, with no date and nothing to press', () => {
    renderSection(
      makeTopUpOn({ state: 'price_rose', priceRise: NOT_YET, currency: 'usd', mayChange: false })
    );
    expect(screen.getByText('Paused: the billing currency changed')).toBeInTheDocument();
    const state = screen.getByTestId('top-up-state');
    expect(state).toHaveTextContent(
      'The billing currency is now USD, but the terms for automatic top-up, with their monthly maximum, were agreed in GBP, so no top-up will be charged under them. It starts again once the terms are agreed to again in USD.'
    );
    expect(state.textContent).not.toMatch(/since|—|\d{4}|agree to them|owner/i);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('with a top-up in flight, still shows the maximum and the month in the currency agreed (review round 2)', () => {
    const on = makeTopUpOn();
    renderSection(
      makeTopUpOn({
        state: 'in_flight',
        inFlight: { paymentId: 'pay_1', status: 'PENDING', createdAt: '2026-12-10T00:00:00.000Z' },
        currency: 'usd',
        month: { ...on.month, currency: 'gbp' },
      })
    );
    const card = screen.getByTestId('prepaid-top-up');
    expect(card).toHaveTextContent('£50.00');
    expect(card.textContent).not.toContain('$50.00');
  });

  it('shows the maximum and the month in the currency agreed', () => {
    renderSection(makeTopUpOn({ state: 'price_rose', priceRise: NOT_YET, currency: 'usd' }));
    const card = screen.getByTestId('prepaid-top-up');
    expect(card).toHaveTextContent('£50.00');
    expect(card.textContent).not.toContain('$50.00');
  });
});

describe('PrepaidTopUpSection: agreeing again when the pack is no longer on sale (review round 3)', () => {
  it('starts the form on a pack that is on sale, and fetches its terms', async () => {
    const user = userEvent.setup();
    vi.mocked(apiClient.get).mockImplementation(async (path: string) => termsFor(path));
    const view = makeTopUpOn({
      state: 'price_rose',
      priceRise: {
        pausedAt: '2026-12-06T08:00:00.000Z',
        currency: 'gbp',
        agreedMinor: '1000',
        currentMinor: null,
        cause: 'price',
        packLabel: 'Starter',
      },
    });
    renderSection({ ...view, settings: { ...view.settings, packKey: 'withdrawn' } });

    await user.click(screen.getByRole('button', { name: 'Read the new terms' }));
    expect(await screen.findByTestId('top-up-terms')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /We buy/ })).toHaveValue('starter');
    expect(vi.mocked(apiClient.get)).toHaveBeenCalledWith(
      expect.stringContaining('packKey=starter')
    );
  });
});
