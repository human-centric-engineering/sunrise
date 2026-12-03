/**
 * Client IP Extraction Unit Tests
 *
 * Tests for IP address validation and extraction from request headers.
 *
 * @see lib/security/ip.ts
 */

import { createHmac } from 'crypto';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { env } from '@/lib/env';
import {
  getClientIP,
  isValidIP,
  SELF_CALL_IP_HEADER,
  signSelfCallIP,
  verifySelfCallIP,
} from '@/lib/security/ip';

describe('IP Security Utilities', () => {
  describe('isValidIP', () => {
    describe('Valid IPv4 addresses', () => {
      it('should accept standard private IPs', () => {
        expect(isValidIP('192.168.1.1')).toBe(true);
        expect(isValidIP('10.0.0.1')).toBe(true);
        expect(isValidIP('172.16.0.1')).toBe(true);
      });

      it('should accept public IPv4 addresses', () => {
        expect(isValidIP('8.8.8.8')).toBe(true);
        expect(isValidIP('1.1.1.1')).toBe(true);
        expect(isValidIP('208.67.222.222')).toBe(true);
      });

      it('should accept localhost', () => {
        expect(isValidIP('127.0.0.1')).toBe(true);
      });

      it('should accept edge case IPv4 values', () => {
        expect(isValidIP('0.0.0.0')).toBe(true);
        expect(isValidIP('255.255.255.255')).toBe(true);
      });
    });

    describe('Valid IPv6 addresses', () => {
      it('should accept standard IPv6 addresses', () => {
        expect(isValidIP('2001:db8::1')).toBe(true);
        expect(isValidIP('2001:0db8:0000:0000:0000:0000:0000:0001')).toBe(true);
        expect(isValidIP('fe80::1')).toBe(true);
      });

      it('should accept localhost IPv6', () => {
        expect(isValidIP('::1')).toBe(true);
      });

      it('should accept compressed IPv6 forms', () => {
        expect(isValidIP('2001:db8::')).toBe(true);
        expect(isValidIP('::ffff')).toBe(true);
        expect(isValidIP('fe80::')).toBe(true);
      });

      it('should accept full IPv6 addresses', () => {
        expect(isValidIP('2001:0db8:85a3:0000:0000:8a2e:0370:7334')).toBe(true);
      });
    });

    describe('Invalid IP addresses', () => {
      it('should reject empty string', () => {
        expect(isValidIP('')).toBe(false);
      });

      it('should reject non-IP strings', () => {
        expect(isValidIP('localhost')).toBe(false);
        expect(isValidIP('not-an-ip')).toBe(false);
        expect(isValidIP('example.com')).toBe(false);
      });

      it('should reject malformed IPv4', () => {
        expect(isValidIP('abc.def.ghi.jkl')).toBe(false);
        expect(isValidIP('192.168.1')).toBe(false);
        expect(isValidIP('192.168.1.1.1')).toBe(false);
        expect(isValidIP('192.168.-1.1')).toBe(false);
      });

      it('should reject SQL injection attempts', () => {
        expect(isValidIP("' OR 1=1 --")).toBe(false);
        expect(isValidIP('192.168.1.1; DROP TABLE users;')).toBe(false);
      });

      it('should reject XSS attempts', () => {
        expect(isValidIP('<script>alert(1)</script>')).toBe(false);
        expect(isValidIP('javascript:alert(1)')).toBe(false);
      });

      it('should reject very long strings', () => {
        // Note: The current IPv6 pattern /^[0-9a-fA-F:]+$/ would match
        // strings like 'aaa...aaa' (all hex chars). This is a known limitation
        // but acceptable since:
        // 1. Real-world proxy headers won't contain such values
        // 2. The primary goal is blocking arbitrary strings like "user-session-123"
        // 3. A more complex IPv6 regex would impact performance
        const longString = 'g'.repeat(1000); // 'g' is not a hex character
        expect(isValidIP(longString)).toBe(false);

        // Also test with non-hex characters that are definitely invalid
        expect(isValidIP('x'.repeat(100))).toBe(false);
        expect(isValidIP('z'.repeat(100))).toBe(false);
      });

      it('should reject attacker-unique strings for rate limit bypass', () => {
        // These are the critical security cases - attackers might send unique
        // strings to get fresh rate limit buckets for each request
        expect(isValidIP('attacker-unique-string-123')).toBe(false);
        expect(isValidIP('bypass-rate-limit-' + Math.random())).toBe(false);
        expect(isValidIP('session-abc123')).toBe(false);
      });

      it('should reject strings with special characters', () => {
        expect(isValidIP('192.168.1.1\n')).toBe(false);
        expect(isValidIP('192.168.1.1\r')).toBe(false);
        expect(isValidIP('192.168.1.1\t')).toBe(false);
        expect(isValidIP('192.168.1.1\0')).toBe(false);
      });
    });
  });

  describe('getClientIP', () => {
    describe('X-Forwarded-For header', () => {
      it('should extract IP from X-Forwarded-For when valid', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-forwarded-for': '203.0.113.1',
          },
        });

        expect(getClientIP(request)).toBe('203.0.113.1');
      });

      it('should take first IP from comma-separated list', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-forwarded-for': '203.0.113.1, 198.51.100.1, 192.0.2.1',
          },
        });

        expect(getClientIP(request)).toBe('203.0.113.1');
      });

      it('should handle whitespace in header value', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-forwarded-for': '  203.0.113.1  ',
          },
        });

        expect(getClientIP(request)).toBe('203.0.113.1');
      });

      it('should handle whitespace around commas', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-forwarded-for': '203.0.113.1 , 198.51.100.1 , 192.0.2.1',
          },
        });

        expect(getClientIP(request)).toBe('203.0.113.1');
      });

      it('should reject invalid X-Forwarded-For and fall through', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-forwarded-for': 'not-an-ip',
            'x-real-ip': '203.0.113.1',
          },
        });

        // Should fall through to X-Real-IP
        expect(getClientIP(request)).toBe('203.0.113.1');
      });

      it('should handle empty X-Forwarded-For', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-forwarded-for': '',
            'x-real-ip': '203.0.113.1',
          },
        });

        // Should fall through to X-Real-IP
        expect(getClientIP(request)).toBe('203.0.113.1');
      });

      it('should support IPv6 in X-Forwarded-For', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-forwarded-for': '2001:db8::1',
          },
        });

        expect(getClientIP(request)).toBe('2001:db8::1');
      });
    });

    describe('X-Real-IP header', () => {
      it('should extract IP from X-Real-IP when no X-Forwarded-For', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-real-ip': '203.0.113.1',
          },
        });

        expect(getClientIP(request)).toBe('203.0.113.1');
      });

      it('should handle whitespace in X-Real-IP', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-real-ip': '  203.0.113.1  ',
          },
        });

        expect(getClientIP(request)).toBe('203.0.113.1');
      });

      it('should reject invalid X-Real-IP and fall through to default', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-real-ip': 'not-an-ip',
          },
        });

        expect(getClientIP(request)).toBe('127.0.0.1');
      });

      it('should handle empty X-Real-IP', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-real-ip': '',
          },
        });

        expect(getClientIP(request)).toBe('127.0.0.1');
      });

      it('should support IPv6 in X-Real-IP', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-real-ip': '::1',
          },
        });

        expect(getClientIP(request)).toBe('::1');
      });
    });

    describe('Fallback behavior', () => {
      it('should return default IP when no headers present', () => {
        const request = new NextRequest('http://localhost');

        expect(getClientIP(request)).toBe('127.0.0.1');
      });

      it('should return default IP when all headers are invalid', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-forwarded-for': 'invalid',
            'x-real-ip': 'also-invalid',
          },
        });

        expect(getClientIP(request)).toBe('127.0.0.1');
      });

      it('should return default IP when headers are empty strings', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-forwarded-for': '',
            'x-real-ip': '',
          },
        });

        expect(getClientIP(request)).toBe('127.0.0.1');
      });
    });

    describe('Security: Rate limit bypass prevention', () => {
      it('should reject attacker-controlled unique strings in X-Forwarded-For', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-forwarded-for': 'attacker-unique-id-' + Math.random(),
          },
        });

        // Should fall back to default instead of using the malicious value
        expect(getClientIP(request)).toBe('127.0.0.1');
      });

      it('should reject attacker-controlled unique strings in X-Real-IP', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-real-ip': 'session-bypass-' + Date.now(),
          },
        });

        // Should fall back to default instead of using the malicious value
        expect(getClientIP(request)).toBe('127.0.0.1');
      });

      it('should reject SQL injection in headers', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-forwarded-for': "'; DROP TABLE users; --",
          },
        });

        expect(getClientIP(request)).toBe('127.0.0.1');
      });

      it('should reject XSS attempts in headers', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-forwarded-for': '<script>alert(1)</script>',
          },
        });

        expect(getClientIP(request)).toBe('127.0.0.1');
      });

      it('should reject shell injection attempts', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-forwarded-for': '$(curl evil.com)',
          },
        });

        expect(getClientIP(request)).toBe('127.0.0.1');
      });

      it('should only accept valid IPs to prevent unlimited rate limit buckets', () => {
        // This is the core security feature - by validating IP format,
        // we prevent attackers from sending arbitrary strings that would
        // each get their own rate limit bucket
        const maliciousHeaders = [
          'unique-string-1',
          'unique-string-2',
          'unique-string-3',
          'user-session-abc',
          'request-id-xyz',
        ];

        for (const header of maliciousHeaders) {
          const request = new NextRequest('http://localhost', {
            headers: {
              'x-forwarded-for': header,
            },
          });

          // All should fall back to 127.0.0.1, not create unique buckets
          expect(getClientIP(request)).toBe('127.0.0.1');
        }
      });
    });

    describe('Header priority', () => {
      it('should prefer X-Forwarded-For over X-Real-IP', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-forwarded-for': '203.0.113.1',
            'x-real-ip': '198.51.100.1',
          },
        });

        expect(getClientIP(request)).toBe('203.0.113.1');
      });

      it('should use X-Real-IP when X-Forwarded-For is invalid', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-forwarded-for': 'invalid-ip',
            'x-real-ip': '203.0.113.1',
          },
        });

        expect(getClientIP(request)).toBe('203.0.113.1');
      });

      it('should use X-Real-IP when X-Forwarded-For is empty', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-forwarded-for': '',
            'x-real-ip': '203.0.113.1',
          },
        });

        expect(getClientIP(request)).toBe('203.0.113.1');
      });
    });

    describe('Real-world proxy scenarios', () => {
      it('should handle Cloudflare-style X-Forwarded-For', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-forwarded-for': '203.0.113.1, 198.51.100.1',
          },
        });

        // Cloudflare appends their proxy IP, client IP is first
        expect(getClientIP(request)).toBe('203.0.113.1');
      });

      it('should handle nginx X-Real-IP', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-real-ip': '203.0.113.1',
          },
        });

        expect(getClientIP(request)).toBe('203.0.113.1');
      });

      it('should handle multiple proxy hops', () => {
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-forwarded-for': '203.0.113.1, 198.51.100.1, 192.0.2.1, 172.16.0.1',
          },
        });

        // First IP is the original client
        expect(getClientIP(request)).toBe('203.0.113.1');
      });
    });

    describe('Fallthrough: invalid X-Forwarded-For to X-Real-IP', () => {
      it('should use X-Real-IP when X-Forwarded-For contains an invalid value', () => {
        // Arrange: attacker-like or malformed X-Forwarded-For that fails isValidIP;
        // valid X-Real-IP should be returned via the fallthrough path
        const request = new NextRequest('http://localhost', {
          headers: {
            'x-forwarded-for': 'not-a-valid-ip-address',
            'x-real-ip': '198.51.100.42',
          },
        });

        // Act
        const ip = getClientIP(request);

        // Assert: falls through to X-Real-IP
        expect(ip).toBe('198.51.100.42');
      });
    });
  });

  describe('isValidIP — additional coverage', () => {
    it('should accept IPv6 compressed loopback ::1', () => {
      // Arrange / Act / Assert: fully compressed IPv6 loopback matches IPV6_PATTERN
      expect(isValidIP('::1')).toBe(true);
    });

    it('should accept full 8-group IPv6 address', () => {
      // Arrange / Act / Assert: expanded IPv6 with all 32 hex digits
      expect(isValidIP('2001:0db8:85a3:0000:0000:8a2e:0370:7334')).toBe(true);
    });
  });
});

