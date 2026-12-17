'use client';

import { useCallback, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AlertTriangle, Database, Eye, Search, Tag } from 'lucide-react';

import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  DEFAULT_KNOWLEDGE_TAB,
  KNOWLEDGE_TAB_TITLES,
  KNOWLEDGE_TAB_VALUES,
  type KnowledgeTab,
} from '@/lib/constants/knowledge';
import { useTrackedUrlTabs } from '@/lib/hooks/use-tracked-url-tabs';
import type { KnowledgeDocumentListItem } from '@/types/orchestration';

import { ManageTab } from '@/components/admin/orchestration/knowledge/manage-tab';
import { ExploreTab } from '@/components/admin/orchestration/knowledge/explore-tab';
import { VisualizeTab } from '@/components/admin/orchestration/knowledge/visualize-tab';
import { ErrorsTab } from '@/components/admin/orchestration/knowledge/errors-tab';
import { KnowledgeTagsTable } from '@/components/admin/orchestration/knowledge/knowledge-tags-table';
import { SectionCard } from '@/components/admin/page-parts/section-card';

export type KnowledgeScope = 'all' | 'system' | 'app';

const SCOPE_OPTIONS: { value: KnowledgeScope; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'system', label: 'System' },
  { value: 'app', label: 'App' },
];

interface KnowledgeViewProps {
  documents: KnowledgeDocumentListItem[];
}

export function KnowledgeView({ documents }: KnowledgeViewProps) {
  const router = useRouter();
  const [scope, setScope] = useState<KnowledgeScope>('all');

  const { activeTab, setActiveTab } = useTrackedUrlTabs<KnowledgeTab>({
    defaultTab: DEFAULT_KNOWLEDGE_TAB,
    allowedTabs: [...KNOWLEDGE_TAB_VALUES],
    titles: KNOWLEDGE_TAB_TITLES,
  });

  const refresh = useCallback(() => {
    router.refresh();
  }, [router]);

  // The API scope param — undefined means "all"
  const apiScope = scope === 'all' ? undefined : scope;

  // The Tags tab has no scope filter — its data set is the tag taxonomy,
  // not documents — so the selector is hidden there. Manage, Explore,
  // Visualize, and Errors all read `scope` and pass `apiScope` to their
  // server fetches, so the selector remains visible on those tabs.
  const showScopeSelector = activeTab !== 'tags';

  return (
    <div className="space-y-4">
      <Tabs
        value={activeTab}
        onValueChange={(v) => setActiveTab(v as KnowledgeTab)}
        className="space-y-6"
      >
        <TabsList>
          <TabsTrigger value="manage" className="gap-1.5">
            <Database className="h-3.5 w-3.5" />
            Manage
          </TabsTrigger>
          <TabsTrigger value="tags" className="gap-1.5">
            <Tag className="h-3.5 w-3.5" />
            Tags
          </TabsTrigger>
          <TabsTrigger value="explore" className="gap-1.5">
            <Search className="h-3.5 w-3.5" />
            Explore
          </TabsTrigger>
          <TabsTrigger value="visualize" className="gap-1.5">
            <Eye className="h-3.5 w-3.5" />
            Visualize
          </TabsTrigger>
          <TabsTrigger value="errors" className="gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5" />
            Errors
          </TabsTrigger>
        </TabsList>

        {showScopeSelector ? (
          <div className="flex items-center gap-3">
            <div
              role="group"
              aria-label="Scope"
              className="bg-muted inline-flex items-center rounded-lg p-1"
            >
              <span className="text-muted-foreground px-2 text-xs font-medium" aria-hidden>
                Scope
              </span>
              {SCOPE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setScope(opt.value)}
                  className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
                    scope === opt.value
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        <TabsContent value="manage">
          <ManageTab documents={documents} onRefresh={refresh} scope={apiScope} />
        </TabsContent>

        <TabsContent value="tags">
          {/* The tags admin lives both here (in-flow) and as the standalone
              page at /admin/orchestration/knowledge/tags. The table self-fetches
              on mount when no server data is seeded. */}
          <KnowledgeTagsTable
            initialTags={[]}
            initialMeta={{ page: 1, limit: 50, total: 0, totalPages: 1 }}
          />
        </TabsContent>

        <TabsContent value="explore">
          <SectionCard as="div">
            <ExploreTab scope={apiScope} />
          </SectionCard>
        </TabsContent>

        <TabsContent value="visualize">
          <VisualizeTab scope={apiScope} />
        </TabsContent>

        <TabsContent value="errors">
          <SectionCard as="div">
            <ErrorsTab scope={apiScope} />
          </SectionCard>
        </TabsContent>
      </Tabs>
    </div>
  );
}
