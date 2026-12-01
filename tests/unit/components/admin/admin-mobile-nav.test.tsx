// @vitest-environment happy-dom

/**
 * The admin sidebar's phone menu state (#1390): the header's button opens it,
 * and without a provider it reads as closed.
 *
 * The sidebar's side (drawing, Escape, navigation) is in admin-sidebar.test.tsx.
 *
 * @see components/admin/admin-mobile-nav.tsx
 */

import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import {
  AdminMobileNavButton,
  AdminMobileNavProvider,
  useAdminMobileNav,
} from '@/components/admin/admin-mobile-nav';

function State() {
  const { open } = useAdminMobileNav();
  return <p data-testid="state">{open ? 'open' : 'closed'}</p>;
}

describe('AdminMobileNav', () => {
  it('opens from the button, shared with every reader under the provider', async () => {
    const user = userEvent.setup();
    render(
      <AdminMobileNavProvider>
        <AdminMobileNavButton />
        <State />
      </AdminMobileNavProvider>
    );
    expect(screen.getByTestId('state')).toHaveTextContent('closed');

    await user.click(screen.getByRole('button', { name: 'Open navigation' }));

    expect(screen.getByTestId('state')).toHaveTextContent('open');
    expect(screen.getByRole('button', { name: 'Open navigation' })).toHaveAttribute(
      'aria-expanded',
      'true'
    );
  });

  it('reads as closed, and the button does nothing, without a provider', async () => {
    const user = userEvent.setup();
    render(
      <>
        <AdminMobileNavButton />
        <State />
      </>
    );

    await user.click(screen.getByRole('button', { name: 'Open navigation' }));

    expect(screen.getByTestId('state')).toHaveTextContent('closed');
  });
});
