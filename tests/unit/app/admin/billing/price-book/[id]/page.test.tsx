// @vitest-environment happy-dom

/**
 * Admin — one price list version (§144 t-1223, designs C2 to C4). A draft
 * opens in the editor, compared with the latest published version; a
 * published version is shown read only, compared with the one before it.
 * 404 or 400 is the not-found page; 409 says AI charging is off; content that
 * does not parse says so rather than crashing.
 *
 * Only `loadServerData` is faked; the editor is a stub that shows its props.
 *
 * @see app/admin/billing/price-book/[id]/page.tsx
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@/lib/api/server-load', () => ({ loadServerData: vi.fn() }));
vi.mock('next/navigation', () => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

const editorProps = vi.hoisted(() => vi.fn());
vi.mock('@/components/admin/billing/price-book/price-book-editor', () => ({
  PriceBookEditor: (props: unknown) => {
    editorProps(props);
    return <div data-testid="editor" />;
  },
}));

import PriceBookVersionPage, { generateMetadata } from '@/app/admin/billing/price-book/[id]/page';
import { notFound } from 'next/navigation';
import { SharedSettingsAccessProvider } from '@/components/admin/shared-settings-access';
import type {
  PriceBookListView,
  StaffVersionRow,
} from '@/components/admin/billing/price-book/price-book-view';
import { loadServerData, type LoadResult } from '@/lib/api/server-load';
import { chargingView, fullContent } from '@/tests/helpers/price-book-fixtures';
import { renderWithStrip, stripLabels } from '@/tests/helpers/strip-labels';

const LIST_PATH = '/api/v1/admin/billing/price-book';
const path = (id: string) => `${LIST_PATH}/${id}`;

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
const V3 = row({
  id: 'v-3',
  number: 3,
  effectiveFrom: '2999-01-01T00:00:00.000Z',
  publishedByName: 'Grace Staff',
  note: 'Next year',
});
const DRAFT = row({
  id: 'd-1',
  number: null,
  status: 'DRAFT',
  effectiveFrom: null,
  publishedAt: null,
  publishedByName: null,
});

const ok = <T,>(data: T): LoadResult<T> => ({ ok: true, data, meta: undefined });
const failed = (status: number | null): LoadResult<never> => ({
  ok: false,
  failure: { kind: 'failed', status, code: null },
});
const missing: LoadResult<never> = { ok: false, failure: { kind: 'not_found' } };

function list(versions: StaffVersionRow[], mayChange = true): PriceBookListView {
  return { versions, mayChange, charging: chargingView() };
}

/** One version as `GET …/price-book/[id]` answers it. */
function version(source: StaffVersionRow, content: unknown, extra: Record<string, unknown> = {}) {
  return ok({
    id: source.id,
    number: source.number,
    status: source.status,
    effectiveFrom: source.effectiveFrom,
    note: source.note,
    publishedAt: source.publishedAt,
    publishedById: source.publishedById,
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
    content,
    publishProblems: null,
    modelsWithoutRate: null,
    ...extra,
  });
}

function answer(answers: Record<string, LoadResult<unknown>>) {
  vi.mocked(loadServerData).mockImplementation((p: string) =>
    Promise.resolve(answers[p] ?? failed(500))
  );
}

const open = async (id: string) => PriceBookVersionPage({ params: Promise.resolve({ id }) });

describe('PriceBookVersionPage: not found and unavailable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('is the not-found page for a version that does not exist (404)', async () => {
    answer({ [path('nope')]: missing, [LIST_PATH]: ok(list([V1])) });

    await expect(open('nope')).rejects.toThrow('NEXT_NOT_FOUND');
    expect(notFound).toHaveBeenCalled();
  });

  it('is the not-found page for an id that cannot name a version (400)', async () => {
    answer({ [path('???')]: failed(400), [LIST_PATH]: ok(list([V1])) });

    await expect(open('???')).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('is not the not-found page for a failure that says nothing about the id (500)', async () => {
    answer({ [path('v-1')]: failed(500), [LIST_PATH]: ok(list([V1])) });

    render(await open('v-1'));

    expect(notFound).not.toHaveBeenCalled();
    expect(screen.getByText(/could not be loaded/)).toBeInTheDocument();
  });

  it('says AI charging is off when the version read answers 409', async () => {
    answer({ [path('v-1')]: failed(409), [LIST_PATH]: failed(409) });

    render(await open('v-1'));

    expect(screen.getByTestId('price-book-unavailable')).toHaveTextContent(
      'AI use is not charged on this install'
    );
    expect(screen.queryByTestId('editor')).not.toBeInTheDocument();
  });

  it('says AI charging is off when only the list answers 409', async () => {
    answer({ [path('v-1')]: version(V1, fullContent()), [LIST_PATH]: failed(409) });

    render(await open('v-1'));

    expect(screen.getByTestId('price-book-unavailable')).toHaveTextContent(
      'AI use is not charged on this install'
    );
    expect(screen.queryByText('Read only')).not.toBeInTheDocument();
  });

  it('says only platform staff can see it on a 403', async () => {
    answer({ [path('v-1')]: failed(403), [LIST_PATH]: failed(403) });

    render(await open('v-1'));

    expect(screen.getByText('Only platform staff can see the price list.')).toBeInTheDocument();
  });

  it('reads the version and the list together, expecting 400, 403, 404 and 409 as states', async () => {
    answer({ [path('v-1')]: failed(409), [LIST_PATH]: failed(409) });

    await open('v-1');

    expect(loadServerData).toHaveBeenCalledWith(path('v-1'), { expected: [400, 403, 404, 409] });
    expect(loadServerData).toHaveBeenCalledWith(LIST_PATH, { expected: [400, 403, 404, 409] });
  });
});

