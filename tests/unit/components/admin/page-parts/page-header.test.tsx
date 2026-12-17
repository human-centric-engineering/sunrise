// @vitest-environment happy-dom

/**
 * Tests: PageHeader — the row above an admin page's cards (#1444)
 *
 * It has no title of its own (the header strip is the page's one title), a
 * link to another page is a visible button and never a ⋯ menu item, and the
 * ⋯ menu appears only for two or more secondary actions.
 *
 * @see components/admin/page-parts/page-header.tsx
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { PageHeader } from '@/components/admin/page-parts/page-header';

describe('PageHeader', () => {
  it('shows its one line and draws no heading', () => {
    render(<PageHeader description="Toggle features on or off." />);

    expect(screen.getByText('Toggle features on or off.')).toBeInTheDocument();
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
  });

  it('puts what the line has no room for behind an ⓘ that opens it', async () => {
    const user = userEvent.setup();
    render(
      <PageHeader
        description="View recent logs."
        help={{ title: 'Where logs are kept', body: 'In memory, until a restart.' }}
      />
    );

    expect(screen.queryByText('In memory, until a restart.')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'About this page: Where logs are kept' }));

    expect(await screen.findByText('In memory, until a restart.')).toBeInTheDocument();
  });

  it('draws a link to another page as a visible link, not a menu item', () => {
    render(
      <PageHeader
        description="Members."
        links={[{ label: 'See roles and access', href: '/admin/access' }]}
      />
    );

    expect(screen.getByRole('link', { name: 'See roles and access' })).toHaveAttribute(
      'href',
      '/admin/access'
    );
    expect(screen.queryByRole('button', { name: 'More actions' })).not.toBeInTheDocument();
  });

  it('draws one secondary action as a plain button, with no ⋯ menu', async () => {
    const onSelect = vi.fn();
    const user = userEvent.setup();
    render(<PageHeader description="Flags." menu={[{ label: 'Export', onSelect }]} />);

    expect(screen.queryByRole('button', { name: 'More actions' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Export' }));

    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('puts two or more secondary actions in a ⋯ menu after the main action', async () => {
    const onExport = vi.fn();
    const user = userEvent.setup();
    render(
      <PageHeader
        description="Flags."
        action={<button type="button">Create Flag</button>}
        menu={[
          { label: 'Export', onSelect: onExport },
          { label: 'Import', onSelect: vi.fn() },
        ]}
      />
    );

    const create = screen.getByRole('button', { name: 'Create Flag' });
    const more = screen.getByRole('button', { name: 'More actions' });
    // The menu comes last in the row.
    expect(create.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Export' })).not.toBeInTheDocument();

    await user.click(more);
    await user.click(await screen.findByRole('menuitem', { name: 'Export' }));

    expect(onExport).toHaveBeenCalledTimes(1);
  });

  it('draws no button row when it has nothing to offer', () => {
    render(<PageHeader description="Just a line." />);

    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
});
