import * as React from 'react';
import {
  Body,
  Button,
  Container,
  Head,
  Hr,
  Html,
  Preview,
  Section,
  Text,
} from '@react-email/components';
import { DEFAULT_EMAIL_LOCALE, emailTranslator } from '@/lib/email/translate';

/**
 * Why automatic top-up stopped: a declined charge, no saved card, the month's
 * maximum, the pack's price rising above the price agreed (t-1229) or
 * starting to add tax at the same or a higher price (`price_tax`), or the pack
 * withdrawn from the price list or left with no price in the consent's
 * currency (`pack_withdrawn`, `pack_no_price`, t-1241), or the org's billing
 * currency no longer the one the maximum was agreed in (`currency_changed`,
 * t-1245).
 */
export type TopUpStoppedReason =
  | 'declined'
  | 'no_payment_method'
  | 'monthly_maximum'
  | 'price_rise'
  | 'price_tax'
  | 'pack_withdrawn'
  | 'pack_no_price'
  | 'currency_changed';

/**
 * Automatic top-up stopped (§144 t-1218,
 * `.context/billing/prepaid-balances.md#when-a-charge-does-not-go-through`):
 * sent to everyone told of top-ups (the OWNERs, and whoever else may buy,
 * t-1234) when a charge is declined or finds no
 * saved card (top-up is paused, and is never retried; buying a pack, which
 * saves the card again, resumes it), and once a month when the monthly
 * maximum stops a top-up. The balance has not changed either way.
 *
 * `price_rise` (t-1229): the pack costs more than the price the terms in
 * force agreed, so top-up paused until they are agreed to again. Sent once
 * per price change, as a courtesy: the pause does not depend on it arriving.
 * `price_tax` (t-1241) is the same pause for a price that stopped including
 * tax.
 *
 * `pack_withdrawn` and `pack_no_price` (t-1241): the pack is no longer sold,
 * or has no price in the currency agreed, so nothing can be charged and
 * top-up paused until another pack's terms are agreed to. Sent once.
 *
 * `currency_changed` (t-1245): the org's billing currency changed after the
 * terms were agreed, so a top-up would be charged in a currency the monthly
 * maximum does not bound; top-up paused until the terms are agreed to again
 * in the new currency. Sent once, when the job writes the pause: a further
 * change of currency while it is paused is not told again.
 */
export interface TopUpStoppedEmailProps {
  orgName: string;
  reason: TopUpStoppedReason;
  /** The pack's label, as the price list names it. */
  packLabel: string;
  /** The monthly maximum, already written as money in the recipient's language. */
  maximum: string;
  /** For `price_rise`: the price agreed and the price now, already written as money. */
  agreedPrice?: string;
  newPrice?: string;
  /**
   * For `pack_no_price`: the currency agreed in, as its code (`GBP`). For
   * `currency_changed`: the org's billing currency now (`USD`).
   */
  currencyCode?: string;
  /** The org's billing page, where a pack is bought. */
  billingUrl: string;
  /** The recipient's language and time zone (`lib/email/locale.ts`). Absent ⇒ English, UTC. */
  locale?: string;
  timeZone?: string;
}

export function TopUpStoppedEmail({
  orgName,
  reason,
  packLabel,
  maximum,
  agreedPrice = '',
  newPrice = '',
  currencyCode = '',
  billingUrl,
  locale = DEFAULT_EMAIL_LOCALE.locale,
  timeZone = DEFAULT_EMAIL_LOCALE.timeZone,
}: TopUpStoppedEmailProps): React.ReactElement {
  const t = emailTranslator({ locale, timeZone }, 'emails.topUpStopped');
  const values = {
    org: orgName,
    reason,
    pack: packLabel,
    maximum,
    agreedPrice,
    newPrice,
    currency: currencyCode,
  };

  return (
    <Html lang={locale}>
      <Head />
      <Preview>{t('preview', values)}</Preview>
      <Body style={main}>
        <Container style={container}>
          <Section style={section}>
            <Text style={heading}>{t('heading', values)}</Text>
            <Text style={label}>{orgName}</Text>
            <Hr style={divider} />
            <Text style={text}>{t('why', values)}</Text>
            <Text style={text}>{t('next', values)}</Text>
            <Text style={text}>{t('limits')}</Text>
            <Section style={{ textAlign: 'center', margin: '24px 0 8px' }}>
              <Button href={billingUrl} style={button}>
                {t('button', values)}
              </Button>
            </Section>
            <Text style={fineprint}>{t('fineprint', values)}</Text>
          </Section>
        </Container>
      </Body>
    </Html>
  );
}

export default TopUpStoppedEmail;

const main: React.CSSProperties = {
  backgroundColor: '#f6f9fc',
  fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
};

const container: React.CSSProperties = {
  margin: '0 auto',
  padding: '40px 20px',
  maxWidth: '560px',
};

const section: React.CSSProperties = {
  backgroundColor: '#ffffff',
  borderRadius: '8px',
  padding: '32px',
  border: '1px solid #e5e7eb',
};

const heading: React.CSSProperties = {
  fontSize: '20px',
  fontWeight: '600',
  color: '#111827',
  margin: '0 0 8px',
};

const label: React.CSSProperties = {
  fontSize: '13px',
  color: '#6b7280',
  margin: '0 0 16px',
};

const divider: React.CSSProperties = {
  borderColor: '#e5e7eb',
  margin: '16px 0',
};

const text: React.CSSProperties = {
  fontSize: '14px',
  lineHeight: '22px',
  color: '#374151',
  margin: '0 0 12px',
};

const fineprint: React.CSSProperties = {
  fontSize: '12px',
  lineHeight: '18px',
  color: '#6b7280',
  margin: '12px 0 0',
};

const button: React.CSSProperties = {
  backgroundColor: '#111827',
  color: '#ffffff',
  borderRadius: '6px',
  padding: '10px 24px',
  fontSize: '14px',
  fontWeight: '600',
  textDecoration: 'none',
  display: 'inline-block',
};
