// @vitest-environment happy-dom

/**
 * Admin — Price list (§144 t-1223, design C1). A thin shell over the list
 * route: it says AI charging is off (409) or staff only (403) in words, shows
 * every version, and works the draft's change count out from two version
 * reads, only when there is both a draft and a published version.
 *
 * Only `loadServerData` is faked.
 *
 * @see app/admin/billing/price-book/page.tsx
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@/lib/api/server-load', () => ({ loadServerData: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import PriceBookPage, { generateMetadata } from '@/app/admin/billing/price-book/page';
import { SharedSettingsAccessProvider } from '@/components/admin/shared-settings-access';
import type {
  PriceBookListView,
  StaffVersionRow,
} from '@/components/admin/billing/price-book/price-book-view';
import { loadServerData, type LoadFailure, type LoadResult } from '@/lib/api/server-load';
import { chargingView, fullContent } from '@/tests/helpers/price-book-fixtures';
import { renderWithStrip, stripLabels } from '@/tests/helpers/strip-labels';

const LIST_PATH = '/api/v1/admin/billing/price-book';

function row(overrides: Partial<StaffVersionRow>): StaffVersionRow {
  return {
    id: 'v-x',
    number: 1,
    status: 'PUBLISHED',
    effectiveFrom: '2020-01-01T00:00:00.000Z',
    note: null,
    publishedAt: '2019-12-31T10:00:00.000Z',
    publishedById: 'u-1',
    createdAt: '2019-12-30T10:00:00.000Z',
    updatedAt: '2019-12-31T10:00:00.000Z',
    pinnedOrgs: 0,
    publishedByName: 'Ada Admin',
    startedByName: null,
    ...overrides,
  };
}

const V1 = row({ id: 'v-1', number: 1 });
const V2 = row({ id: 'v-2', number: 2, effectiveFrom: '2021-01-01T00:00:00.000Z' });
const DRAFT = row({
  id: 'd-1',
  number: null,
  status: 'DRAFT',
  effectiveFrom: null,
  publishedAt: null,
  publishedByName: null,
  startedByName: 'Grace Staff',
});

const ok = <T,>(data: T): LoadResult<T> => ({ ok: true, data, meta: undefined });
const failed = (status: number | null): LoadResult<never> => ({
  ok: false,
  failure: { kind: 'failed', status, code: null } satisfies LoadFailure,
});

function list(versions: StaffVersionRow[], mayChange = true): PriceBookListView {
  return { versions, mayChange, charging: chargingView() };
}

/** Answers each path from `answers`; any other path is a 500. */
function answer(answers: Record<string, LoadResult<unknown>>) {
  vi.mocked(loadServerData).mockImplementation((path: string) =>
    Promise.resolve(answers[path] ?? failed(500))
  );
}

const versionOf = (id: string, content: unknown) =>
  ok({ id, number: 1, status: 'PUBLISHED', content, publishProblems: null });

