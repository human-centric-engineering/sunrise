/**
 * App tool-narrower registrations.
 *
 * **Fork-owned scaffold** — Sunrise ships this empty and does NOT change it
 * after release, so your edits here merge cleanly on upgrade (the stable
 * contract is this file's export, not its body). Treat it like the other
 * `lib/app/*` seams.
 *
 * Auto-wired: the chat handler calls this once before its first turn (server
 * route-handler runtime). Add `registerToolNarrower(key, narrower)` calls to
 * choose which of an agent's tools each person is offered in chat, keyed on
 * the turn's agent, person, context and scope hint — e.g. offer the refund
 * tool only to people with a support role.
 *
 * Narrow-only: a narrower can only take tools away; a name the agent does not
 * bind is ignored. It fails closed: a narrower that throws leaves that turn
 * with no tools, and an init that throws leaves every turn with no tools until
 * it is fixed. Empty registry = every bound tool is offered, as today.
 *
 * Full guide: CUSTOMIZATION.md §4 · .context/orchestration/chat.md
 */
export function initAppToolNarrowers(): void {
  // No app tool narrowers by default.
}
