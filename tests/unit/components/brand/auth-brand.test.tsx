// @vitest-environment happy-dom

/**
 * Sign-in brand slots ship empty (§90 t-1153, sunrise#1198)
 *
 * `components/brand/auth-brand.tsx` is a fork-owned scaffold. Sunrise ships
 * both slots rendering nothing, so an install that never fills them gets the
 * auth pages exactly as before.
 *
 * FORK NOTE: a fork that fills a slot is expected to fail its case here. Pin
 * what your slot now renders rather than deleting the case, so the slot you
 * have NOT filled keeps its guard.
 *
 * @see components/brand/auth-brand.tsx
 */

import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { AuthBand, AuthBrand } from '@/components/brand/auth-brand';

describe('auth brand slots, as shipped', () => {
  it('AuthBand renders nothing', () => {
    const { container } = render(<AuthBand />);
    expect(container).toBeEmptyDOMElement();
  });

  it('AuthBrand renders nothing', () => {
    const { container } = render(<AuthBrand />);
    expect(container).toBeEmptyDOMElement();
  });
});
