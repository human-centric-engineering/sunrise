// @vitest-environment happy-dom

/**
 * Admin band ships empty (§90 t-1152, sunrise#1392)
 *
 * `components/brand/admin-band.tsx` is a fork-owned scaffold. Sunrise ships
 * the band rendering nothing and its switch off, so an install that never
 * fills it gets the admin console exactly as before, header actions included.
 *
 * FORK NOTE: a fork that fills the band, or turns the switch on, is expected
 * to fail the matching case here. Pin your new value rather than deleting the
 * case, so whatever you have NOT changed keeps its guard.
 *
 * @see components/brand/admin-band.tsx
 */

import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { AdminBand, adminBandCarriesHeaderActions } from '@/components/brand/admin-band';

describe('admin band, as shipped', () => {
  it('renders nothing with an org name', () => {
    const { container } = render(
      <AdminBand orgName="Acme Ltd" orgTierPages={['/admin/members']} />
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing without one', () => {
    const { container } = render(<AdminBand orgTierPages={['/admin/members']} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('leaves the user actions in the admin header', () => {
    expect(adminBandCarriesHeaderActions).toBe(false);
  });
});
