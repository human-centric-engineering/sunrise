/**
 * TopUpStoppedEmail — unit tests (§144 t-1218)
 *
 * Rendered to HTML via @react-email/render. Pins what the template says for
 * each reason automatic top-up stopped: the heading, why, the button, and
 * the billing link; the monthly maximum is shown only where it applies.
 */

import { describe, it, expect } from 'vitest';
import { render } from '@react-email/render';
import { TopUpStoppedEmail, type TopUpStoppedReason } from '@/emails/top-up-stopped';

const base = {
  orgName: 'Acme Ltd',
  packLabel: 'Standard',
  maximum: '£250.00',
  billingUrl: 'https://app.example.com/admin/billing',
};

function html(reason: TopUpStoppedReason): Promise<string> {
  return render(<TopUpStoppedEmail {...base} reason={reason} />);
}

describe('TopUpStoppedEmail', () => {
  it('says a declined charge paused top-up, and that it will not be tried again', async () => {
    const out = await html('declined');

    expect(out).toContain('Automatic top-up is paused');
    expect(out).toContain('the payment was declined');
    expect(out).toContain('will not be tried again');
    expect(out).toContain('Buy a pack');
    expect(out).toMatch(/<a[^>]*href="https:\/\/app\.example\.com\/admin\/billing"[^>]*>/);
    expect(out).not.toContain('Open billing');
    expect(out).not.toContain('£250.00');
  });

  it('says no saved card was found', async () => {
    const out = await html('no_payment_method');

    expect(out).toContain('Automatic top-up is paused');
    expect(out).toContain('no saved card was found');
    expect(out).toContain('Buy a pack');
    expect(out).toContain('which saves the card again and resumes it');
    expect(out).not.toContain('the payment was declined');
  });

  it('says the monthly maximum is reached and shows the maximum', async () => {
    const out = await html('monthly_maximum');

    expect(out).toContain('This month’s maximum is reached');
    expect(out).toContain('the maximum of £250.00');
    expect(out).toContain('the Standard pack was not bought');
    expect(out).toContain('Top-up starts again next month');
    expect(out).toContain('Open billing');
    expect(out).toMatch(/<a[^>]*href="https:\/\/app\.example\.com\/admin\/billing"[^>]*>/);
    expect(out).not.toContain('Automatic top-up is paused');
    expect(out).not.toContain('Buy a pack');
  });

  it('names the org, the pack, and warns that new work may be refused', async () => {
    const out = await html('declined');

    expect(out).toContain('Acme Ltd');
    expect(out).toContain('The Standard pack could not be charged');
    expect(out).toContain('new work may be refused');
    expect(out).toContain('You are receiving this because you are an owner of Acme Ltd');
  });
});
