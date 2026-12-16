// @vitest-environment happy-dom

/**
 * AdminHeader (§111 t-813): names the org being acted in, at `multi` only.
 *
 * @see components/admin/admin-header.tsx
 */

import { beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';

import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
  AdminHeader,
  CATALOGUE_SEGMENTS,
  PAGELESS_ROUTES,
  SUNRISE_SEGMENT_LABELS,
} from '@/components/admin/admin-header';
import { ORG_TIER_ADMIN_PAGES } from '@/lib/auth/admin-tier';

const nav = vi.hoisted(() => ({ pathname: '/admin/members' }));
vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
}));

vi.mock('@/components/layouts/header-actions', () => ({
  HeaderActions: () => <div data-testid="header-actions" />,
}));

describe('AdminHeader', () => {
  beforeEach(() => {
    nav.pathname = '/admin/members';
  });

  it('names the org being acted in when orgName is given', () => {
    render(<AdminHeader orgTierPages={ORG_TIER_ADMIN_PAGES} orgName="Acme Ltd" />);

    const note = screen.getByText(/Acting in/);
    expect(note).toHaveTextContent('Acting in Acme Ltd');
    expect(screen.getByText('Acme Ltd')).toBeInTheDocument();
    expect(screen.getByTestId('header-actions')).toBeInTheDocument();
  });

  it('names no org on a platform page, which is install-wide', () => {
    nav.pathname = '/admin/users';
    render(<AdminHeader orgTierPages={ORG_TIER_ADMIN_PAGES} orgName="Acme Ltd" />);

    expect(screen.queryByText(/Acting in/)).not.toBeInTheDocument();
    expect(screen.getByTestId('header-actions')).toBeInTheDocument();
  });

  it('names the org on a fork’s page when the list the layout handed down has it (t-817)', () => {
    nav.pathname = '/admin/reports';
    render(
      <AdminHeader orgName="Acme Ltd" orgTierPages={[...ORG_TIER_ADMIN_PAGES, '/admin/reports']} />
    );

    expect(screen.getByText(/Acting in/)).toHaveTextContent('Acting in Acme Ltd');
  });

  it('carries the button that opens the sidebar as a menu on a phone (#1390)', () => {
    render(<AdminHeader orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    const button = screen.getByRole('button', { name: 'Open navigation' });
    expect(button).toHaveAttribute('aria-controls', 'admin-sidebar');
    // Hidden from `md` up, where the sidebar sits beside the page.
    expect(button).toHaveClass('md:hidden');
  });

  it('shows no acting-in text without orgName', () => {
    render(<AdminHeader orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    expect(screen.queryByText(/Acting in/)).not.toBeInTheDocument();
    expect(screen.getByTestId('header-actions')).toBeInTheDocument();
  });

  it('titles the page from the Members breadcrumb segment', () => {
    render(<AdminHeader orgTierPages={ORG_TIER_ADMIN_PAGES} />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Members');
  });

  // These pages draw no title of their own (#1444), so the strip must name
  // them or they read "Admin".
  it.each([
    ['/admin/billing', 'Billing'],
    ['/admin/domains', 'Domains'],
    ['/admin/subdomains', 'Subdomains'],
  ])('titles %s as %s', (pathname, title) => {
    nav.pathname = pathname;
    render(<AdminHeader orgTierPages={ORG_TIER_ADMIN_PAGES} />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(title);
  });

  // Every segment of every Sunrise admin page, read from the tree, so a page
  // added without a name fails here rather than reading "Admin" (#1444).
  // Dynamic segments (`[id]`) and route groups are a page's to name.
  it('names every static segment of every Sunrise admin page', () => {
    const segments = new Set<string>();
    const walk = (dir: string, trail: string[]) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full, [...trail, entry]);
        else if (entry === 'page.tsx') trail.forEach((s) => segments.add(s));
      }
    };
    walk(join(process.cwd(), 'app/admin'), []);
    const named = new Set([...CATALOGUE_SEGMENTS, ...Object.keys(SUNRISE_SEGMENT_LABELS)]);
    const statics = [...segments].filter((s) => !s.startsWith('[') && !s.startsWith('('));

    // The walk found the tree, so an empty list is not a pass.
    expect(statics).toEqual(expect.arrayContaining(['agents', 'knowledge', 'price-book']));
    expect(statics.filter((s) => !named.has(s))).toEqual([]);
  });

  // A folder with pages under it but none of its own would make its crumb a
  // link to a 404, so the strip shows it as text; the list must match the tree.
  it('lists exactly the Sunrise admin folders that have no page of their own', () => {
    const found: Array<{ path: string; except?: string[] }> = [];
    const walk = (dir: string, trail: string[]): boolean => {
      const entries = readdirSync(dir);
      const dirs = entries.filter((e) => statSync(join(dir, e)).isDirectory());
      const below = dirs.map((d) => walk(join(dir, d), [...trail, d])).some(Boolean);
      const own = entries.includes('page.tsx');
      if (!own && below && trail.length > 0) {
        const last = trail[trail.length - 1];
        const siblings = readdirSync(join(dir, '..')).filter(
          (e) => e !== last && !e.startsWith('[') && statSync(join(dir, '..', e)).isDirectory()
        );
        found.push(
          last.startsWith('[') && siblings.length > 0
            ? { path: trail.join('/'), except: siblings }
            : { path: trail.join('/') }
        );
      }
      return own || below;
    };
    walk(join(process.cwd(), 'app/admin'), []);

    const sort = (list: ReadonlyArray<{ path: string }>) =>
      [...list].sort((a, b) => a.path.localeCompare(b.path));
    expect(found.length).toBeGreaterThan(0);
    expect(sort(PAGELESS_ROUTES)).toEqual(sort(found));
  });

  it.each([
    ['/admin/orchestration/knowledge/doc-1/cleanup', 'doc-1', 'Knowledge Base'],
    ['/admin/orchestration/learn/patterns/3', 'Patterns', 'Learning'],
    ['/admin/orchestration/experiments/exp-1/compare', 'exp-1', 'Experiments'],
  ])('shows a folder with no page as text, not a link to a 404: %s', (pathname, text, parent) => {
    nav.pathname = pathname;
    render(<AdminHeader orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    const nav_ = screen.getByRole('navigation');
    expect(
      within(nav_)
        .getByText(new RegExp(`^${text}$`, 'i'))
        .closest('a')
    ).toBeNull();
    expect(within(nav_).getByRole('link', { name: parent })).toBeInTheDocument();
  });

  it('still links a static folder beside a pageless [id]', () => {
    nav.pathname = '/admin/orchestration/knowledge/tags/x';
    render(<AdminHeader orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    expect(screen.getByRole('link', { name: /tags/i })).toHaveAttribute(
      'href',
      '/admin/orchestration/knowledge/tags'
    );
  });

  it.each([
    ['/admin/orchestration/agents', 'Agents'],
    ['/admin/orchestration/knowledge', 'Knowledge Base'],
    ['/admin/orchestration/evaluations', 'Testing'],
    ['/admin/billing/price-book', 'Price list'],
  ])('titles the orchestration and price list page %s as %s', (pathname, title) => {
    nav.pathname = pathname;
    render(<AdminHeader orgTierPages={ORG_TIER_ADMIN_PAGES} />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(title);
  });

  it('links each breadcrumb but the last, and title-cases an unknown segment', () => {
    nav.pathname = '/admin/some-section';
    render(<AdminHeader orgTierPages={ORG_TIER_ADMIN_PAGES} />);

    expect(screen.getByRole('link', { name: 'Admin' })).toHaveAttribute('href', '/admin');
    expect(screen.queryByRole('link', { name: 'Some Section' })).not.toBeInTheDocument();
    expect(screen.getByText('Some Section')).toBeInTheDocument();
    // The title never adopts a title-cased guess: it could be a record id.
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Admin');
  });

  it('leaves out the acting org and the user actions when the band carries them (t-1152)', () => {
    render(<AdminHeader orgTierPages={ORG_TIER_ADMIN_PAGES} orgName="Acme Ltd" actionsInBand />);

    expect(screen.queryByText(/Acting in/)).not.toBeInTheDocument();
    expect(screen.queryByTestId('header-actions')).not.toBeInTheDocument();
    // The page's portal slot and the breadcrumbs stay.
    expect(document.getElementById('admin-header-slot')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Members');
  });

  it('prefers an explicit title and shows a description', () => {
    render(
      <AdminHeader
        orgTierPages={ORG_TIER_ADMIN_PAGES}
        title="Custom title"
        description="What this page is for"
      />
    );

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Custom title');
    expect(screen.getByText('What this page is for')).toBeInTheDocument();
  });
});
