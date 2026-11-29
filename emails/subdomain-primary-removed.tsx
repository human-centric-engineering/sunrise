import * as React from 'react';
import { Body, Container, Head, Hr, Html, Preview, Section, Text } from '@react-email/components';
import { DEFAULT_EMAIL_LOCALE, emailTranslator } from '@/lib/email/translate';

/**
 * Sent to each of an org's owners when platform staff take away its primary
 * subdomain, by revoking or blocking it (§140 t-1136). It says which name went
 * and which, if any, is now primary, since links for the org now use that
 * host (or the install's own, with none).
 */
export interface SubdomainPrimaryRemovedEmailProps {
  orgName: string;
  /** The full host that was removed, e.g. `acme.example.com`, or the bare name. */
  removed: string;
  /** The name now primary, or `null` when the org has no live name left. */
  newPrimary: string | null;
  /** The recipient's language and time zone (`lib/email/locale.ts`). Absent ⇒ English, UTC. */
  locale?: string;
  timeZone?: string;
}

export function SubdomainPrimaryRemovedEmail({
  orgName,
  removed,
  newPrimary,
  locale = DEFAULT_EMAIL_LOCALE.locale,
  timeZone = DEFAULT_EMAIL_LOCALE.timeZone,
}: SubdomainPrimaryRemovedEmailProps): React.ReactElement {
  const t = emailTranslator({ locale, timeZone }, 'emails.subdomainPrimaryRemoved');
  const values = { org: orgName, removed, newPrimary: newPrimary ?? '' };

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
            <Text style={text}>{t('removed', values)}</Text>
            <Text style={text}>
              {newPrimary ? t('newPrimary', values) : t('noPrimary', values)}
            </Text>
            <Text style={fineprint}>{t('fineprint', values)}</Text>
          </Section>
        </Container>
      </Body>
    </Html>
  );
}

export default SubdomainPrimaryRemovedEmail;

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
