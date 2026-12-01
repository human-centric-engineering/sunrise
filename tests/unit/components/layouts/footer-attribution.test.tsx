// @vitest-environment happy-dom

/**
 * FooterAttribution — the footer line both footers draw (#561, #1389).
 *
 * @see components/layouts/footer-attribution.tsx
 */

import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';

import { FooterAttribution } from '@/components/layouts/footer-attribution';

describe('FooterAttribution', () => {
  it('draws a string as plain text, with no link', () => {
    const { container } = render(<FooterAttribution line="© 2026 Acme Ltd" className="text-sm" />);

    const p = container.querySelector('p');
    expect(p).toHaveTextContent('© 2026 Acme Ltd');
    expect(p).toHaveClass('text-sm');
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('draws a list in order, text as text and each part with an href as a link', () => {
    const { container } = render(
      <FooterAttribution
        line={[
          'Made by ',
          { label: 'Acme', href: 'https://acme.example' },
          ' for ',
          { label: 'the co-op', href: '/about' },
        ]}
      />
    );

    expect(container.querySelector('p')).toHaveTextContent('Made by Acme for the co-op');
    const links = screen.getAllByRole('link');
    expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Acme', 'https://acme.example'],
      ['the co-op', '/about'],
    ]);
  });
});
