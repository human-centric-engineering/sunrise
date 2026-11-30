// @vitest-environment happy-dom

/**
 * ActingOrgLabel (§111 t-813, t-1152): names the org being acted in on
 * org-tier pages only. The admin header renders it, and a fork's admin band
 * renders it in the header's place.
 *
 * @see components/admin/acting-org-label.tsx
 */

import { beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

import { ActingOrgLabel } from '@/components/admin/acting-org-label';
import { ORG_TIER_ADMIN_PAGES } from '@/lib/auth/admin-tier';

const nav = vi.hoisted(() => ({ pathname: '/admin/members' }));
vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
}));

describe('ActingOrgLabel', () => {
  beforeEach(() => {
    nav.pathname = '/admin/members';
  });

  it('names the org on an org-tier page', () => {
    render(<ActingOrgLabel orgName="Acme Ltd" orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    expect(screen.getByText(/Acting in/)).toHaveTextContent('Acting in Acme Ltd');
  });

  it('renders nothing on a platform page, which is install-wide', () => {
    nav.pathname = '/admin/users';
    const { container } = render(
      <ActingOrgLabel orgName="Acme Ltd" orgTierPages={ORG_TIER_ADMIN_PAGES} />
    );

    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing without an org name, as at single', () => {
    const { container } = render(<ActingOrgLabel orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    expect(container).toBeEmptyDOMElement();
  });
});
