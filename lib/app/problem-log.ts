/**
 * Your app's part of the problem log: its areas, its codes with a plain
 * message each, how long entries are kept, and how many an org may have in an
 * hour (sunrise#1560).
 *
 * **Fork-owned scaffold** — Sunrise ships this empty and does NOT change it
 * after release, so your edits here merge cleanly on upgrade (the stable
 * contract is this file's export, not its body).
 *
 * Every server failure with an org is kept in that org's problem log, under
 * the reference the person was shown. Until you register codes, your app's
 * failures are there under Sunrise's general ones ("Something went wrong
 * while handling a request."). Register a code to say something more useful:
 *
 * - throw or answer with it (`new APIError('…', 'EXPORT_FAILED', 502)`,
 *   `errorResponse('…', { code: 'EXPORT_FAILED', status: 502 })`) and the entry
 *   uses it; or
 * - name it where you record the failure, in a route, a stream or a job:
 *   `recordFailure('Export failed', err, { problem: { code: 'EXPORT_FAILED',
 *   related: { kind: 'export', id: exportId } } })`.
 *
 * The messages are read by an org's admins, who did not write the code. Say
 * what did not happen, and nothing they could not act on or repeat.
 *
 * Auto-wired: `lib/problem-log/registry.ts` calls this once, lazily, before
 * its first read. Register inside this function, not at the module's top
 * level, so a throw rolls back. If it throws, none of your areas is
 * registered, your failures are kept under Sunrise's general codes, and no
 * entry is deleted until it is fixed, since your retention period is unknown.
 *
 * @example
 * ```ts
 * import { configureProblemLog, registerProblemArea } from '@/lib/problem-log/registry';
 *
 * export function initAppProblemLog(): void {
 *   registerProblemArea({
 *     key: 'exports',
 *     label: 'Exports',
 *     codes: {
 *       EXPORT_FAILED: 'An export could not be finished.',
 *       EXPORT_SOURCE_GONE: null, // no message of its own: a general one is shown
 *     },
 *     relatedKinds: ['export'],
 *   });
 *   configureProblemLog({ retentionDays: 30 });
 * }
 * ```
 *
 * Full guide: .context/errors/problem-log.md
 */
export function initAppProblemLog(): void {
  // No areas or codes of the app's own by default.
}
