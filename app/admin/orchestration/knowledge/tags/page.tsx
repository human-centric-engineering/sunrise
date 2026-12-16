import type { Metadata } from 'next';
import { SharedSettingsReadOnlyNotice } from '@/components/admin/shared-settings-access';

import { API } from '@/lib/api/endpoints';
import { requireServerData } from '@/lib/api/server-load';
import { parsePaginationMeta } from '@/lib/validations/common';
import type { PaginationMeta } from '@/types/api';
import { KnowledgeTagsTable } from '@/components/admin/orchestration/knowledge/knowledge-tags-table';
import type { KnowledgeTagListItem } from '@/types/orchestration';
import { PageHeader } from '@/components/admin/page-parts/page-header';

export const metadata: Metadata = {
  title: 'Knowledge tags · AI Orchestration',
  description:
    'Manage the tag taxonomy used to scope which knowledge documents each agent can search.',
};

const EMPTY_META: PaginationMeta = { page: 1, limit: 50, total: 0, totalPages: 1 };

/** A failed load throws to the error boundary rather than rendering an empty table (#518). */
async function getTags(): Promise<{ tags: KnowledgeTagListItem[]; meta: PaginationMeta }> {
  const { data, meta } = await requireServerData<KnowledgeTagListItem[]>(
    `${API.ADMIN.ORCHESTRATION.KNOWLEDGE_TAGS}?page=1&limit=50`
  );
  return { tags: data, meta: parsePaginationMeta(meta) ?? EMPTY_META };
}

export default async function KnowledgeTagsPage(): Promise<React.ReactElement> {
  const { tags, meta } = await getTags();

  return (
    <div className="space-y-6">
      <PageHeader
        description={<>Define the taxonomy used to scope what each agent can search.</>}
        help={{
          title: 'What are knowledge tags?',
          contentClassName: 'w-96 max-h-80 overflow-y-auto',
          body: (
            <>
              <p>
                Tags are a managed taxonomy applied to knowledge-base documents. They let you scope
                an agent&apos;s knowledge access to a deliberate subset of the library instead of
                giving every agent access to everything.
              </p>
              <p className="text-foreground mt-2 font-medium">How they work</p>
              <p>
                A tag has a slug (stable, cross-environment key) and a human-readable name. Apply
                tags to documents during upload, then grant agents access to one or more tags. When
                an agent runs in <strong>restricted</strong> mode, the resolver expands its granted
                tags into the underlying documents and applies that as a filter on knowledge search.
              </p>
              <p className="text-foreground mt-2 font-medium">System-seeded docs</p>
              <p>
                Documents with <em>scope = system</em> are always visible to every agent regardless
                of tag grants — they&apos;re shared platform reference material and gating them per
                agent is confusing.
              </p>
            </>
          ),
        }}
      />

      <SharedSettingsReadOnlyNotice />

      <KnowledgeTagsTable initialTags={tags} initialMeta={meta} />
    </div>
  );
}
