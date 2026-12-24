/**
 * @see lib/logging/request-id.ts
 */

import { describe, expect, it } from 'vitest';

import { generateRequestId } from '@/lib/logging/context';
import { acceptRequestId } from '@/lib/logging/request-id';

describe('acceptRequestId', () => {
  it.each([
    ['a UUID', '3f2b8c1e-9a4d-4c77-8f10-2b6de0a5c913'],
    ['a load balancer trace', 'Root=1-67891233-abcdef012345678912345678'],
    ['a W3C traceparent', '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'],
    ['the longest allowed', 'a'.repeat(128)],
  ])('keeps %s', (_name, id) => {
    expect(acceptRequestId(id)).toBe(id);
  });

  it('keeps every id Sunrise makes', () => {
    for (let i = 0; i < 200; i++) {
      const id = generateRequestId();
      expect(acceptRequestId(id)).toBe(id);
    }
  });

  it.each([
    ['missing', null],
    ['undefined', undefined],
    ['empty', ''],
    ['a sentence', 'all is well'],
    ['a link', 'https://x.test/a'],
    ['markup', '<b>x</b>'],
    ['a second line', 'abc\n'],
    ['two joined headers', 'abc, def'],
    ['one character too long', 'a'.repeat(129)],
  ])('refuses one that is %s', (_name, value) => {
    expect(acceptRequestId(value)).toBeUndefined();
  });
});
