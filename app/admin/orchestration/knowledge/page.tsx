import type { Metadata } from 'next';

import { KnowledgeView } from '@/components/admin/orchestration/knowledge/knowledge-view';
import { API } from '@/lib/api/endpoints';
import { requireServerData } from '@/lib/api/server-load';
import type { KnowledgeDocumentListItem } from '@/types/orchestration';
import { PageHeader } from '@/components/admin/page-parts/page-header';

export const metadata: Metadata = {
  title: 'Knowledge Base · AI Orchestration',
  description: 'Manage documents, seed patterns, and test knowledge base search.',
};

export default async function KnowledgeBasePage() {
  // A failed load reaches the error boundary rather than reading as an empty
  // knowledge base (#518).
  const { data: documents } = await requireServerData<KnowledgeDocumentListItem[]>(
    API.ADMIN.ORCHESTRATION.KNOWLEDGE_DOCUMENTS
  );

  return (
    <div className="space-y-6">
      <PageHeader
        description={<>Upload documents, load built-in patterns, and test search relevance.</>}
        help={{
          title: 'What is the knowledge base?',
          contentClassName: 'w-96 max-h-80 overflow-y-auto',
          body: (
            <>
              <p>
                The knowledge base stores documents your agents can search at query time. Documents
                are split into chunks, converted to vector embeddings, and indexed for semantic
                search — a technique called RAG (Retrieval-Augmented Generation).
              </p>
              <p className="text-foreground mt-2 font-medium">How it works</p>
              <p>
                When an agent receives a question, the system finds the most relevant document
                chunks by vector similarity and includes them in the prompt as context. This grounds
                answers in your actual content instead of the LLM&apos;s general training data.
              </p>
              <p className="text-foreground mt-2 font-medium">This page</p>
              <p>
                Upload documents, load built-in agentic design patterns, manage the tag taxonomy
                that scopes agent access, and use the search tester to verify queries return
                relevant results.
              </p>
            </>
          ),
        }}
      />

      <KnowledgeView documents={documents} />
    </div>
  );
}
