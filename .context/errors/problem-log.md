# Problem Log

**Related**: [Error References](./error-references.md) | [Org Endpoints](../api/org-endpoints.md) | [Row Isolation](../tenancy/isolation.md)

Each org has a log of what failed in it. An entry has the reference the person
was shown, the area, a plain message, when, who was signed in, and, when the code
says so, the record it was about. Sunrise fills it and lets an org's admins read
it over the API. It has no page: a fork builds the one its customers see.

The log line is still where the real error is. The problem log is for people who
cannot read the server's log.

## Quick Reference

| Need                                         | Use                                                                        |
| -------------------------------------------- | -------------------------------------------------------------------------- |
| Record a failure from a route, stream or job | `recordFailure(message, error, { problem })` from `@/lib/errors/failure`   |
| Your own areas, codes and messages           | `registerProblemArea()` in `initAppProblemLog()`, `lib/app/problem-log.ts` |
| How long entries are kept, and how many      | `configureProblemLog({ retentionDays, maxPerHour })`, in the same function |
| List an org's entries over the API           | `GET /api/v1/orgs/[id]/problems`                                           |
| List them from a server page of your own     | `listProblems(options)` from `@/lib/problem-log/read`, inside the org      |
| Find a reference in any org, as staff        | `GET /api/v1/admin/problems?reference=K7QM-3XTP`                           |
| Fill a filter with every area and its codes  | `listProblemAreas()` from `@/lib/problem-log/registry`                     |
| Turn it on in a script that runs jobs        | `installProblemCapture()` from `@/lib/problem-log/capture`                 |

## What is stored

| Column                     | Holds                                                                                   |
| -------------------------- | --------------------------------------------------------------------------------------- |
| `orgId`                    | The org. Deleted with it                                                                |
| `reference`                | What the person was shown. **Not unique**: the same fault on a page repeats it          |
| `area`, `code`             | From Sunrise's list or the app's. Any other code is stored as `REQUEST_FAILED`          |
| `userId`                   | Who was signed in. Emptied when they are erased; the entry stays                        |
| `relatedKind`, `relatedId` | The record it was about: a registered kind, and something shaped like an id, or neither |
| `requestId`                | For platform staff. Left out when it is not shaped like an id, as a caller can send one |
| `createdAt`                | When it failed                                                                          |

Never a stack, exception text, a request body, a URL, or words from a caller.
The message is not stored: it is looked up from the code when the entry is read,
so rewording it changes old entries too.

**Give a related record's id, never its name**, and never an id that is itself
personal, such as an email address. (Anything with an `@` or a space is dropped.)

## Adding your own codes

```typescript
// lib/app/problem-log.ts
import { configureProblemLog, registerProblemArea } from '@/lib/problem-log/registry';

export function initAppProblemLog(): void {
  registerProblemArea({
    key: 'exports',
    label: 'Exports',
    codes: {
      EXPORT_FAILED: 'An export could not be finished.',
      EXPORT_SOURCE_GONE: null, // shown as "Something went wrong."
    },
    relatedKinds: ['export'],
  });
  configureProblemLog({ retentionDays: 30 });
}
```

A route that already throws `new APIError('…', 'EXPORT_FAILED', 502)`, or answers
`errorResponse('…', { code: 'EXPORT_FAILED', status: 502 })`, needs nothing else:
the code is found on the error or the answer. To point at a record, or in a
stream or a job, name it:

```typescript
const reference = recordFailure('Export failed', err, {
  problem: { code: 'EXPORT_FAILED', related: { kind: 'export', id: exportId } },
});
```

A code belongs to one area, and cannot be one of Sunrise's: `REQUEST_FAILED`,
`STREAM_FAILED`, `CHAT_FAILED`, `PAGE_FAILED` and `BROWSER_CRASHED`. Their words
are in the catalogue under `englishOnly.api.problemLog`, where a fork can replace
them. When Sunrise's own code and one of the app's both fit, the app's is stored.

A mistake in `initAppProblemLog()` registers nothing and logs why. Failures are
still kept, under Sunrise's codes, and nothing is deleted until it is fixed, as
the retention period is not known.

