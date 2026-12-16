// @vitest-environment happy-dom

/**
 * Tests: SectionCard and TableCard — how an admin page groups what it shows (#1444)
 *
 * A titled card is a region named by its title; a table card names its
 * region for a screen reader and places the toolbar above the table and the
 * paging below it. Both draw only from theme tokens.
 *
 * @see components/admin/page-parts/section-card.tsx
 * @see components/admin/page-parts/table-card.tsx
 */
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';

import { SectionCard } from '@/components/admin/page-parts/section-card';
import { TableCard } from '@/components/admin/page-parts/table-card';

describe('SectionCard', () => {
  it('is a region named by its title, with its description and own action', () => {
    render(
      <SectionCard
        title="Limits"
        titleId="limits-heading"
        description="What this org may use."
        action={<button type="button">Reset</button>}
      >
        <p>Body</p>
      </SectionCard>
    );

    const region = screen.getByRole('region', { name: 'Limits' });
    expect(region).toContainElement(screen.getByRole('heading', { level: 2, name: 'Limits' }));
    expect(region).toHaveTextContent('What this org may use.');
    expect(region).toContainElement(screen.getByRole('button', { name: 'Reset' }));
    expect(region).toHaveTextContent('Body');
  });

  it('is a region named by its title even when no titleId is given', () => {
    render(<SectionCard title="Plan">Body</SectionCard>);

    expect(screen.getByRole('region', { name: 'Plan' })).toBeInTheDocument();
  });

  it('is named by a heading its body draws, through labelledBy', () => {
    render(
      <SectionCard labelledBy="lists-heading">
        <h2 id="lists-heading">Lists</h2>
      </SectionCard>
    );

    expect(screen.getByRole('region', { name: 'Lists' })).toBeInTheDocument();
  });

  it('draws only from theme tokens, so a fork restyles it from its brand theme', () => {
    render(<SectionCard as="div">Body</SectionCard>);

    const card = screen.getByText('Body').closest('[data-page-part="section-card"]');
    expect(card).toHaveClass('bg-card', 'text-card-foreground', 'border');
    expect(card?.className).not.toMatch(/\b(bg|text|border)-(white|gray|slate|zinc|blue)/);
  });

  it('pads its body unless flush', () => {
    const { rerender } = render(<SectionCard as="div">Body</SectionCard>);
    expect(screen.getByText('Body')).toHaveClass('p-4');

    rerender(
      <SectionCard as="div" flush>
        Body
      </SectionCard>
    );
    expect(screen.getByText('Body')).not.toHaveClass('p-4');
  });

  it('as a div with no title, names no region and draws no heading', () => {
    render(<SectionCard as="div">Body</SectionCard>);

    expect(screen.getByText('Body')).toBeInTheDocument();
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
  });
});

describe('TableCard', () => {
  it('names the table region and places the toolbar above and the paging below', () => {
    render(
      <TableCard label="Users" toolbar={<input aria-label="Search users" />} footer="Page 1 of 2">
        <table>
          <tbody>
            <tr>
              <td>Alice</td>
            </tr>
          </tbody>
        </table>
      </TableCard>
    );

    const region = screen.getByRole('region', { name: 'Users' });
    const search = screen.getByRole('textbox', { name: 'Search users' });
    const table = screen.getByRole('table');
    const footer = screen.getByText('Page 1 of 2');
    expect(region).toContainElement(search);
    expect(region).toContainElement(table);
    expect(search.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(table.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('with a title, is a titled section around the table', () => {
    render(
      <TableCard label="Held names" title="Released names" description="Held for 90 days.">
        <table />
      </TableCard>
    );

    expect(screen.getByRole('heading', { level: 2, name: 'Released names' })).toBeInTheDocument();
    expect(screen.getByText('Held for 90 days.')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Held names' })).toBeInTheDocument();
  });
});
