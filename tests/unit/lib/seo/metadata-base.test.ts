/**
 * resolveMetadataBase (t-1167, Sunrise Issue #1205): the root metadata's
 * base URL, from NEXT_PUBLIC_APP_URL.
 *
 * @see lib/seo/metadata-base.ts · app/layout.tsx
 */
import { describe, it, expect } from 'vitest';
import { resolveMetadataBase } from '@/lib/seo/metadata-base';

describe('resolveMetadataBase', () => {
  it('uses the configured app URL', () => {
    expect(resolveMetadataBase('https://app.example.com').href).toBe('https://app.example.com/');
  });

  it('keeps a path on the configured URL', () => {
    expect(resolveMetadataBase('https://example.com/app').href).toBe('https://example.com/app');
  });

  it('trims surrounding whitespace', () => {
    expect(resolveMetadataBase('  https://app.example.com \n').href).toBe(
      'https://app.example.com/'
    );
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['blank', '   '],
  ])('falls back to localhost when %s', (_label, value) => {
    expect(resolveMetadataBase(value).href).toBe('http://localhost:3000/');
  });

  it('throws, naming the variable, when the value is not a URL', () => {
    expect(() => resolveMetadataBase('app.example.com')).toThrow(
      'NEXT_PUBLIC_APP_URL is not a valid URL: "app.example.com"'
    );
  });
});
