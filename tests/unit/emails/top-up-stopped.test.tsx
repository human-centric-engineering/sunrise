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

  it('says the price rose above the price agreed, with both prices, and that buying does not resume it (t-1229)', async () => {
    const out = await render(
      <TopUpStoppedEmail {...base} reason="price_rise" agreedPrice="£10.00" newPrice="£12.50" />
    );

    expect(out).toContain('Automatic top-up is paused: the price rose');
    expect(out).toContain(
      'The Standard pack now costs £12.50, more than the £10.00 agreed to for automatic top-up, so it was not bought.'
    );
    expect(out).toContain('until the terms at the new price are agreed to on the billing page');
    expect(out).toContain('Buying a pack does not resume it.');
    expect(out).toContain('Open billing');
    expect(out).toMatch(/<a[^>]*href="https:\/\/app\.example\.com\/admin\/billing"[^>]*>/);
    expect(out).not.toContain('Buy a pack');
    expect(out).not.toContain('£250.00');
    expect(out).not.toContain('declined');
  });

  it('says the price now adds tax where the price agreed included it, with both prices (t-1241)', async () => {
    const out = await render(
      <TopUpStoppedEmail {...base} reason="price_tax" agreedPrice="£10.00" newPrice="£10.00" />
    );

    expect(out).toContain('Automatic top-up is paused: the price now adds tax');
    expect(out).toContain(
      'The Standard pack now costs £10.00 plus tax, where the £10.00 agreed to for automatic top-up included tax, so it was not bought.'
    );
    expect(out).toContain('until the terms at the new price are agreed to on the billing page');
    expect(out).toContain('Open billing');
    expect(out).not.toContain('more than');
    expect(out).not.toContain('Buy a pack');
  });

  it('says the pack is no longer sold and asks for another to be chosen (t-1241)', async () => {
    const out = await html('pack_withdrawn');

    expect(out).toContain('Automatic top-up is paused: the pack is no longer sold');
    expect(out).toContain(
      'The Standard pack chosen for automatic top-up is no longer sold, so it was not bought.'
    );
    expect(out).toContain('until another pack is chosen and its terms are agreed to');
    expect(out).toContain('Buying a pack does not resume it.');
    expect(out).toContain('Open billing');
    expect(out).not.toContain('Buy a pack');
    expect(out).not.toContain('costs');
  });

  it('says the pack has no price in the currency agreed, not a new price (t-1241)', async () => {
    const out = await render(
      <TopUpStoppedEmail {...base} reason="pack_no_price" currencyCode="GBP" />
    );

    expect(out).toContain('Automatic top-up is paused: the pack has no price');
    expect(out).toContain(
      'The Standard pack chosen for automatic top-up has no price in GBP, so it was not bought.'
    );
    expect(out).toContain('until another pack is chosen and its terms are agreed to');
    expect(out).not.toContain('costs');
  });

  it('says the billing currency changed, the maximum it was agreed at, and that the terms need agreeing again in it (t-1245)', async () => {
    const out = await render(
      <TopUpStoppedEmail {...base} reason="currency_changed" currencyCode="USD" />
    );

    expect(out).toContain('Automatic top-up is paused: the billing currency changed');
    expect(out).toContain(
      'The billing currency is now USD, but the monthly maximum of £250.00 for automatic top-up was agreed in another currency, so it cannot limit a charge in USD. The Standard pack was not bought. Nothing was charged and the balance has not changed.'
    );
    expect(out).toContain(
      'Automatic top-up stays paused until its terms are agreed to again, in USD, on the billing page. Buying a pack does not resume it.'
    );
    expect(out).toContain('Open billing');
    expect(out).not.toContain('Buy a pack');
    expect(out).not.toContain('costs');
  });

  it('names the org, the pack, and warns that new work may be refused', async () => {
    const out = await html('declined');

    expect(out).toContain('Acme Ltd');
    expect(out).toContain('The Standard pack could not be charged');
    expect(out).toContain('new work may be refused');
    expect(out).toContain(
      'You are receiving this because you are an owner of Acme Ltd, or may make purchases for it'
    );
  });
});
