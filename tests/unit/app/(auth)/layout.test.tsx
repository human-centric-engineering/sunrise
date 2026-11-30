// @vitest-environment happy-dom

/**
 * Auth layout brand slots (§90 t-1153, sunrise#1198)
 *
 * The layout renders the two fork-owned slots from
 * `components/brand/auth-brand.tsx`: `AuthBand` full width above the centred
 * column, and `AuthBrand` inside the column above the form. The slots are
 * mocked HOISTED and read a mutable holder, so one file covers both the
 * shipped default (nothing) and a fork that fills them. The real scaffold's
 * default is pinned in tests/unit/components/brand/auth-brand.test.tsx.
 *
 * @see app/(auth)/layout.tsx
 */

import { describe, it, expect, vi, afterEach } from 'vitest';

const slots = vi.hoisted(() => ({
  band: null as React.ReactNode,
  brand: null as React.ReactNode,
}));

vi.mock('@/components/brand/auth-brand', () => ({
  AuthBand: () => slots.band,
  AuthBrand: () => slots.brand,
}));

// Unrelated to the slots; the real toggle needs next-themes' provider.
vi.mock('@/components/theme-toggle', () => ({
  ThemeToggle: () => <button type="button">theme</button>,
}));

import { render, screen } from '@testing-library/react';
import AuthLayout from '@/app/(auth)/layout';

function renderLayout() {
  return render(
    <AuthLayout>
      <form aria-label="sign in" />
    </AuthLayout>
  );
}

afterEach(() => {
  slots.band = null;
  slots.brand = null;
});

describe('AuthLayout with the slots empty (the shipped default)', () => {
  it('renders the form as the only content of the centred column', () => {
    renderLayout();

    const column = screen.getByRole('form', { name: 'sign in' }).parentElement;
    expect(column).toHaveClass('w-full', 'max-w-md');
    expect(column?.children).toHaveLength(1);
  });

  it('adds nothing above the column: the page holds only the toggle and the centring row', () => {
    const { container } = renderLayout();

    const page = container.firstElementChild;
    expect(page?.children).toHaveLength(2);
    // The toggle is raised so a fork's band cannot paint over it.
    expect(page?.children[0]).toHaveClass('absolute', 'top-4', 'right-4', 'z-10');
    expect(page?.children[1]).toHaveClass('flex-1', 'items-center', 'justify-center');
  });
});

describe('AuthLayout with a fork filling the slots', () => {
  it('renders the band first on the page, above the toggle and the column', () => {
    slots.band = <div data-testid="band" />;
    const { container } = renderLayout();

    expect(container.firstElementChild?.firstElementChild).toBe(screen.getByTestId('band'));
    // The band sits outside the centred column.
    expect(screen.getByTestId('band').closest('.max-w-md')).toBeNull();
  });

  it('renders the brand inside the column, directly above the form', () => {
    slots.brand = <div data-testid="brand" />;
    renderLayout();

    const brand = screen.getByTestId('brand');
    const form = screen.getByRole('form', { name: 'sign in' });
    expect(brand.parentElement).toBe(form.parentElement);
    expect(brand.nextElementSibling).toBe(form);
  });

  it('renders both slots together', () => {
    slots.band = <div data-testid="band" />;
    slots.brand = <div data-testid="brand" />;
    const { container } = renderLayout();

    const band = screen.getByTestId('band');
    const brand = screen.getByTestId('brand');
    expect(container.firstElementChild?.firstElementChild).toBe(band);
    expect(band.closest('.max-w-md')).toBeNull();
    expect(brand.nextElementSibling).toBe(screen.getByRole('form', { name: 'sign in' }));
  });
});