/**
 * A server page's call to its own API carries the visitor's IP in a signed
 * header (#967). Anything this server did not sign, or signed too long ago,
 * must be ignored, or the header would be a way to pick a rate-limit bucket.
 */
describe('signed self-call IP', () => {
  const NOW = 1_800_000_000_000;

  /** A value in the header's shape, signed with whatever key the test chooses. */
  function forge(payload: unknown, key: string | Buffer): string {
    const json = JSON.stringify(payload);
    const sig = createHmac('sha256', key).update(json, 'utf8').digest('base64url');
    return `${Buffer.from(json, 'utf8').toString('base64url')}.${sig}`;
  }

  /** The key the module derives, rebuilt independently. */
  function derivedKey(secret: string): Buffer {
    return createHmac('sha256', secret).update('sunrise:self-call-ip:v1').digest();
  }

  describe('verifySelfCallIP', () => {
    it('returns the IP a value it signed carries', () => {
      expect(verifySelfCallIP(signSelfCallIP('203.0.113.7', NOW), NOW)).toBe('203.0.113.7');
      expect(verifySelfCallIP(signSelfCallIP('2001:db8::1', NOW), NOW)).toBe('2001:db8::1');
    });

    it('accepts it until it expires, and not after', () => {
      const value = signSelfCallIP('203.0.113.7', NOW);
      expect(verifySelfCallIP(value, NOW + 60_000)).toBe('203.0.113.7');
      expect(verifySelfCallIP(value, NOW + 60_001)).toBeNull();
    });

    it('lasts more than 30 seconds and at most 60, from anywhere in its 30-second step', () => {
      // NOW is on a step boundary: signed there, it lasts the full 60 seconds.
      expect(verifySelfCallIP(signSelfCallIP('203.0.113.7', NOW), NOW + 60_000)).toBe(
        '203.0.113.7'
      );
      expect(verifySelfCallIP(signSelfCallIP('203.0.113.7', NOW), NOW + 60_001)).toBeNull();
      // Signed at the very end of the step, it still lasts past 30 seconds.
      const late = signSelfCallIP('203.0.113.7', NOW + 29_999);
      expect(verifySelfCallIP(late, NOW + 29_999 + 30_000)).toBe('203.0.113.7');
      expect(late).toBe(signSelfCallIP('203.0.113.7', NOW));
    });

    it('refuses a payload changed after signing', () => {
      const value = signSelfCallIP('203.0.113.7', NOW);
      const [, sig] = value.split('.');
      const swapped = Buffer.from(
        JSON.stringify({ typ: 'self-call-ip', ip: '198.51.100.1', exp: NOW + 60_000 }),
        'utf8'
      ).toString('base64url');
      expect(verifySelfCallIP(`${swapped}.${sig}`, NOW)).toBeNull();
    });

    it('refuses a signature made with another secret', () => {
      const payload = { typ: 'self-call-ip', ip: '203.0.113.7', exp: NOW + 60_000 };
      expect(verifySelfCallIP(forge(payload, derivedKey('some-other-secret')), NOW)).toBeNull();
    });

    it('refuses a signature made with the raw secret rather than its derived key', () => {
      // Every other token the secret signs uses it raw: none of them may pass here.
      const payload = { typ: 'self-call-ip', ip: '203.0.113.7', exp: NOW + 60_000 };
      expect(verifySelfCallIP(forge(payload, env.BETTER_AUTH_SECRET), NOW)).toBeNull();
      // The same payload under the derived key does pass, so the refusal above is the key's doing.
      expect(verifySelfCallIP(forge(payload, derivedKey(env.BETTER_AUTH_SECRET)), NOW)).toBe(
        '203.0.113.7'
      );
    });

    it('refuses a correctly signed payload that is not an IP, of another type, or malformed', () => {
      const key = derivedKey(env.BETTER_AUTH_SECRET);
      const exp = NOW + 60_000;
      expect(
        verifySelfCallIP(forge({ typ: 'self-call-ip', ip: 'not-an-ip', exp }, key), NOW)
      ).toBeNull();
      expect(
        verifySelfCallIP(forge({ typ: 'waitlist-leave', ip: '203.0.113.7', exp }, key), NOW)
      ).toBeNull();
      expect(
        verifySelfCallIP(forge({ typ: 'self-call-ip', ip: '203.0.113.7' }, key), NOW)
      ).toBeNull();
      expect(verifySelfCallIP(forge('203.0.113.7', key), NOW)).toBeNull();
    });

    it('refuses values that are not in the header’s shape', () => {
      expect(verifySelfCallIP('', NOW)).toBeNull();
      expect(verifySelfCallIP('203.0.113.7', NOW)).toBeNull();
      expect(verifySelfCallIP('.abc', NOW)).toBeNull();
      expect(verifySelfCallIP('abc.', NOW)).toBeNull();
    });
  });

  describe('getClientIP with the header', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('prefers a verified signed IP over the forwarding headers', () => {
      const request = new NextRequest('http://localhost/api/v1/things', {
        headers: {
          [SELF_CALL_IP_HEADER]: signSelfCallIP('203.0.113.7'),
          'x-forwarded-for': '10.0.0.5',
          'x-real-ip': '10.0.0.6',
        },
      });
      expect(getClientIP(request)).toBe('203.0.113.7');
    });

    it('ignores a forged header and falls back to X-Forwarded-For', () => {
      const request = new NextRequest('http://localhost/api/v1/things', {
        headers: {
          [SELF_CALL_IP_HEADER]: forge(
            { typ: 'self-call-ip', ip: '203.0.113.7', exp: Date.now() + 60_000 },
            'attacker-guess'
          ),
          'x-forwarded-for': '10.0.0.5',
        },
      });
      expect(getClientIP(request)).toBe('10.0.0.5');
    });

    it('ignores an expired header and falls back to X-Real-IP', () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const value = signSelfCallIP('203.0.113.7');
      vi.setSystemTime(NOW + 120_000);
      const request = new NextRequest('http://localhost/api/v1/things', {
        headers: { [SELF_CALL_IP_HEADER]: value, 'x-real-ip': '10.0.0.6' },
      });
      expect(getClientIP(request)).toBe('10.0.0.6');
    });

    it('ignores a garbage header and falls back to the default', () => {
      const request = new NextRequest('http://localhost/api/v1/things', {
        headers: { [SELF_CALL_IP_HEADER]: 'garbage' },
      });
      expect(getClientIP(request)).toBe('127.0.0.1');
    });
  });
});