describe('PriceBookVersionPage: content that does not parse', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('says so under the version’s name, for a published version, and shows no price list', async () => {
    answer({
      [path('v-1')]: version(V1, { microsPerUsd: 'nonsense' }),
      [LIST_PATH]: ok(list([V1])),
    });

    renderWithStrip(await open('v-1'));

    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    expect(stripLabels()['v-1']).toBe('Version 1');
    expect(screen.getByText(/content could not be read/)).toBeInTheDocument();
    expect(screen.queryByText('Read only')).not.toBeInTheDocument();
  });

  it('says so for a draft too, and does not open the editor on it', async () => {
    answer({
      [path('d-1')]: version(DRAFT, null),
      [LIST_PATH]: ok(list([V1, DRAFT])),
    });

    renderWithStrip(await open('d-1'));

    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    expect(stripLabels()['d-1']).toBe('Draft');
    expect(screen.getByText(/content could not be read/)).toBeInTheDocument();
    expect(screen.queryByTestId('editor')).not.toBeInTheDocument();
  });
});

describe('PriceBookVersionPage: a draft opens in the editor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('hands the editor the draft, how the app charges, and the latest published version as its base', async () => {
    const draftContent = fullContent();
    draftContent.ownKeyFeeBps = 900;
    answer({
      [path('d-1')]: version(DRAFT, draftContent, {
        publishProblems: [{ path: 'tiers', message: 'Needs a tier' }],
        modelsWithoutRate: ['gpt-x'],
      }),
      [path('v-2')]: version(V2, fullContent()),
      [LIST_PATH]: ok(list([V1, V2, DRAFT])),
    });

    render(await open('d-1'));

    expect(screen.getByTestId('editor')).toBeInTheDocument();
    expect(editorProps).toHaveBeenCalledTimes(1);
    const props = editorProps.mock.calls[0][0];
    expect(props).toMatchObject({
      draftId: 'd-1',
      charging: chargingView(),
      problems: [{ path: 'tiers', message: 'Needs a tier' }],
      modelsWithoutRate: ['gpt-x'],
      savedAt: DRAFT.updatedAt,
      mayChange: true,
    });
    expect(props.content.ownKeyFeeBps).toBe(900);
    // The base is version 2 (the latest), read in full, not version 1.
    expect(props.base).toEqual({
      number: 2,
      effectiveFrom: V2.effectiveFrom,
      content: fullContent(),
    });
    expect(vi.mocked(loadServerData).mock.calls.map(([p]) => p)).not.toContain(path('v-1'));
  });

  it('gives the editor no base, and no problems, when nothing is published and none were named', async () => {
    answer({
      [path('d-1')]: version(DRAFT, fullContent()),
      [LIST_PATH]: ok(list([DRAFT])),
    });

    render(await open('d-1'));

    const props = editorProps.mock.calls[0][0];
    expect(props.base).toBeNull();
    expect(props.problems).toEqual([]);
    expect(props.modelsWithoutRate).toBeNull();
  });

  it('keeps the base version’s number when its content cannot be read, with nothing to compare', async () => {
    answer({
      [path('d-1')]: version(DRAFT, fullContent()),
      [path('v-1')]: failed(500),
      [LIST_PATH]: ok(list([V1, DRAFT])),
    });

    render(await open('d-1'));

    // The number names the version this one follows (so the dialog never
    // says "version 1" over four published ones); only the diff is lost.
    expect(editorProps.mock.calls[0][0].base).toEqual({
      number: V1.number,
      effectiveFrom: V1.effectiveFrom,
      content: null,
    });
  });

  it('tells the editor a viewer who may not change prices may not, and says why', async () => {
    answer({
      [path('d-1')]: version(DRAFT, fullContent()),
      [LIST_PATH]: ok(list([DRAFT], false)),
    });

    render(
      <SharedSettingsAccessProvider readOnly canSwitch={false}>
        {await open('d-1')}
      </SharedSettingsAccessProvider>
    );

    expect(editorProps.mock.calls[0][0].mayChange).toBe(false);
    expect(
      screen.getByText(/Prices can only be changed from the install organisation/)
    ).toBeInTheDocument();
  });
});

