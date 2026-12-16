import type { Metadata } from 'next';

import { WebhookForm } from '@/components/admin/orchestration/webhook-form';
import { BreadcrumbLabel } from '@/components/admin/breadcrumb-context';

export const metadata: Metadata = {
  title: 'New Event Subscription · AI Orchestration',
  description: 'Create a new webhook subscription.',
};

export default function NewWebhookPage() {
  return (
    <div className="space-y-6">
      <BreadcrumbLabel segment="new" label="New subscription" />

      <WebhookForm mode="create" />
    </div>
  );
}
