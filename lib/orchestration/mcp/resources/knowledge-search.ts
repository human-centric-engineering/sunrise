/**
 * MCP Resource Handler: Knowledge Search
 *
 * URI pattern: sunrise://knowledge/search?q={query}
 *
 * Routes through the agent knowledge-access resolver when the caller's API key is
 * bound to an agent (`McpApiKey.scopedAgentId`). Unscoped service keys still receive
 * a system-wide search but the broad-access usage is audit-logged so operators can
 * see when an unscoped key is being used against the KB.
 *
 * Platform-agnostic: no Next.js imports.
 */

import { logger } from '@/lib/logging';
import { searchKnowledge, type SearchFilters } from '@/lib/orchestration/knowledge/search';
import {
  isConfidentialRefusal,
  isLocalOnlyEmbeddingRefusal,
} from '@/lib/orchestration/llm/privacy-stage';
import { resolveAgentDocumentAccess } from '@/lib/orchestration/knowledge/resolveAgentDocumentAccess';
import type { McpResourceContent } from '@/types/mcp';
import type { ResourceCallContext } from '@/lib/orchestration/mcp/resource-registry';

export async function handleKnowledgeSearch(
  uri: string,
  _config: Record<string, unknown> | null,
  callContext: ResourceCallContext
): Promise<McpResourceContent> {
  let query = '';
  try {
    const url = new URL(uri.replace('sunrise://', 'https://placeholder/'));
    query = url.searchParams.get('q') ?? '';
  } catch {
    return {
      uri,
      mimeType: 'application/json',
      text: JSON.stringify({ error: 'Malformed URI — could not parse query parameters' }),
    };
  }

  if (!query.trim()) {
    return {
      uri,
      mimeType: 'application/json',
      text: JSON.stringify({ results: [], message: 'No query provided' }),
    };
  }

  let filters: SearchFilters | undefined;
  if (callContext.scopedAgentId) {
    const access = await resolveAgentDocumentAccess(callContext.scopedAgentId);
    if (access.mode === 'restricted') {
      filters = {
        documentIds: access.documentIds,
        includeSystemScope: access.includeSystemScope,
      };
    }
  } else {
    logger.info('MCP knowledge search via unscoped service key', {
      keyId: callContext.apiKeyId,
    });
  }

  let results: Awaited<ReturnType<typeof searchKnowledge>>;
  try {
    results = await searchKnowledge(query, filters, 10, undefined, {
      // The key owner pays for this embedding, the same way they pay for a tool
      // call made with the same key. It is `McpApiKey.createdBy`, a real user
      // row: the transport refuses a key with no creator (#1358).
      userId: callContext.userId,
      metadata: { kind: 'mcp_knowledge_search' },
    });
  } catch (err) {
    // The LLM privacy layer requires a local embedding model and none is
    // active (§127): the client is told why, as a malformed URI is.
    if (isLocalOnlyEmbeddingRefusal(err)) {
      return {
        uri,
        mimeType: 'application/json',
        text: JSON.stringify({ error: err.message, code: 'embeddings_local_only' }),
      };
    }
    // The query holds confidential content a policy does not send to the
    // embedding provider (§130): told, as above.
    if (isConfidentialRefusal(err)) {
      return {
        uri,
        mimeType: 'application/json',
        text: JSON.stringify({ error: err.message, code: 'confidential_content' }),
      };
    }
    throw err;
  }

  const simplified = results.map((r) => ({
    content: r.chunk.content,
    chunkType: r.chunk.chunkType,
    patternNumber: r.chunk.patternNumber,
    patternName: r.chunk.patternName,
    similarity: r.similarity,
  }));

  return {
    uri,
    mimeType: 'application/json',
    text: JSON.stringify({ results: simplified }),
  };
}