describe('PriceBookVersionPage: a published version is read only', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the version without an editor or any control, marked read only and in force', async () => {
    answer({
      [path('v-2')]: version(V2, fullContent()),
      [path('v-1')]: version(V1, fullContent()),
      [LIST_PATH]: ok(list([V1, V2, DRAFT])),
    });

    const { container } = renderWithStrip(await open('v-2'));

    expect(editorProps).not.toHaveBeenCalled();
    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    expect(stripLabels()['v-2']).toBe('Version 2');
    expect(screen.getByText('Read only')).toBeInTheDocument();
    expect(screen.getByText('In force')).toBeInTheDocument();
    expect(screen.getByText(/Published by Ada Admin/)).toBeInTheDocument();
    expect(container.querySelector('input, select, textarea, button, form')).toBeNull();
  });

  it('compares with the version before it, marking what changed and naming that version', async () => {
    const earlier = fullContent();
    earlier.tiers[0].markupBps = 2000;
    const current = fullContent();
    current.tiers[0].markupBps = 2500;
    answer({
      [path('v-2')]: version(V2, current),
      [path('v-1')]: version(V1, earlier),
      [LIST_PATH]: ok(list([V1, V2])),
    });

    render(await open('v-2'));

    expect(screen.getByText('(20% in version 1)')).toBeInTheDocument();
    expect(loadServerData).toHaveBeenCalledWith(path('v-1'));
  });

  it('marks nothing for the first version, and reads no other version', async () => {
    answer({
      [path('v-1')]: version(V1, fullContent()),
      [LIST_PATH]: ok(list([V1, V2])),
    });

    render(await open('v-1'));

    expect(screen.queryByText(/in version/)).not.toBeInTheDocument();
    expect(
      vi
        .mocked(loadServerData)
        .mock.calls.map(([p]) => p)
        .sort()
    ).toEqual([LIST_PATH, path('v-1')].sort());
  });

  it('marks nothing when the version before cannot be read', async () => {
    answer({
      [path('v-2')]: version(V2, fullContent()),
      [path('v-1')]: failed(500),
      [LIST_PATH]: ok(list([V1, V2])),
    });

    render(await open('v-2'));

    expect(screen.getByText('Read only')).toBeInTheDocument();
    expect(screen.queryByText(/in version/)).not.toBeInTheDocument();
  });

  it('says a version not yet in force starts later, and links to the one in force now', async () => {
    answer({
      [path('v-3')]: version(V3, fullContent()),
      [path('v-2')]: version(V2, fullContent()),
      [LIST_PATH]: ok(list([V1, V2, V3])),
    });

    render(await open('v-3'));

    const banner = screen.getByTestId('not-in-force');
    expect(banner).toHaveTextContent('Not in force yet');
    // Version 2 is in force now: the latest dated at or before today.
    expect(screen.getByRole('link', { name: 'Version 2' })).toHaveAttribute(
      'href',
      '/admin/billing/price-book/v-2'
    );
    expect(screen.getByText(/Published by Grace Staff/)).toBeInTheDocument();
    expect(screen.getByText(/Note: Next year/)).toBeInTheDocument();
  });

  it('says AI use cannot be charged until then when the only version has not started', async () => {
    const future = row({ id: 'v-1', number: 1, effectiveFrom: '2999-01-01T00:00:00.000Z' });
    answer({
      [path('v-1')]: version(future, fullContent()),
      [LIST_PATH]: ok(list([future])),
    });

    render(await open('v-1'));

    expect(screen.getByTestId('not-in-force')).toHaveTextContent('no version is in force');
  });

  it('shows no price-list sections the app’s choices do not use', async () => {
    answer({
      [path('v-1')]: version(V1, fullContent()),
      [LIST_PATH]: ok({
        versions: [V1],
        mayChange: true,
        charging: chargingView({ rule: 'per_usd_cost', ownKeyFee: false }),
      }),
    });

    render(await open('v-1'));

    expect(screen.queryByRole('heading', { name: 'Token rates' })).not.toBeInTheDocument();
    expect(screen.queryByText(/own AI keys/)).not.toBeInTheDocument();
    // Packs and plan allowances are always shown.
    expect(screen.getByRole('heading', { name: 'Packs' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Included with a plan' })).toBeInTheDocument();
  });
});

describe('generateMetadata', () => {
  it('titles the page "Price list"', async () => {
    expect((await generateMetadata()).title).toBe('Price list');
  });
});
