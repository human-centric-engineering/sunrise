/**
 * Streaming chat handler — public barrel.
 *
 * Consumers should import from here. `buildMessages` is intentionally
 * internal so the public surface stays small and the SSE route layer
 * only ever sees a single entry point.
 */

export type { ChatRequest, ChatStream } from '@/lib/orchestration/chat/types';
export { MAX_HISTORY_MESSAGES, MAX_TOOL_ITERATIONS } from '@/lib/orchestration/chat/types';
export {
  StreamingChatHandler,
  streamChat,
  ChatError,
} from '@/lib/orchestration/chat/streaming-handler';
export {
  buildContext,
  invalidateContext,
  clearContextCache,
  registerContextContributor,
} from '@/lib/orchestration/chat/context-builder';
export type { ContextRequest } from '@/lib/orchestration/chat/context-builder';
export { registerGuardFloorContributor } from '@/lib/orchestration/chat/guard-floor';
export type {
  GuardKind,
  GuardMode,
  GuardFloors,
  GuardFloorRequest,
  GuardFloorContributor,
} from '@/lib/orchestration/chat/guard-floor';
export { registerToolNarrower } from '@/lib/orchestration/chat/tool-narrowing';
export type { ToolNarrowingRequest, ToolNarrower } from '@/lib/orchestration/chat/tool-narrowing';
export { registerGuardEventContributor } from '@/lib/orchestration/chat/guard-events';
export type {
  GuardEventContext,
  GuardEvent,
  GuardEventContributor,
} from '@/lib/orchestration/chat/guard-events';
export { findResumableConversation } from '@/lib/orchestration/chat/resume-conversation';
export type { ResumableConversationQuery } from '@/lib/orchestration/chat/resume-conversation';
