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
 * Automatic top-up's charge needs the cardholder (§144 t-1218,
 * `.context/billing/prepaid-balances.md#when-a-charge-does-not-go-through`):
 * sent to everyone told of top-ups (the org’s OWNERs, and whoever else
 * the app’s who-may-buy answer admits, t-1234) with the link where the bank's check is
 * passed. The top-up waits 24 hours for it, then lapses; no reminder is sent.
 * Nothing has been taken and the balance has not changed.
 */
export interface TopUpNeedsYouEmailProps {
  orgName: string;
  /** The pack's label, as the price list names it. */
  packLabel: string;
  /** The pack's price, already written as money in the recipient's language. */
  price: string;
  /** The provider's page where the cardholder confirms the payment. */
  actionUrl: string;
  /** The recipient's language and time zone (`lib/email/locale.ts`). Absent ⇒ English, UTC. */
  locale?: string;
  timeZone?: string;
}

export function TopUpNeedsYouEmail({
  orgName,
  packLabel,
  price,
  actionUrl,
  locale = DEFAULT_EMAIL_LOCALE.locale,
  timeZone = DEFAULT_EMAIL_LOCALE.timeZone,
}: TopUpNeedsYouEmailProps): React.ReactElement {
  const t = emailTranslator({ locale, timeZone }, 'emails.topUpNeedsYou');
  const values = { org: orgName, pack: packLabel, price };

  return (
    <Html lang={locale}>
      <Head />
      <Preview>{t('preview', values)}</Preview>
      <Body style={main}>
        <Container style={container}>
          <Section style={section}>
            <Text style={heading}>{t('heading')}</Text>
            <Text style={label}>{orgName}</Text>
            <Hr style={divider} />
            <Text style={text}>{t('charged', values)}</Text>
            <Text style={text}>{t('waits')}</Text>
            <Section style={{ textAlign: 'center', margin: '24px 0 8px' }}>
              <Button href={actionUrl} style={button}>
                {t('button')}
              </Button>
            </Section>
            <Text style={fineprint}>{t('fineprint', values)}</Text>
          </Section>
        </Container>
      </Body>
    </Html>
  );
}

export default TopUpNeedsYouEmail;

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
