/**
 * Error Message Registry (Phase 7 Session 7.3)
 *
 * Static map of error codes to user-facing messages with title,
 * description, and optional action. Developer-authored, not
 * admin-editable. Zero runtime cost, fully testable.
 *
 * A message that names the tenant is also an English-only catalogue string
 * (`englishOnly.api.chat`, #1450), so an app can reword it. This module runs
 * in the browser too, where the catalogue registry does not, so a caller
 * passes the words in ({@link ChatErrorWords}): the streaming handler from
 * the English catalogue, the admin chat from `useTranslations`. Without
 * them the English here is used, which is the catalogue's own English.
 */

export interface UserFacingError {
  title: string;
  message: string;
  action?: string;
}

/** A key in `englishOnly.api.chat`: a message that names the tenant. */
export type ChatErrorWordKey = 'orgBudgetExceeded';

/** The catalogue's words for {@link ChatErrorWordKey}, as a translator gives them. */
export type ChatErrorWords = (key: ChatErrorWordKey) => string;

/** The codes whose `message` comes from the catalogue when words are given. */
const CATALOGUED_MESSAGES: Readonly<Record<string, ChatErrorWordKey>> = {
  org_budget_exceeded: 'orgBudgetExceeded',
};

const ERROR_MAP: Record<string, UserFacingError> = {
  budget_exceeded: {
    title: 'Monthly Budget Reached',
    message: 'This agent has reached its monthly budget.',
    action: 'Contact an admin to increase the limit or switch to a local model.',
  },
  org_budget_exceeded: {
    title: 'AI Budget Reached',
    message: 'Your organisation has reached its AI budget for this period.',
    action: 'Contact a platform admin to raise the limit or switch to a local model.',
  },
  balance_too_low: {
    title: 'Balance Too Low',
    message: 'The prepaid balance is too low to start new AI work.',
    action: 'Add to the balance, or switch to a local model.',
  },
  model_unrated: {
    title: 'Model Not Priced',
    message: 'This AI model has no price set, so it cannot be used right now.',
    action: 'Contact an administrator, or switch to another model.',
  },
  global_budget_exceeded: {
    title: 'Monthly Budget Reached',
    message: 'This platform has reached its monthly AI budget.',
    action: 'Contact a platform admin to raise the limit or switch to a local model.',
  },
  budget_exceeded_per_turn: {
    title: 'Response Cost Limit Reached',
    message: "This response stopped early to stay within the agent's per-turn cost limit.",
    action: 'Try a more specific question, or ask an admin to raise the per-turn cap.',
  },
  all_providers_exhausted: {
    title: 'No Available Provider',
    message: 'None of the configured AI providers could handle the request.',
    action: 'Check that providers are enabled with valid API keys in Admin → Providers.',
  },
  agent_not_found: {
    title: 'Agent Not Found',
    message: "The requested agent doesn't exist or has been deactivated.",
    action: 'Check the agent settings or select a different agent.',
  },
  conversation_not_found: {
    title: 'Conversation Not Found',
    message: 'This conversation no longer exists.',
    action: 'Start a new conversation.',
  },
  tool_loop_cap: {
    title: 'Processing Limit Reached',
    message: 'The agent exceeded the maximum number of tool calls.',
    action: 'Try rephrasing your request to be more specific.',
  },
  internal_error: {
    title: 'Something Went Wrong',
    message: 'An unexpected error occurred while processing your message.',
    action: 'Try again. If the problem persists, the agent may need a different model or provider.',
  },
  stream_error: {
    title: 'Unable to Connect',
    message: 'Could not reach the AI service. This is usually temporary.',
    action: 'Wait a few seconds and try again.',
  },
  // Provider HTTP errors — surfaced when an LLM provider rejects the
  // request. Keeping these distinct from `internal_error` so the user
  // knows the issue sits with the upstream model, not the app itself,
  // and gets an actionable next step.
  http_400: {
    title: 'Request Rejected by Provider',
    message:
      'The AI provider rejected the request. The conversation history may have got out of sync.',
    action:
      'Start a new conversation. If it keeps happening, ask an admin to check the agent or model settings.',
  },
  http_401: {
    title: 'Provider Authentication Failed',
    message: 'The AI provider rejected the credentials configured for this agent.',
    action: 'Ask an admin to check the provider API key in Admin → Providers.',
  },
  http_403: {
    title: 'Provider Authentication Failed',
    message: 'The AI provider rejected the credentials configured for this agent.',
    action: 'Ask an admin to check the provider API key in Admin → Providers.',
  },
  http_404: {
    title: 'Provider Could Not Find the Model',
    message:
      'The configured model does not exist on the upstream provider, or is not available to this account.',
    action: 'Ask an admin to pick a valid model in Admin → AI Orchestration → Settings.',
  },
  http_429: {
    title: 'Provider Rate Limit Hit',
    message: 'The AI provider is throttling requests right now.',
    action: 'Wait a few seconds and try again.',
  },
  http_500: {
    title: 'Provider Is Having Trouble',
    message: 'The AI provider returned a server error.',
    action:
      'Wait a few seconds and try again. If it persists, switch to a different model or provider.',
  },
  http_502: {
    title: 'Provider Is Having Trouble',
    message: 'The AI provider returned a server error.',
    action:
      'Wait a few seconds and try again. If it persists, switch to a different model or provider.',
  },
  http_503: {
    title: 'Provider Is Having Trouble',
    message: 'The AI provider returned a server error.',
    action:
      'Wait a few seconds and try again. If it persists, switch to a different model or provider.',
  },
  http_504: {
    title: 'Provider Timed Out',
    message: 'The AI provider took too long to respond.',
    action: 'Try again — the issue is usually temporary.',
  },
  provider_error: {
    title: 'Provider Error',
    message: 'The AI provider could not complete the request.',
    action:
      'Wait a few seconds and try again. If it persists, switch to a different model or provider.',
  },
  timeout: {
    title: 'Request Timed Out',
    message: 'The AI provider did not respond in time.',
    action: 'Try again. If it keeps happening, ask an admin to check the provider.',
  },
  rate_limited: {
    title: 'Too Many Requests',
    message: 'You are sending messages too quickly.',
    action: 'Wait a moment before sending another message.',
  },
  input_blocked: {
    title: 'Message Blocked',
    message: 'Your message was flagged by the security policy.',
    action: 'Try rephrasing your message.',
  },
  output_blocked: {
    title: 'Response Blocked',
    message: 'The response was blocked by content policy.',
    action: 'Try a different question or contact an admin.',
  },
  // Deliberately vaguer than the underlying `ProviderError`, which names the
  // model and the exact token cap. That detail is what an operator needs and
  // it stays on the server log and the trace; this registry is rendered by
  // whatever client is attached, including a fork's own end-user surface, so
  // it must not assume an admin audience. Without an entry here the code fell
  // through to the generic "Something went wrong", which gave the reader
  // nothing to act on.
  //
  // Note who actually sees it: the admin chat interface, which calls
  // `getUserFacingError(code)` client-side. The bundled embed widget does
  // NOT — it renders a hard-coded 'Something went wrong.' for every `error`
  // event and never reads `code` or `message`, so an embed visitor hitting a
  // truncation still gets nothing specific. Teaching the widget to use this
  // registry is its own change.
  truncated_no_output: {
    title: 'Response Cut Short',
    message: 'The assistant ran out of room before it could finish its answer.',
    action: "Try a shorter or simpler question, or ask an admin to raise this agent's max tokens.",
  },
  conversation_length_cap_reached: {
    title: 'Conversation Limit Reached',
    message: 'This conversation has reached the maximum number of messages.',
    action: 'Start a new conversation to continue.',
  },
  conversation_cap_reached: {
    title: 'Conversation Limit Reached',
    message: 'You have reached the maximum number of conversations for this agent.',
    action: 'Delete an older conversation or contact an admin.',
  },
  provider_not_found: {
    title: 'No Provider Configured',
    message: "This agent's AI provider has not been set up yet.",
    action: 'Go to Admin → Providers and configure a provider, then assign it to this agent.',
  },
  no_provider_configured: {
    title: 'Setup Required',
    message: 'No LLM provider is configured for this Sunrise instance yet.',
    action: 'Run the setup wizard at Admin → AI Orchestration to add a provider.',
  },
  // Distinct from the above on purpose, and the distinction is the entire
  // reason `NoEligibleProviderError` exists: providers ARE configured, but this
  // install's eligibility rule permits none of them here. Without this entry
  // the code falls through to the generic `internal_error` copy, and an
  // operator is told "Something Went Wrong" — strictly less diagnostic than the
  // error it was split away from.
  no_eligible_provider: {
    title: 'No Permitted Provider',
    message: 'LLM providers are configured, but none of them is permitted for this request.',
    // No file paths or internal identifiers: this registry is rendered by
    // whatever client is attached, including a fork's end-user chat surface.
    // The operator-facing detail lives in the thrown error and the logs.
    action: 'Ask an administrator to review this deployment’s provider settings.',
  },
  // The call-time gate's refusal (§120 t-741): the provider this call would
  // have used is barred by the deployment's provider policy. Same copy rule as
  // the entry above — nothing that names a provider or a file.
  provider_not_permitted: {
    title: 'Provider Not Permitted',
    message: 'This request uses an AI provider this deployment does not permit.',
    action: 'Ask an administrator to review this deployment’s provider settings.',
  },
  // The LLM privacy layer refused the call (§127): either it could not
  // establish what the privacy policy is, or the policy itself says to
  // refuse. Nothing was sent. The reason is in the log; the reader is told
  // only that it stopped, and where to look.
  privacy_refused: {
    title: 'Stopped by Privacy Settings',
    message: "This request was stopped before it was sent, by the deployment's privacy settings.",
    action: 'Ask an administrator to check the deployment’s LLM privacy settings.',
  },
  // The privacy layer's `block` mode (§127): something in what would have
  // been sent — the message, a tool's result — contained personal details,
  // and the policy sends none. The refused turn is left out of what later
  // turns resend (t-1014), so asking again without them works in the same
  // conversation. Also the code when the handler could not tell where the
  // details were (t-1017), so an administrator is still named as the other
  // way out.
  // §129: a file nothing could read, under a mode that changes what is sent.
  // The SSE message names the file, and a caller that passes it gets that
  // sentence in place of this one (READER_WORDED below, t-1259); this is for
  // a caller that has none.
  ATTACHMENT_UNREADABLE: {
    title: 'File Not Sent',
    message:
      'An attached file could not be checked for personal details, so your message was not sent.',
    action: 'Paste the text you need instead, or send a file that has text in it.',
  },
  privacy_blocked: {
    title: 'Personal Details Not Sent',
    message:
      'Your message, or something the assistant looked up for it, contains personal details, such as names or contact details, that this deployment does not send to an AI provider.',
    action:
      "Ask again without them, here in this conversation. If you didn't include any, ask an administrator.",
  },
  // `block` again, for details in an earlier message or the stored summary,
  // written before the mode was `block` (t-1017). The refusal left them out
  // of what later turns send and discarded the summary, so asking again
  // works, and the assistant has forgotten that part (owner ruling,
  // 2026-11-12).
  privacy_blocked_earlier: {
    title: 'Personal Details Not Sent',
    message:
      'Earlier messages in this conversation contain personal details, such as names or contact details, that this deployment does not send to an AI provider.',
    action:
      "Ask again. The assistant now leaves out the earlier messages that held them, so it may not remember everything said before. Don't include personal details in your message.",
  },
  // `block` again, for details in the assistant's own setup: its
  // instructions or the context it was given (t-1017). Nothing the reader
  // writes can change that.
  privacy_blocked_setup: {
    title: 'Personal Details Not Sent',
    message:
      "The assistant's setup contains personal details, such as names or contact details, that this deployment does not send to an AI provider. It can't answer until that changes.",
    action: "Ask an administrator to check this assistant's setup. Rephrasing won't help.",
  },
  // `block` again, for details in something the assistant remembered about
  // the reader, written before the mode was `block` (t-1018). The refusal
  // deleted that memory, so asking again works (owner ruling, 2026-11-12).
  privacy_blocked_memory: {
    title: 'Personal Details Not Sent',
    message:
      'Something this assistant remembered about you contains personal details, such as names or contact details, that this deployment does not send to an AI provider. The assistant has now forgotten it.',
    action:
      "Ask again. The assistant may not remember everything it knew about you. Don't include personal details in your message.",
  },
  // A group's confidential-content policy (§130): the message, or something
  // the assistant looked up for it, held confidential content (a health or
  // HR matter, a client's unannounced plans) that this assistant may not send
  // to its provider. The refused turn is left out of what later turns
  // resend, as for `privacy_blocked`, so the conversation carries on.
  privacy_confidential: {
    title: 'Confidential Content Not Sent',
    message:
      'Your message, or something the assistant looked up for it, contains confidential content, such as a health or HR matter or unannounced business plans, that this assistant does not send to its AI provider.',
    action:
      "Ask again without it, here in this conversation. If there wasn't any, ask an administrator.",
  },
  // The same, for content in an earlier message or the stored summary,
  // written before the policy was this strict. They are left out of what
  // later turns send, so asking again works (owner ruling, 2026-11-12: carry
  // on and forget).
  privacy_confidential_earlier: {
    title: 'Confidential Content Not Sent',
    message:
      'Earlier messages in this conversation contain confidential content, such as a health or HR matter or unannounced business plans, that this assistant does not send to its AI provider.',
    action:
      "Ask again. The assistant now leaves out the earlier messages that held it, so it may not remember everything said before. Don't include confidential content in your message.",
  },
  // The same, for content in the assistant's own setup. Nothing the reader
  // writes can change that.
  privacy_confidential_setup: {
    title: 'Confidential Content Not Sent',
    message:
      "The assistant's setup contains confidential content that this assistant does not send to its AI provider. It can't answer until that changes.",
    action: "Ask an administrator to check this assistant's setup. Rephrasing won't help.",
  },
  // The same, for content in something the assistant remembered about the
  // reader. The refusal deleted that memory, so asking again works.
  privacy_confidential_memory: {
    title: 'Confidential Content Not Sent',
    message:
      'Something this assistant remembered about you contains confidential content that it does not send to its AI provider. The assistant has now forgotten it.',
    action:
      "Ask again. The assistant may not remember everything it knew about you. Don't include confidential content in your message.",
  },
  no_default_model_configured: {
    title: 'Default Model Not Set',
    message: 'A default model for this task has not been chosen yet.',
    action: 'Open Admin → AI Orchestration → Settings → Default models and pick one.',
  },
  provider_disabled: {
    title: 'Provider Disabled',
    message: "This agent's AI provider is currently disabled.",
    action: 'Go to Admin → Providers and enable the provider, or assign a different one.',
  },
  missing_api_key: {
    title: 'Provider Missing API Key',
    message: 'The AI provider is configured but its API key is not set.',
    action: 'Go to Admin → Providers and add the API key for this provider.',
  },
  missing_base_url: {
    title: 'Provider Missing URL',
    message: 'The AI provider is configured but its base URL is not set.',
    action: 'Go to Admin → Providers and set the base URL.',
  },
  unknown_provider_type: {
    title: 'Unsupported Provider Type',
    message: 'This agent is configured with an unsupported provider type.',
    action: 'Go to Admin → Providers and select a supported provider type.',
  },
};

