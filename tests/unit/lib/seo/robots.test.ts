/**
 * appDisallowedPathsToUse — the check on an app's robots.txt paths (#683).
 *
 * @see lib/seo/robots.ts
 */

import { describe, it, expect } from 'vitest';

import { appDisallowedPathsToUse, CORE_DISALLOWED_PATHS } from '@/lib/seo/robots';

describe('appDisallowedPathsToUse', () => {
  it('keeps /-prefixed paths in order, trailing slash and all', () => {
    expect(appDisallowedPathsToUse(['/s/', '/s', '/private'])).toEqual(['/s/', '/s', '/private']);
  });

  it('drops "/" alone, which would block the whole site', () => {
    expect(appDisallowedPathsToUse(['/', '/s/'])).toEqual(['/s/']);
  });

  it('drops an empty entry, one without a leading slash, and one with whitespace', () => {
    expect(
      appDisallowedPathsToUse(['', 's/', 'https://x.example/', '/a b', ' /s/', '/ok'])
    ).toEqual(['/ok']);
  });

  it('repeats no path, core’s or the app’s', () => {
    expect(appDisallowedPathsToUse(['/admin/', '/s/', '/s/'])).toEqual(['/s/']);
    expect(CORE_DISALLOWED_PATHS).toContain('/admin/');
  });
});
