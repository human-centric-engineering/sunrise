/**
 * TopUpNeedsYouEmail — unit tests (§144 t-1218)
 *
 * Rendered to HTML via @react-email/render. Pins what the template does with
 * its props: the org, pack and price it names, the button's destination, and
 * the 24 hours the payment waits.
 */

import { describe, it, expect } from 'vitest';
import { render } from '@react-email/render';
import { TopUpNeedsYouEmail } from '@/emails/top-up-needs-you';

const base = {
  orgName: 'Acme Ltd',
  packLabel: 'Standard',
  price: '£12.00',
  actionUrl: 'https://pay.stripe.test/invoice/in_1',
};

describe('TopUpNeedsYouEmail', () => {
  it('names the org, the pack and its price, and says nothing has been taken', async () => {
    const html = await render(<TopUpNeedsYouEmail {...base} />);

    expect(html).toContain('The cardholder needs to confirm this top-up');
    expect(html).toContain('Acme Ltd');
    expect(html).toContain('the Standard pack was charged to the saved card for £12.00');
    expect(html).toContain('nothing has been taken yet');
    expect(html).toContain(
      'You are receiving this because you are an owner of Acme Ltd, or may make purchases for it'
    );
  });

  it('sends the button to the confirmation link it was given', async () => {
    const html = await render(<TopUpNeedsYouEmail {...base} />);

    expect(html).toMatch(/<a[^>]*href="https:\/\/pay\.stripe\.test\/invoice\/in_1"[^>]*>/);
    expect(html).toContain('Confirm the payment');
  });

  it('says top-up pauses if it is not confirmed within 24 hours, and no reminder is sent', async () => {
    const html = await render(<TopUpNeedsYouEmail {...base} />);

    expect(html).toContain('not confirmed within 24 hours, automatic top-up pauses');
    expect(html).toContain('No reminder is sent');
  });

  it('puts the price in the preview line', async () => {
    const html = await render(<TopUpNeedsYouEmail {...base} price="$99.00" />);

    expect(html).toContain('confirm a top-up of $99.00');
  });

  it('declares the language it is written in', async () => {
    const html = await render(<TopUpNeedsYouEmail {...base} />);

    expect(html).toContain('lang="en"');
  });
});
