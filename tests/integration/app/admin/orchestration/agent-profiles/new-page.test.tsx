// @vitest-environment happy-dom

/**
 * Integration Test: Admin Orchestration — New Agent Profile Page
 *
 * Server component at `app/admin/orchestration/agent-profiles/new/page.tsx`.
 *
 * Thin shell that renders <AgentProfileForm mode="create" /> wrapped in a
 * breadcrumb nav. Confirms the form mounts and the nav points back to
 * the list.
 *
 * @see app/admin/orchestration/agent-profiles/new/page.tsx
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  useRouter: vi.fn(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() })),
  useSearchParams: vi.fn(() => new URLSearchParams()),
  usePathname: vi.fn(() => '/admin/orchestration/agent-profiles/new'),
}));

vi.mock('@/lib/api/client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
  APIClientError: class APIClientError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'APIClientError';
    }
  },
}));

describe('NewAgentProfilePage (server component)', () => {
  it('draws no breadcrumb of its own: the header strip holds the trail (#1444)', async () => {
    const { default: Page } = await import('@/app/admin/orchestration/agent-profiles/new/page');

    render(Page());

    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    // Breadcrumb link back to the list.
    expect(screen.queryByRole('link', { name: /agent profiles/i })).not.toBeInTheDocument();
    // CTA on the form is "Create profile" (create mode).
    expect(screen.getByRole('button', { name: /create profile/i })).toBeInTheDocument();
  });
});
