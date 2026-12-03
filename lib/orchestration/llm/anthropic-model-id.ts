/**
 * Anthropic model ids as Anthropic's API accepts them.
 *
 * OpenRouter writes a Claude version with a dot (`claude-haiku-5.5`); the
 * API uses a dash (`claude-haiku-5-5`) and answers the dotted id with a 404.
 * Anthropic's own ids never contain a dot, so turning a dot between two
 * digits into a dash cannot change an id the API already accepts. Only
 * `claude-` ids are rewritten: the provider can point at a gateway
 * (`ANTHROPIC_BASE_URL`) whose own aliases (`gpt-4.1`) keep their dots.
 * The dashed id is not always one the API serves: an older family such
 * as `claude-3-5-sonnet` is only accepted dated or as `-latest`.
 *
 * Platform-agnostic: no Next.js imports.
 */

/**
 * The id Anthropic's API uses for `modelId`. A dotted Claude version
 * becomes dashed; every other id comes back unchanged, including a
 * non-Claude gateway alias and an OpenRouter variant
 * (`claude-3.7-sonnet:thinking`), which the API has no id for.
 */
export function toAnthropicApiModelId(modelId: string): string {
  if (!modelId.startsWith('claude-') || modelId.includes(':')) return modelId;
  return modelId.replace(/(\d)\.(?=\d)/g, '$1-');
}