/**
 * Codes whose SSE `message` is written for the reader and says more than the
 * registry can: `ATTACHMENT_UNREADABLE` names the files that could not be
 * checked (§129 t-1259), which are the reader's own uploads, shown back to
 * them. For these the stream's sentence is the message shown; every other
 * code's stream message is for operators and is never shown.
 */
const READER_WORDED: ReadonlySet<string> = new Set(['ATTACHMENT_UNREADABLE']);

/**
 * Look up a user-facing error by code.
 *
 * Resolution order: exact match → bucket-by-family (any unrecognised
 * `http_*` code falls back to the generic `provider_error` copy so the
 * user gets a "the provider is having trouble" message instead of the
 * scary "Something Went Wrong" default) → `internal_error`. With `words`,
 * a message that names the tenant is the catalogue's (#1450). With
 * `streamMessage`, the SSE event's own `message`, a code written for the
 * reader ({@link READER_WORDED}) shows that sentence instead.
 */
export function getUserFacingError(
  code: string,
  words?: ChatErrorWords,
  streamMessage?: unknown
): UserFacingError {
  const entry = ERROR_MAP[code]
    ? ERROR_MAP[code]
    : code.startsWith('http_')
      ? ERROR_MAP.provider_error
      : ERROR_MAP.internal_error;
  if (READER_WORDED.has(code) && typeof streamMessage === 'string' && streamMessage.trim() !== '') {
    return { ...entry, message: streamMessage };
  }
  const key = Object.hasOwn(CATALOGUED_MESSAGES, code) ? CATALOGUED_MESSAGES[code] : undefined;
  return words && key ? { ...entry, message: words(key) } : entry;
}

/** Whether a refusal with `code` leaves the reader's typed message unsent, so a surface puts it back. */
export function keepsTypedMessage(code: string): boolean {
  return READER_WORDED.has(code);
}
