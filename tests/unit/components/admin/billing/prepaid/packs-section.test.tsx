// @vitest-environment happy-dom

/**
 * PrepaidPacksSection (§144 t-1219, design A1 §2).
 *
 * Pinned: a card per pack with its price and tax wording and how long it
 * lasts; nothing at all for a viewer the server says may not buy; a click
 * posts the pack's key and goes where the checkout says; a refusal shows
 * beside that pack only; an answer that is not a URL is a failure, never a
 * navigation.
 *
 * @see components/admin/billing/prepaid/packs-section.tsx
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/lib/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/client')>()),
  apiClient: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

import { PrepaidPacksSection } from '@/components/admin/billing/prepaid/packs-section';
import { APIClientError, apiClient } from '@/lib/api/client';
import {
  MONEY_MEASURE,
  PRO_PACK,
  STARTER_PACK,
  UNIT_MEASURE,
} from '@/tests/helpers/prepaid-billing';

const ORG = 'org-1';
const PACKS = [STARTER_PACK, PRO_PACK];

describe('PrepaidPacksSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
  });

  it('renders by itself from props, with no request on mount', () => {
    render(<PrepaidPacksSection orgId={ORG} packs={PACKS} measure={UNIT_MEASURE} mayBuy />);

    expect(screen.getByRole('heading', { name: 'Buy credits' })).toBeInTheDocument();
    expect(apiClient.get).not.toHaveBeenCalled();
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('describes each pack: what it adds, its price and tax wording, how long it lasts', () => {
    render(<PrepaidPacksSection orgId={ORG} packs={PACKS} measure={UNIT_MEASURE} mayBuy />);

    const starter = within(screen.getByTestId('pack-starter'));
    expect(starter.getByText('Starter')).toBeInTheDocument();
    expect(starter.getByText('100 credits')).toBeInTheDocument();
    expect(starter.getByText('£10.00', { exact: false })).toHaveTextContent(/£10\.00\s*plus tax/);
    expect(starter.getByText('Valid for 30 days from purchase.')).toBeInTheDocument();
    expect(starter.getByRole('button', { name: 'Buy Starter' })).toBeInTheDocument();

    const pro = within(screen.getByTestId('pack-pro'));
    expect(pro.getByText('500 credits')).toBeInTheDocument();
    expect(pro.getByText('£40.00', { exact: false })).toHaveTextContent(/£40\.00\s*including tax/);
    expect(pro.getByText('Never expires.')).toBeInTheDocument();
  });

  it('is headed in money when the balance is held in money', () => {
    render(<PrepaidPacksSection orgId={ORG} packs={PACKS} measure={MONEY_MEASURE} mayBuy />);

    expect(screen.getByRole('heading', { name: 'Add to your balance' })).toBeInTheDocument();
    expect(screen.getByText('£100.00', { exact: false, selector: 'p' })).toBeInTheDocument();
  });

  it('renders nothing, and no buttons, when the server says the viewer may not buy', () => {
    const { container } = render(
      <PrepaidPacksSection orgId={ORG} packs={PACKS} measure={UNIT_MEASURE} mayBuy={false} />
    );

    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('says what is on sale could not be loaded when the packs are null', () => {
    render(<PrepaidPacksSection orgId={ORG} packs={null} measure={UNIT_MEASURE} mayBuy />);

    expect(screen.getByRole('alert')).toHaveTextContent('could not be loaded');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('says so when nothing is on sale', () => {
    render(<PrepaidPacksSection orgId={ORG} packs={[]} measure={UNIT_MEASURE} mayBuy />);

    expect(screen.getByText('Nothing is on sale at the moment.')).toBeInTheDocument();
  });

  it('posts the pack’s key to its checkout and goes where the answer says', async () => {
    vi.mocked(apiClient.post).mockResolvedValue({ url: 'https://checkout.stripe.test/c/1' });
    const navigate = vi.fn();
    render(
      <PrepaidPacksSection
        orgId={ORG}
        packs={PACKS}
        measure={UNIT_MEASURE}
        mayBuy
        navigate={navigate}
      />
    );

    await userEvent.click(screen.getByRole('button', { name: 'Buy Starter' }));

    expect(apiClient.post).toHaveBeenCalledOnce();
    expect(apiClient.post).toHaveBeenCalledWith('/api/v1/orgs/org-1/billing/packs/checkout', {
      body: { packKey: 'starter' },
    });
    expect(navigate).toHaveBeenCalledWith('https://checkout.stripe.test/c/1');
  });

  it('shows that it is working, and holds the other buttons, until the checkout answers', async () => {
    let resolve: (value: unknown) => void = () => {};
    vi.mocked(apiClient.post).mockReturnValue(
      new Promise((r) => {
        resolve = r;
      })
    );
    render(
      <PrepaidPacksSection
        orgId={ORG}
        packs={PACKS}
        measure={UNIT_MEASURE}
        mayBuy
        navigate={vi.fn()}
      />
    );

    await userEvent.click(screen.getByRole('button', { name: 'Buy Starter' }));

    expect(screen.getByRole('button', { name: 'Opening the payment page…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Buy Pro' })).toBeDisabled();
    resolve({ url: 'https://checkout.stripe.test/c/1' });
  });

  it('shows a refusal beside the pack that was pressed, and lets it be pressed again', async () => {
    vi.mocked(apiClient.post).mockRejectedValue(
      new APIClientError('The payment provider is not reachable', 'INTERNAL_ERROR', 502)
    );
    const navigate = vi.fn();
    render(
      <PrepaidPacksSection
        orgId={ORG}
        packs={PACKS}
        measure={UNIT_MEASURE}
        mayBuy
        navigate={navigate}
      />
    );

    await userEvent.click(screen.getByRole('button', { name: 'Buy Starter' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The payment provider is not reachable');
    expect(within(screen.getByTestId('pack-starter')).getByRole('alert')).toBe(alert);
    expect(within(screen.getByTestId('pack-pro')).queryByRole('alert')).not.toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Buy Starter' })).toBeEnabled();
  });

  it('treats an answer with no usable URL as a failure and goes nowhere', async () => {
    vi.mocked(apiClient.post).mockResolvedValue({ url: 'not a url' });
    const navigate = vi.fn();
    render(
      <PrepaidPacksSection
        orgId={ORG}
        packs={PACKS}
        measure={UNIT_MEASURE}
        mayBuy
        navigate={navigate}
      />
    );

    await userEvent.click(screen.getByRole('button', { name: 'Buy Pro' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The payment page could not be opened'
    );
    expect(navigate).not.toHaveBeenCalled();
  });
});