describe('PriceBookPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reads the list once, expecting a 403 or 409 as a state to word, and shows the versions', async () => {
    answer({ [LIST_PATH]: ok(list([V1, V2])) });

    renderWithStrip(await PriceBookPage());

    expect(loadServerData).toHaveBeenCalledTimes(1);
    expect(loadServerData).toHaveBeenCalledWith(LIST_PATH, { expected: [403, 409] });
    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    expect(stripLabels()['price-book']).toBe('Price list');
    expect(screen.getByRole('link', { name: 'Version 2' })).toHaveAttribute(
      'href',
      '/admin/billing/price-book/v-2'
    );
    expect(screen.getByRole('link', { name: 'Version 1' })).toBeInTheDocument();
  });

  it('says AI charging is off, in place of the list, on a 409', async () => {
    answer({ [LIST_PATH]: failed(409) });

    render(await PriceBookPage());

    expect(screen.getByTestId('price-book-unavailable')).toHaveTextContent(
      'AI use is not charged on this install'
    );
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start a draft' })).not.toBeInTheDocument();
  });

  it('says only platform staff can see it on a 403', async () => {
    answer({ [LIST_PATH]: failed(403) });

    render(await PriceBookPage());

    expect(screen.getByText('Only platform staff can see the price list.')).toBeInTheDocument();
  });

  it('says it could not be loaded on any other failure, rather than showing an empty list', async () => {
    answer({ [LIST_PATH]: failed(500) });

    render(await PriceBookPage());

    expect(screen.getByText(/could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByTestId('nothing-published')).not.toBeInTheDocument();
  });

  it('reads no version when there is no draft, so the page costs one request however many versions', async () => {
    answer({ [LIST_PATH]: ok(list([V1, V2])) });

    await PriceBookPage();

    expect(vi.mocked(loadServerData).mock.calls.map(([path]) => path)).toEqual([LIST_PATH]);
  });

  it('reads no version when a draft exists but nothing is published', async () => {
    answer({ [LIST_PATH]: ok(list([DRAFT])) });

    render(await PriceBookPage());

    expect(vi.mocked(loadServerData).mock.calls.map(([path]) => path)).toEqual([LIST_PATH]);
    expect(screen.getByTestId('draft-card')).not.toHaveTextContent(/changes? from version/);
  });

  it('counts the draft’s changes against the latest published version, from the two versions’ content', async () => {
    const changed = fullContent();
    changed.tiers[0].markupBps = 2500;
    changed.ownKeyFeeBps = 750;
    answer({
      [LIST_PATH]: ok(list([V1, V2, DRAFT])),
      [`${LIST_PATH}/d-1`]: versionOf('d-1', changed),
      [`${LIST_PATH}/v-2`]: versionOf('v-2', fullContent()),
    });

    render(await PriceBookPage());

    const paths = vi.mocked(loadServerData).mock.calls.map(([path]) => path);
    expect(paths).toContain(`${LIST_PATH}/d-1`);
    expect(paths).toContain(`${LIST_PATH}/v-2`); // the latest, not v-1
    expect(paths).not.toContain(`${LIST_PATH}/v-1`);
    expect(screen.getByTestId('draft-card')).toHaveTextContent('2 changes from version 2.');
  });

  it('says there are no changes when the draft is the version it started from', async () => {
    answer({
      [LIST_PATH]: ok(list([V1, DRAFT])),
      [`${LIST_PATH}/d-1`]: versionOf('d-1', fullContent()),
      [`${LIST_PATH}/v-1`]: versionOf('v-1', fullContent()),
    });

    render(await PriceBookPage());

    expect(screen.getByTestId('draft-card')).toHaveTextContent('No changes from version 1.');
  });

  it('shows no count when either version cannot be read, rather than a wrong one', async () => {
    answer({
      [LIST_PATH]: ok(list([V1, DRAFT])),
      [`${LIST_PATH}/d-1`]: failed(500),
      [`${LIST_PATH}/v-1`]: versionOf('v-1', fullContent()),
    });

    render(await PriceBookPage());

    expect(screen.getByTestId('draft-card')).toBeInTheDocument();
    expect(screen.getByTestId('draft-card')).not.toHaveTextContent(/changes? from version/);
  });

  it('shows no count when a version’s content does not parse', async () => {
    answer({
      [LIST_PATH]: ok(list([V1, DRAFT])),
      [`${LIST_PATH}/d-1`]: versionOf('d-1', { not: 'a price list' }),
      [`${LIST_PATH}/v-1`]: versionOf('v-1', fullContent()),
    });

    render(await PriceBookPage());

    expect(screen.getByTestId('draft-card')).not.toHaveTextContent(/changes? from version/);
  });

  it('says why prices cannot be changed, and turns the controls off, for a viewer who may not', async () => {
    answer({ [LIST_PATH]: ok(list([V1, DRAFT], false)) });

    render(
      <SharedSettingsAccessProvider readOnly canSwitch={false}>
        {await PriceBookPage()}
      </SharedSettingsAccessProvider>
    );

    expect(
      screen.getByText(/Prices can only be changed from the install organisation/)
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start a draft' })).toBeDisabled();
    expect(screen.getByRole('link', { name: 'View the draft' })).toBeInTheDocument();
  });

  it('shows no read-only notice to a viewer who may change prices', async () => {
    answer({ [LIST_PATH]: ok(list([V1], true)) });

    render(await PriceBookPage());

    expect(screen.queryByText(/Prices can only be changed/)).not.toBeInTheDocument();
  });
});

describe('generateMetadata', () => {
  it('titles the page "Price list" with its intro as the description', async () => {
    const metadata = await generateMetadata();

    expect(metadata.title).toBe('Price list');
    expect(metadata.description).toMatch(/^Every price an organisation is charged by for AI use/);
  });
});