## Which failures are kept

Every failure `recordFailure()` logs, when an org can be named:

| Failure                                                                  | Which org                                                       |
| ------------------------------------------------------------------------ | --------------------------------------------------------------- |
| A guarded route or stream, a chat turn                                   | The org the guard entered                                       |
| A job run with `runAsOrg()`                                              | That org                                                        |
| A page, a server action, or a route with no guard that lets an error out | The org of the person's session, checked as a guard would       |
| A crash in the browser                                                   | The same, and only for someone signed in: anyone can report one |
| Any of these with no org, at `single`                                    | The install org (not a browser crash)                           |
| Any of these with no org, at `multi`                                     | None. It is logged only                                         |

So at `multi` these are in the log and in no org's problem log: a failure for
someone signed out, one before the guard has settled the org, one with a platform
admin's API key, and a route that enters an org only for part of its work and
fails outside it (the approval-token routes). Failures that have no reference
(better-auth's own routes, MCP's JSON-RPC errors, and Sunrise's own background
jobs and workflow runs, which keep their own records) have no entry either.

One failure is one entry, though several places may handle it. A page that
records an error and then throws it logs two references; its entry has the one
the person sees. A page and an API call that both fail are two failures.

## How it is written

`recordFailure()` logs first, then hands the failure over. Then:

- **The response does not wait.** The write starts at once and runs on its own;
  `after()` keeps a serverless function alive for it.
- **It has its own transaction**, so a failing one that rolls back takes nothing
  with it.
- **Nothing here can fail a request.** If the write fails, the person still has
  the reference and the log still has its line, and the log says the entry is
  missing. A failed write is never recorded as a failure.
- **In an outage it stops.** Each server process writes two at a time and lets a
  hundred wait. After one fails or takes 10 seconds, it stores none for 30
  seconds.

`instrumentation.ts` turns it on, for the server only. Tests and scripts do not
write entries unless they call `installProblemCapture()`.

In production the writes come from their own small connection pool, because Next
builds `instrumentation.ts` apart from the routes. Allow for up to two more
connections per server process.

### The limit

An org may gain **200 entries an hour** (`maxPerHour`). Past that its failures
are only logged, and one line says so. The count is read from the table, so it
holds across servers, but two writing at the same moment can each go one over:
at most the limit plus the writes in progress. The hundred waiting places are
shared by every org in the process, so a burst in one can crowd out another's.

## Reading it

**An org's admins**: `GET /api/v1/orgs/[id]/problems`, newest first. Filters:
`area`, `code`, `userId`, `reference`, `from`, `to` (ISO 8601; `to` is not
included). It never has the request ID. The policy is asked about
`{ kind: 'org.problems' }` and by default admits the org's OWNER and ADMIN. The
caller must be acting in the org, in a browser session: platform staff enter it
through support access to read this list.

**In a page of your own**, call `listProblems()` inside the org after deciding
who may see it. It reads the current org only and cannot be asked for another.

**Platform staff**: `GET /api/v1/admin/problems?reference=…` finds a reference in
every org, with the org, the time and the request ID. Search the log for the
request ID to see the rest. It is a list, because a reference can repeat. Each
lookup is logged with who made it.

## Keeping and deleting

Entries are deleted after **90 days** (`retentionDays`) by the
`problemLogRetention` job, hourly, a suspended org's too.

| Event                  | What happens                                                |
| ---------------------- | ----------------------------------------------------------- |
| A person is erased     | Their entries stay, with nobody named                       |
| A person asks for data | The reference, code, time and org of each failure of theirs |
| An org is exported     | Its entries, without the request ID                         |
| An org is erased       | Its entries are deleted                                     |

## See Also

- `lib/problem-log/capture.ts` - Taking a failure in, and the bounds on writing
- `lib/problem-log/store.ts` - Whose entry it is, the limit, the write
- `lib/problem-log/registry.ts` - Areas, codes and settings
- `lib/problem-log/read.ts` - The two reads
- `lib/problem-log/retention.ts` - Deleting old entries
