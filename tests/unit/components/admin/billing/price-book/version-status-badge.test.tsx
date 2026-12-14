// @vitest-environment happy-dom

/**
 * VersionStatusBadge (§144 t-1223) — a published version's status as a tag.
 *
 * @see components/admin/billing/price-book/version-status-badge.tsx
 */

import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';

import {
  shortUtcDate,
  VersionStatusBadge,
} from '@/components/admin/billing/price-book/version-status-badge';

describe('shortUtcDate', () => {
  it('prints the UTC calendar day, not the viewer-local one', () => {
    // 23:30 UTC on 31 Dec is already 1 Jan in zones east of UTC; the tag must not move.
    expect(shortUtcDate('2026-12-31T23:30:00.000Z')).toMatch(/^31 Dec 2026$/);
    expect(shortUtcDate('2027-01-01T00:00:00.000Z')).toMatch(/^1 Jan 2027$/);
  });
});

describe('VersionStatusBadge', () => {
  it('says when a version that has not started yet starts', () => {
    render(<VersionStatusBadge status={{ kind: 'starts', on: '2027-01-01T00:00:00.000Z' }} />);

    expect(screen.getByText('Starts 1 Jan 2027')).toBeInTheDocument();
  });

  it('says a version is in force', () => {
    render(<VersionStatusBadge status={{ kind: 'in_force' }} />);

    expect(screen.getByText('In force')).toBeInTheDocument();
    expect(screen.queryByText('Replaced')).not.toBeInTheDocument();
  });

  it('says a version is replaced', () => {
    render(<VersionStatusBadge status={{ kind: 'replaced' }} />);

    expect(screen.getByText('Replaced')).toBeInTheDocument();
    expect(screen.queryByText('In force')).not.toBeInTheDocument();
  });

  it('renders nothing for a version with no status (a draft has none)', () => {
    const { container } = render(<VersionStatusBadge status={undefined} />);

    expect(container).toBeEmptyDOMElement();
  });
});
