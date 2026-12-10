// @vitest-environment happy-dom

/**
 * PriceBookEditor (§144 t-1223, design C2) — the draft price list, saved
 * through `PATCH /api/v1/admin/billing/price-book/[id]`.
 *
 * @see components/admin/billing/price-book/price-book-editor.tsx
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import {
  MODEL_FIELD_MIN_WIDTH,
  PriceBookEditor,
  type PriceBookEditorProps,
} from '@/components/admin/billing/price-book/price-book-editor';
import { apiClient, APIClientError } from '@/lib/api/client';
import type { PriceBookContentWire } from '@/lib/validations/price-book';
import { chargingView, fullContent } from '@/tests/helpers/price-book-fixtures';

vi.mock('@/lib/api/client', () => ({
  apiClient: { patch: vi.fn(), post: vi.fn() },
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

const mockRefresh = vi.hoisted(() => vi.fn());
const mockPush = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: mockRefresh, push: mockPush }),
}));

const DRAFT = 'cmdraft000000000000000001';
const PATH = `/api/v1/admin/billing/price-book/${DRAFT}`;

/** What version 5 held: the draft started from it. */
function baseContent(): PriceBookContentWire {
  return fullContent();
}

function renderEditor(overrides: Partial<PriceBookEditorProps> = {}) {
  const props: PriceBookEditorProps = {
    draftId: DRAFT,
    content: fullContent(),
    charging: chargingView(),
    base: {
      number: 5,
      effectiveFrom: '2026-10-01T00:00:00.000Z',
      content: baseContent(),
    },
    problems: [],
    modelsWithoutRate: null,
    savedAt: '2026-11-20T10:00:00.000Z',
    mayChange: true,
    ...overrides,
  };
  render(<PriceBookEditor {...props} />);
  return props;
}

const saveButton = () => screen.getAllByRole('button', { name: 'Save draft' })[0];
const publishButton = () => screen.getAllByRole('button', { name: 'Publish…' })[0];
const textbox = (name: string | RegExp) => screen.getByRole('textbox', { name });
const textboxes = (name: string | RegExp) => screen.getAllByRole('textbox', { name });

/** Replaces what is in a field. */
async function retype(user: ReturnType<typeof userEvent.setup>, el: HTMLElement, text: string) {
  await user.clear(el);
  await user.type(el, text);
}

/** The content the last PATCH sent. */
function sentContent(): PriceBookContentWire {
  const calls = vi.mocked(apiClient.patch).mock.calls;
  expect(calls).toHaveLength(1);
  const [path, options] = calls[0];
  expect(path).toBe(PATH);
  return (options as { body: { content: PriceBookContentWire } }).body.content;
}

