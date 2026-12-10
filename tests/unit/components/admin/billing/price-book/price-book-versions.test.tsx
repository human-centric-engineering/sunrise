// @vitest-environment happy-dom

/**
 * PriceBookVersions (§144 t-1223, design C1) — the draft card, the published
 * versions newest first with status, pinned counts and who published them,
 * and the empty state before anything is published.
 *
 * @see components/admin/billing/price-book/price-book-versions.tsx
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';

import { PriceBookVersions } from '@/components/admin/billing/price-book/price-book-versions';
import type { StaffVersionRow } from '@/components/admin/billing/price-book/price-book-view';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

const NOW = new Date('2026-06-01T12:00:00.000Z');

function row(overrides: Partial<StaffVersionRow>): StaffVersionRow {
  return {
    id: 'v-x',
    number: 1,
    status: 'PUBLISHED',
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    note: null,
    publishedAt: '2025-12-31T10:00:00.000Z',
    publishedById: 'u-1',
    createdAt: '2025-12-30T10:00:00.000Z',
    updatedAt: '2025-12-31T10:00:00.000Z',
    pinnedOrgs: 0,
    publishedByName: 'Ada Admin',
    startedByName: null,
    ...overrides,
  };
}

const V1 = row({ id: 'v-1', number: 1, effectiveFrom: '2026-01-01T00:00:00.000Z', pinnedOrgs: 7 });
const V2 = row({
  id: 'v-2',
  number: 2,
  effectiveFrom: '2026-05-01T00:00:00.000Z',
  note: 'Raised the Sonnet rate',
  pinnedOrgs: 3,
  publishedByName: null,
});
const V3 = row({ id: 'v-3', number: 3, effectiveFrom: '2026-09-01T00:00:00.000Z', pinnedOrgs: 0 });
const DRAFT = row({
  id: 'd-1',
  number: null,
  status: 'DRAFT',
  effectiveFrom: null,
  publishedAt: null,
  publishedById: null,
  publishedByName: null,
  startedByName: 'Grace Staff',
  createdAt: '2026-05-20T09:00:00.000Z',
  updatedAt: '2026-05-21T09:00:00.000Z',
});

const render_ = (props: Partial<React.ComponentProps<typeof PriceBookVersions>> = {}) =>
  render(
    <PriceBookVersions
      versions={[V1, V2, V3]}
      mayChange
      draftChangeCount={null}
      now={NOW}
      {...props}
    />
  );

describe('PriceBookVersions: published versions', () => {
  it('lists published versions newest first, each linking to its own page', () => {
    // Arrange: given oldest first, so the order is the component's doing.
    render_({ versions: [V1, V3, V2] });

    const links = within(screen.getByRole('table')).getAllByRole('link');

    expect(links.map((a) => a.textContent)).toEqual(['Version 3', 'Version 2', 'Version 1']);
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      '/admin/billing/price-book/v-3',
      '/admin/billing/price-book/v-2',
      '/admin/billing/price-book/v-1',
    ]);
  });

  it('tags each version as starting, in force or replaced at the given moment', () => {
    render_();

    const rows = screen.getAllByRole('row').slice(1); // drop the header row
    expect(within(rows[0]).getByText(/^Starts 1 Sep/)).toBeInTheDocument();
    expect(within(rows[1]).getByText('In force')).toBeInTheDocument();
    expect(within(rows[2]).getByText('Replaced')).toBeInTheDocument();
  });

  it('shows how many orgs each version holds, from the list answer', () => {
    render_();

    expect(screen.getByTestId('pinned-1')).toHaveTextContent('7');
    expect(screen.getByTestId('pinned-2')).toHaveTextContent('3');
    expect(screen.getByTestId('pinned-3')).toHaveTextContent('0');
  });

  it('names who published a version, and says "Account removed" when that account is gone', () => {
    render_();

    const rows = screen.getAllByRole('row');
    // V2 is the second data row after newest-first ordering; V1 the third.
    expect(within(rows[2]).getByText('Account removed')).toBeInTheDocument();
    expect(within(rows[2]).getByText('Raised the Sonnet rate')).toBeInTheDocument();
    expect(within(rows[3]).getByText('Ada Admin')).toBeInTheDocument();
    expect(within(rows[3]).queryByText('Account removed')).not.toBeInTheDocument();
  });

  it('explains that an org follows the version in force unless pinned', () => {
    render_();

    expect(
      screen.getByText(/An organisation follows the version in force unless staff pin it/)
    ).toBeInTheDocument();
  });

  it('shows no draft card and offers Start a draft, enabled, when there is no draft', () => {
    render_();

    expect(screen.queryByTestId('draft-card')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start a draft' })).toBeEnabled();
    expect(screen.queryByTestId('nothing-published')).not.toBeInTheDocument();
  });
});

describe('PriceBookVersions: the draft card', () => {
  it('says where the draft started, who started it and how many values differ', () => {
    render_({ versions: [V1, V2, V3, DRAFT], draftChangeCount: 4 });

    const card = screen.getByTestId('draft-card');
    expect(card).toHaveTextContent('Started from version 3');
    expect(card).toHaveTextContent('by Grace Staff');
    expect(card).toHaveTextContent('4 changes from version 3.');
    expect(card).toHaveTextContent('Nothing reads a draft until it is published.');
    expect(within(card).getByText('Not published')).toBeInTheDocument();
  });

  it('opens the draft in the editor from "Edit the draft"', () => {
    render_({ versions: [V1, DRAFT] });

    expect(screen.getByRole('link', { name: 'Edit the draft' })).toHaveAttribute(
      'href',
      '/admin/billing/price-book/d-1'
    );
  });

  it('says "No changes" when the draft is the same as the version it started from', () => {
    render_({ versions: [V1, DRAFT], draftChangeCount: 0 });

    expect(screen.getByTestId('draft-card')).toHaveTextContent('No changes from version 1.');
  });

  it('says nothing about a change count when it is not known', () => {
    render_({ versions: [V1, DRAFT], draftChangeCount: null });

    expect(screen.getByTestId('draft-card')).not.toHaveTextContent(/change/);
  });

  it('turns Start a draft off, saying why, while a draft exists', () => {
    render_({ versions: [V1, DRAFT] });

    expect(screen.getByRole('button', { name: 'Start a draft' })).toBeDisabled();
    expect(screen.getByText('There is already a draft. Only one at a time.')).toBeInTheDocument();
  });

  it('offers to delete the draft, enabled for a viewer who may change prices', () => {
    render_({ versions: [V1, DRAFT] });

    expect(
      within(screen.getByTestId('draft-card')).getByRole('button', { name: 'Delete the draft' })
    ).toBeEnabled();
  });

  it('says "View the draft" and turns delete and start off for a viewer who may not change prices', () => {
    render_({ versions: [V1, DRAFT], mayChange: false });

    expect(screen.getByRole('link', { name: 'View the draft' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Edit the draft' })).not.toBeInTheDocument();
    expect(
      within(screen.getByTestId('draft-card')).getByRole('button', { name: 'Delete the draft' })
    ).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Start a draft' })).toBeDisabled();
  });

  it('says the draft started as an empty list when nothing is published', () => {
    render_({ versions: [DRAFT], draftChangeCount: 2 });

    const card = screen.getByTestId('draft-card');
    expect(card).toHaveTextContent('Started as an empty price list');
    // No version to compare with, so no count even when one is passed.
    expect(card).not.toHaveTextContent(/changes? from version/);
  });
});

describe('PriceBookVersions: nothing published', () => {
  it('says AI use cannot be charged and offers Start a draft', () => {
    render_({ versions: [] });

    const empty = screen.getByTestId('nothing-published');
    expect(empty).toHaveTextContent('No price list is published yet, so AI use cannot be charged.');
    expect(within(empty).getByRole('button', { name: 'Start a draft' })).toBeEnabled();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    // The one button is the empty state's: the header's appears once there is something.
    expect(screen.getAllByRole('button', { name: 'Start a draft' })).toHaveLength(1);
  });

  it('offers no second Start button beside a draft that already exists', () => {
    render_({ versions: [DRAFT] });

    const empty = screen.getByTestId('nothing-published');
    expect(empty).toHaveTextContent('AI use cannot be charged');
    expect(within(empty).queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Start a draft' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Start a draft' })).toBeDisabled();
  });
});
