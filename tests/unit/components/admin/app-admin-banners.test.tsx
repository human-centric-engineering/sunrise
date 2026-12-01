// @vitest-environment happy-dom

/**
 * AppAdminBanners — draws the app's loaded admin banners (Sunrise Issue #1360).
 *
 * @see components/admin/app-admin-banners.tsx
 */

import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';

import { AppAdminBanners } from '@/components/admin/app-admin-banners';

describe('AppAdminBanners', () => {
  it('draws nothing when no banner has anything to say', () => {
    const { container } = render(<AppAdminBanners banners={[]} />);

    expect(container).toBeEmptyDOMElement();
  });

  it('draws each banner in the order given', () => {
    render(
      <AppAdminBanners
        banners={[
          { id: 'trial', node: <div data-testid="banner">Trial ends 12 March</div> },
          { id: 'overdue', node: <div data-testid="banner">Payment overdue</div> },
        ]}
      />
    );

    expect(screen.getAllByTestId('banner').map((el) => el.textContent)).toEqual([
      'Trial ends 12 March',
      'Payment overdue',
    ]);
  });
});