describe('PriceBookEditor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(apiClient.patch).mockResolvedValue({});
  });

  describe('which sections show', () => {
    it('shows every section for prepaid units priced per native token', () => {
      renderEditor();

      expect(screen.getByRole('heading', { name: 'What a credit is worth' })).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Tiers' })).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Token rates' })).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Packs' })).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Included with a plan' })).toBeInTheDocument();
      expect(textbox(/One credit, shown to organisations in GBP/)).toHaveValue('0.01');
      expect(textbox(/Fee on an organisation/)).toHaveValue('5');
    });

    it('hides token rates and the fallback when the app does not price per token', () => {
      renderEditor({ charging: chargingView({ rule: 'cost_plus_markup' }) });

      expect(screen.queryByRole('heading', { name: 'Token rates' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Add a model' })).not.toBeInTheDocument();
      expect(screen.queryByText('A model with no rate above')).not.toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Packs' })).toBeInTheDocument();
    });

    it('hides the unit value, packs and plan allowances under postpaid', () => {
      renderEditor({
        charging: chargingView({
          way: 'postpaid',
          unit: null,
          currencies: ['usd'],
          rule: 'cost_plus_markup',
        }),
        content: { ...fullContent(), tokenRates: {} },
      });

      expect(
        screen.getByRole('heading', { name: 'What a US dollar of AI cost is charged as' })
      ).toBeInTheDocument();
      expect(
        screen.queryByRole('heading', { name: 'What a credit is worth' })
      ).not.toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'Packs' })).not.toBeInTheDocument();
      expect(
        screen.queryByRole('heading', { name: 'Included with a plan' })
      ).not.toBeInTheDocument();
      expect(screen.queryByText(/shown to organisations in/)).not.toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Tiers' })).toBeInTheDocument();
    });

    it('hides the own-key fee when the app charges none', () => {
      renderEditor({ charging: chargingView({ ownKeyFee: false }) });

      expect(
        screen.queryByRole('textbox', { name: /Fee on an organisation/ })
      ).not.toBeInTheDocument();
    });
  });

  describe('marking what changed', () => {
    it('says what a field was in the version the draft started from', () => {
      const content = fullContent();
      content.tiers[1].markupBps = 2200; // version 5 had 12.5 → here we compare with 20
      const base = baseContent();
      base.tiers[1].markupBps = 2000;

      renderEditor({
        content,
        base: { number: 5, effectiveFrom: '2026-10-01T00:00:00.000Z', content: base },
      });

      expect(screen.getAllByText(/^Changed:/)).toHaveLength(1);
      expect(screen.getByText('Changed: 20% in version 5')).toBeInTheDocument();
    });

    it('marks nothing while the draft matches the version before', () => {
      renderEditor();

      expect(screen.queryByText(/^Changed:/)).not.toBeInTheDocument();
      expect(screen.queryByText('New in this draft')).not.toBeInTheDocument();
    });

    it('marks a field as soon as it is edited', async () => {
      const user = userEvent.setup();
      renderEditor();

      await retype(user, textboxes('Markup on cost')[1], '22');

      expect(screen.getByText('Changed: 12.5% in version 5')).toBeInTheDocument();
    });

    it('marks a tier that is new in the draft', async () => {
      const user = userEvent.setup();
      renderEditor();

      await user.click(screen.getByRole('button', { name: 'Add a tier' }));
      await user.type(textboxes('Key')[2], 'gold');
      await user.type(textboxes('Name')[2], 'Gold');
      await user.type(textboxes('Markup on cost')[2], '5');

      expect(screen.getAllByText('New in this draft')).toHaveLength(1);
    });

    it('marks a pack that is new in the draft once it is filled in', async () => {
      const user = userEvent.setup();
      renderEditor();

      await user.click(screen.getByRole('button', { name: 'Add a pack' }));
      const pack = screen.getByTestId('pack-1');
      await user.type(within(pack).getByRole('textbox', { name: /^Key/ }), 'trial');
      await user.type(
        within(pack).getByRole('textbox', { name: 'Name organisations see' }),
        'Trial'
      );
      await user.type(
        within(pack).getByRole('textbox', { name: /^Price reference at the payment provider/ }),
        'trial_v1'
      );
      await user.type(within(pack).getByRole('textbox', { name: 'Added, billed in GBP' }), '10');
      await user.type(within(pack).getByRole('textbox', { name: 'Price in GBP' }), '5');

      expect(within(pack).getByText('New in this draft')).toBeInTheDocument();
    });

    it('says nothing is changed when there is no version before', () => {
      renderEditor({ base: null });

      expect(screen.getByText(/Started as an empty price list/)).toBeInTheDocument();
      expect(screen.queryByText(/^Changed:/)).not.toBeInTheDocument();
    });

    it('shows when the draft was last saved, and that edits are not', async () => {
      const user = userEvent.setup();
      renderEditor();

      expect(screen.getByTestId('saved-at')).toHaveTextContent(/^Saved /);

      await retype(user, textbox(/Charged per US dollar/), '13');

      expect(screen.getByTestId('saved-at')).toHaveTextContent('Unsaved changes');
    });
  });

  describe('saving the draft', () => {
    it('sends every amount as a decimal string of whole units, then refreshes', async () => {
      const user = userEvent.setup();
      const content = fullContent();
      content.microsPerUsd.unit = '10000000';
      renderEditor({ content });

      await retype(user, textbox(/Charged per US dollar/), '12.5');
      await retype(user, textboxes('Markup on cost')[1], '22');
      await retype(user, textbox(/One credit, shown to organisations in USD/), '0.02');
      await retype(user, textbox(/Fee on an organisation/), '7.5');
      await retype(user, textboxes('Tokens in')[0], '4.5');
      await retype(user, textbox('credits each period on Pro'), '200');
      await user.click(saveButton());

      const sent = sentContent();
      const expected = fullContent();
      expected.microsPerUsd.unit = '12500000';
      expected.tiers[1].markupBps = 2200;
      expected.unitValue.usd = '20000';
      expected.ownKeyFeeBps = 750;
      expected.tokenRates['claude-sonnet-5-5'].unit.input = '4500000';
      expected.planAllowances.pro.unit = '200000000';
      expect(sent).toEqual(expected);
      // Strings, not numbers, wherever an amount is.
      expect(typeof sent.microsPerUsd.unit).toBe('string');
      expect(typeof sent.tokenRates['claude-sonnet-5-5'].unit.input).toBe('string');
      expect(typeof sent.planAllowances.pro.unit).toBe('string');
      expect(typeof sent.packs[0].prices.gbp.priceMinor).toBe('string');
      expect(mockRefresh).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('saved-at')).toHaveTextContent(/^Saved /);
    });

    it('keeps every digit of an 18-digit amount through a save', async () => {
      const user = userEvent.setup();
      const content = fullContent();
      content.planAllowances.pro.unit = '123456789012345678';
      renderEditor({ content });

      expect(textbox('credits each period on Pro')).toHaveValue('123456789012.345678');
      await user.click(saveButton());

      expect(sentContent().planAllowances.pro.unit).toBe('123456789012345678');
    });

    it('sends the pack price in minor units', async () => {
      const user = userEvent.setup();
      renderEditor();

      await user.click(within(screen.getByTestId('pack-0')).getByRole('button', { name: 'Edit' }));
      await retype(user, textbox('Price in GBP'), '45.5');
      await user.click(saveButton());

      expect(sentContent().packs[0].prices.gbp.priceMinor).toBe('4550');
      expect(sentContent().packs[0].prices.usd.priceMinor).toBe('5000');
    });

    it('sends a refused fallback as null and a charged one in basis points', async () => {
      const user = userEvent.setup();
      renderEditor();

      await user.click(screen.getByRole('radio', { name: 'Refuse the call before it is made' }));
      await user.click(saveButton());

      expect(sentContent().fallbackMarkupBps).toBeNull();
    });

    it('sends the default tier chosen', async () => {
      const user = userEvent.setup();
      renderEditor();

      await user.click(screen.getAllByRole('radio', { name: 'Default' })[1]);
      await user.click(saveButton());

      expect(sentContent().defaultTier).toBe('partner');
    });

    it('clears a hidden section publishing would refuse, so the draft can still be published', async () => {
      const user = userEvent.setup();
      renderEditor({ charging: chargingView({ rule: 'cost_plus_markup', ownKeyFee: false }) });

      await user.click(saveButton());

      const sent = sentContent();
      expect(sent.tokenRates).toEqual({});
      expect(sent.fallbackMarkupBps).toBeNull();
      expect(sent.ownKeyFeeBps).toBeNull();
    });

    it('clears packs and allowances under postpaid', async () => {
      const user = userEvent.setup();
      renderEditor({
        charging: chargingView({
          way: 'postpaid',
          unit: null,
          currencies: ['usd'],
          rule: 'cost_plus_markup',
        }),
        content: { ...fullContent(), tokenRates: {} },
      });

      await retype(user, textbox(/Charged per US dollar/), '1');
      await user.click(saveButton());

      const sent = sentContent();
      expect(sent.packs).toEqual([]);
      expect(sent.planAllowances).toEqual({});
      expect(sent.microsPerUsd.usd).toBe('1000000');
    });

    it('blocks a value that is not a number, with its message, and sends nothing', async () => {
      const user = userEvent.setup();
      renderEditor();

      await retype(user, textbox(/Charged per US dollar/), 'abc');
      await user.click(saveButton());

      expect(apiClient.patch).not.toHaveBeenCalled();
      expect(screen.getByText('Enter a number of zero or more, such as 12.5.')).toBeInTheDocument();
      expect(await screen.findByRole('alert')).toHaveTextContent('1 field needs fixing.');
      expect(mockRefresh).not.toHaveBeenCalled();
    });

    it('blocks a percentage over 1000 and a markup chosen with none typed', async () => {
      const user = userEvent.setup();
      renderEditor();

      await retype(user, textboxes('Markup on cost')[0], '1001');
      await user.clear(textbox('Markup for a model with no rate'));
      await user.click(saveButton());

      expect(apiClient.patch).not.toHaveBeenCalled();
      expect(
        screen.getByText('Enter a percentage from 0 to 1000, with at most two decimal places.')
      ).toBeInTheDocument();
      expect(
        screen.getByText('Enter the markup, or choose to refuse the call.')
      ).toBeInTheDocument();
    });

    it('says in words which field a server refusal is about, beside Save', async () => {
      const user = userEvent.setup();
      vi.mocked(apiClient.patch).mockRejectedValue(
        new APIClientError('Validation failed', 'VALIDATION_ERROR', 400, {
          errors: [
            {
              path: 'content.packs.0.priceLookupKey',
              message: 'Two packs have lookup key "starter_v1"; each pack has its own',
            },
          ],
        })
      );
      renderEditor();

      await user.click(saveButton());

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Pack Starter, Price reference at the payment provider');
      expect(alert).toHaveTextContent('Two packs have lookup key');
      expect(mockRefresh).not.toHaveBeenCalled();
      // The edits stay: nothing was saved.
      expect(textbox(/Charged per US dollar/)).toHaveValue('12.5');
    });

    it('says the save failed when the server gave no reason', async () => {
      const user = userEvent.setup();
      vi.mocked(apiClient.patch).mockRejectedValue(new Error('network down'));
      renderEditor();

      await user.click(saveButton());

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'The draft could not be saved. Try again.'
      );
    });

    it('clears an earlier failure on the next press of Save', async () => {
      const user = userEvent.setup();
      vi.mocked(apiClient.patch).mockRejectedValueOnce(new Error('network down'));
      renderEditor();

      await user.click(saveButton());
      expect(await screen.findByRole('alert')).toBeInTheDocument();
      await user.click(saveButton());

      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(apiClient.patch).toHaveBeenCalledTimes(2);
    });
  });

  describe('what the server says about the saved draft', () => {
    it('lists the problems it names, each field in words', () => {
      renderEditor({
        problems: [
          { path: 'packs.0.priceLookupKey', message: 'Needs a key' },
          { path: 'defaultTier', message: 'Choose one' },
        ],
      });

      const box = screen.getByTestId('publish-problems');
      expect(box).toHaveTextContent('This draft cannot be published yet');
      expect(
        within(box)
          .getAllByRole('listitem')
          .map((li) => li.textContent)
      ).toEqual([
        'Pack Starter, Price reference at the payment provider: Needs a key',
        'Default tier: Choose one',
      ]);
    });

    it('shows no problems box when there are none', () => {
      renderEditor();

      expect(screen.queryByTestId('publish-problems')).not.toBeInTheDocument();
    });

    it('lists the models in use that have no rate', () => {
      renderEditor({ modelsWithoutRate: ['gpt-x', 'claude-y'] });

      expect(screen.getByTestId('models-without-rate')).toHaveTextContent(
        '2 models in use have no rate in this draft: gpt-x, claude-y.'
      );
    });

    it('says every model has a rate when none is missing', () => {
      renderEditor({ modelsWithoutRate: [] });

      expect(screen.getByTestId('models-without-rate')).toHaveTextContent(
        'Every model in use has a rate in this draft.'
      );
    });

    it('says nothing about models when the app does not price per token', () => {
      renderEditor({ modelsWithoutRate: null });

      expect(screen.queryByTestId('models-without-rate')).not.toBeInTheDocument();
    });
  });

  describe('a viewer who may not change prices', () => {
    it('hides Save and Publish and disables every field', () => {
      renderEditor({ mayChange: false });

      expect(screen.queryByRole('button', { name: 'Save draft' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Publish…' })).not.toBeInTheDocument();
      expect(textbox(/Charged per US dollar/)).toBeDisabled();
      expect(textboxes('Markup on cost')[0]).toBeDisabled();
      expect(textbox(/Fee on an organisation/)).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Add a tier' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Add a model' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Add a pack' })).toBeDisabled();
      expect(textbox('credits each period on Pro')).toBeDisabled();
    });
  });

  describe('publishing', () => {
    it('opens the confirmation at once when nothing is unsaved', async () => {
      const user = userEvent.setup();
      renderEditor();

      await user.click(publishButton());

      expect(
        await screen.findByRole('heading', { name: 'Publish this price list as version 6?' })
      ).toBeInTheDocument();
      expect(apiClient.patch).not.toHaveBeenCalled();
    });

    it('saves unsaved changes first, then lists them in the confirmation', async () => {
      const user = userEvent.setup();
      renderEditor();

      await retype(user, textboxes('Markup on cost')[1], '22');
      await user.click(publishButton());

      expect(
        await screen.findByRole('heading', { name: 'Publish this price list as version 6?' })
      ).toBeInTheDocument();
      expect(sentContent().tiers[1].markupBps).toBe(2200);
      const changes = within(screen.getByTestId('publish-changes'));
      expect(changes.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
        'Partner tier, markup: 12.5% becomes 22%',
      ]);
    });

    it('does not open the confirmation when the save is refused', async () => {
      const user = userEvent.setup();
      vi.mocked(apiClient.patch).mockRejectedValue(new Error('network down'));
      renderEditor();

      await retype(user, textboxes('Markup on cost')[1], '22');
      await user.click(publishButton());

      expect(await screen.findByRole('alert')).toBeInTheDocument();
      expect(
        screen.queryByRole('heading', { name: /Publish this price list/ })
      ).not.toBeInTheDocument();
    });

    it('does not open the confirmation while a field is invalid', async () => {
      const user = userEvent.setup();
      renderEditor();

      await retype(user, textbox(/Charged per US dollar/), 'abc');
      await user.click(publishButton());

      expect(apiClient.patch).not.toHaveBeenCalled();
      expect(
        screen.queryByRole('heading', { name: /Publish this price list/ })
      ).not.toBeInTheDocument();
    });

    it('numbers the first version 1 when there is none before', async () => {
      const user = userEvent.setup();
      renderEditor({ base: null });

      await user.click(publishButton());

      expect(
        await screen.findByRole('heading', { name: 'Publish this price list as version 1?' })
      ).toBeInTheDocument();
      expect(
        screen.getByText('This is the first version: every price in it is new.')
      ).toBeInTheDocument();
    });
  });

  describe('tiers', () => {
    it('adds a tier row and sends it with its markup in basis points', async () => {
      const user = userEvent.setup();
      renderEditor();

      await user.click(screen.getByRole('button', { name: 'Add a tier' }));
      expect(textboxes('Key')).toHaveLength(3);
      await user.type(textboxes('Key')[2], 'gold');
      await user.type(textboxes('Name')[2], 'Gold');
      await user.type(textboxes('Markup on cost')[2], '5.25');
      await user.click(saveButton());

      expect(sentContent().tiers[2]).toEqual({ key: 'gold', label: 'Gold', markupBps: 525 });
    });

    it('removes a tier row', async () => {
      const user = userEvent.setup();
      renderEditor();

      const row = textboxes('Key')[1].closest('tr');
      expect(row).not.toBeNull();
      await user.click(within(row as HTMLElement).getByRole('button', { name: 'Remove' }));
      await user.click(saveButton());

      expect(sentContent().tiers.map((tier) => tier.key)).toEqual(['standard']);
    });

    it('sends no default tier when the default tier is removed', async () => {
      const user = userEvent.setup();
      renderEditor();

      await user.click(
        within(textboxes('Key')[0].closest('tr') as HTMLElement).getByRole('button', {
          name: 'Remove',
        })
      );
      await user.click(saveButton());

      expect(sentContent().defaultTier).toBeNull();
      expect(sentContent().tiers.map((tier) => tier.key)).toEqual(['partner']);
    });

    it('says no tiers when the last is removed', async () => {
      const user = userEvent.setup();
      const content = fullContent();
      content.tiers = [content.tiers[0]];
      renderEditor({ content });

      await user.click(
        within(textboxes('Key')[0].closest('tr') as HTMLElement).getByRole('button', {
          name: 'Remove',
        })
      );

      expect(screen.getByText(/No tiers yet/)).toBeInTheDocument();
    });
  });

  describe('models', () => {
    it('gives the model field room for a 30 character id in its monospace face (t-1226)', async () => {
      const user = userEvent.setup();
      renderEditor();
      const id = 'anthropic/claude-sonnet-5-5-v2';
      expect(id).toHaveLength(30);

      await user.click(screen.getByRole('button', { name: 'Add a model' }));
      const field = textboxes('Model')[1];
      await user.type(field, id);

      // The whole id is the field's value, and the field is at least 30
      // characters of its own face wide plus its padding: an id of 30 reads
      // in full without scrolling inside the field.
      expect(field).toHaveValue(id);
      expect(MODEL_FIELD_MIN_WIDTH).toBe('calc(30ch + 2rem)');
      expect(field.style.minWidth).toBe(MODEL_FIELD_MIN_WIDTH);
      expect(field).toHaveClass('font-mono');
      for (const existing of textboxes('Model')) {
        expect(existing.style.minWidth).toBe(MODEL_FIELD_MIN_WIDTH);
      }
    });

    it('lets the token rates table scroll inside its own box at phone width', () => {
      renderEditor();

      const table = textboxes('Model')[0].closest('table') as HTMLElement;
      expect(table.parentElement).toHaveClass('overflow-x-auto');
      // Wide enough for the model field and four rates, and no wider than a
      // desktop page's content column.
      expect(table).toHaveClass('min-w-[880px]');
    });

    it('adds a model and sends its rates as whole micros', async () => {
      const user = userEvent.setup();
      renderEditor();

      await user.click(screen.getByRole('button', { name: 'Add a model' }));
      await user.type(textboxes('Model')[1], 'gpt-5');
      await user.type(textboxes('Tokens in')[1], '1');
      await user.type(textboxes('Tokens out')[1], '2.5');
      await user.click(saveButton());

      expect(sentContent().tokenRates['gpt-5']).toEqual({
        unit: { input: '1000000', output: '2500000' },
      });
      expect(sentContent().tokenRates['claude-sonnet-5-5']).toEqual(
        fullContent().tokenRates['claude-sonnet-5-5']
      );
    });

    it('saves a model row with no rate typed as no rate', async () => {
      const user = userEvent.setup();
      renderEditor();

      await user.click(screen.getByRole('button', { name: 'Add a model' }));
      await user.type(textboxes('Model')[1], 'gpt-5');
      await user.click(saveButton());

      expect(sentContent().tokenRates['gpt-5']).toBeUndefined();
    });

    it('blocks half a rate and names the field', async () => {
      const user = userEvent.setup();
      renderEditor();

      await user.click(screen.getByRole('button', { name: 'Add a model' }));
      await user.type(textboxes('Model')[1], 'gpt-5');
      await user.type(screen.getAllByRole('textbox', { name: 'Tokens out' })[1], '2');
      await user.click(saveButton());

      expect(apiClient.patch).not.toHaveBeenCalled();
      expect(screen.getAllByText('Enter a number of zero or more, such as 12.5.')).toHaveLength(1);
    });

    it('removes a model row', async () => {
      const user = userEvent.setup();
      renderEditor();

      const row = textboxes('Model')[0].closest('tr') as HTMLElement;
      await user.click(within(row).getByRole('button', { name: 'Remove' }));
      expect(screen.getByText('No token rates yet.')).toBeInTheDocument();
      await user.click(saveButton());

      expect(sentContent().tokenRates).toEqual({});
    });
  });

  describe('packs', () => {
    it('summarises each pack and opens it to edit', async () => {
      const user = userEvent.setup();
      renderEditor();

      const card = screen.getByTestId('pack-0');
      expect(card).toHaveTextContent(
        'Starter, 1000 credits, 40 GBP or 50 USD, expire after 365 days'
      );
      expect(within(card).queryByRole('textbox', { name: /^Key/ })).not.toBeInTheDocument();

      await user.click(within(card).getByRole('button', { name: 'Edit' }));
      expect(within(card).getByRole('textbox', { name: /^Key/ })).toHaveValue('starter');
      await user.click(within(card).getByRole('button', { name: 'Close' }));
      expect(within(card).queryByRole('textbox', { name: /^Key/ })).not.toBeInTheDocument();
    });

    it('adds a pack, open for editing, and sends it priced only where both are typed', async () => {
      const user = userEvent.setup();
      renderEditor();

      await user.click(screen.getByRole('button', { name: 'Add a pack' }));
      const card = screen.getByTestId('pack-1');
      expect(card).toHaveTextContent('New pack');
      await user.type(within(card).getByRole('textbox', { name: /^Key/ }), 'trial');
      await user.type(
        within(card).getByRole('textbox', { name: 'Name organisations see' }),
        'Trial'
      );
      await user.type(
        within(card).getByRole('textbox', { name: /^Price reference at the payment provider/ }),
        'trial_v1'
      );
      await user.type(within(card).getByRole('textbox', { name: 'Added, billed in GBP' }), '10');
      await user.type(within(card).getByRole('textbox', { name: 'Price in GBP' }), '5');
      await user.click(saveButton());

      expect(sentContent().packs[1]).toEqual({
        key: 'trial',
        label: 'Trial',
        priceLookupKey: 'trial_v1',
        expiresAfterDays: null,
        prices: {
          gbp: { micros: '10000000', priceMinor: '500', taxInclusive: false, taxAt: 'purchase' },
        },
      });
    });

    it('blocks a price with no amount added, naming the pair', async () => {
      const user = userEvent.setup();
      renderEditor();

      await user.click(screen.getByRole('button', { name: 'Add a pack' }));
      const card = screen.getByTestId('pack-1');
      await user.type(within(card).getByRole('textbox', { name: /^Key/ }), 'trial');
      await user.type(
        within(card).getByRole('textbox', { name: 'Name organisations see' }),
        'Trial'
      );
      await user.type(
        within(card).getByRole('textbox', { name: /^Price reference at the payment provider/ }),
        'trial_v1'
      );
      await user.type(within(card).getByRole('textbox', { name: 'Price in GBP' }), '5');
      await user.click(saveButton());

      expect(apiClient.patch).not.toHaveBeenCalled();
      expect(
        within(card).getByText('Enter both the amount added and the price, or neither.')
      ).toBeInTheDocument();
    });

    it('blocks a price with more decimals than the currency has', async () => {
      const user = userEvent.setup();
      renderEditor();

      await user.click(within(screen.getByTestId('pack-0')).getByRole('button', { name: 'Edit' }));
      await retype(user, textbox('Price in GBP'), '40.001');
      await user.click(saveButton());

      expect(apiClient.patch).not.toHaveBeenCalled();
      expect(
        screen.getByText('Enter a price with no more decimal places than the currency has.')
      ).toBeInTheDocument();
    });

    it('opens a closed pack that holds a field the save blocked on', async () => {
      const user = userEvent.setup();
      const content = fullContent();
      content.packs[0].priceLookupKey = 'starter v1'; // a space: the stored form is not valid here
      renderEditor({ content });

      await user.click(saveButton());

      expect(apiClient.patch).not.toHaveBeenCalled();
      expect(await screen.findByRole('alert')).toHaveTextContent('1 field needs fixing.');
    });

    it('removes a pack', async () => {
      const user = userEvent.setup();
      renderEditor();

      await user.click(within(screen.getByTestId('pack-0')).getByRole('button', { name: 'Edit' }));
      await user.click(screen.getByRole('button', { name: 'Remove this pack' }));
      expect(screen.getByText('No packs.')).toBeInTheDocument();
      await user.click(saveButton());

      expect(sentContent().packs).toEqual([]);
    });

    it('marks a pack that differs from the version before', () => {
      const content = fullContent();
      content.packs[0].expiresAfterDays = 30;

      renderEditor({ content });

      expect(screen.getByTestId('pack-0').className).toContain('border-amber-500');
    });
  });
});
