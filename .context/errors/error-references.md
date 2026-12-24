# Error References

**Related**: [Problem Log](./problem-log.md) | [Error Handling Overview](./overview.md) | [Request Context](../logging/request-context.md)

Every server failure shows the person a short code, such as `K7QM-3XTP`. The
same code is on the failure's log line. Someone reports the code, and whoever
supports them finds the failure by searching for it.

## Quick Reference

| Need                                      | Use                                                                           |
| ----------------------------------------- | ----------------------------------------------------------------------------- |
| Log a failure and get its reference       | `recordFailure(message, error, options)` from `@/lib/errors/failure`          |
| Answer with a reference you have          | `errorResponse(message, { status: 502, reference })`                          |
| Read it from a failed call in the browser | `error.reference` on an `APIClientError`                                      |
| Show it                                   | `<ErrorReference reference={…} />` from `@/components/errors/error-reference` |
| Get one for an error page of your own     | `useErrorReference(error)` from `@/lib/hooks/use-error-reference`             |
| Put the request ID in scope with no guard | `runInRequestScope(request, fn)` from `@/lib/logging/request-scope`           |

## Looking one up

Search the logs for the reference, or type it into the search box at
`/admin/logs`. The line it is on has the real error, its stack, and the
`requestId`. Search for that ID to see the rest of what the request logged.

A failure that happened in an org is in that org's [problem log](./problem-log.md)
too. Platform staff can find it, with its request ID, at
`GET /api/v1/admin/problems?reference=…`.

`/admin/logs` holds the last 1,000 lines of one server process. For anything
older, or more than one instance, search your log service.

**At `TENANCY_MODE=multi`, search your log service, not `/admin/logs`.** The page
shows a reader only the lines logged inside their own org. These are logged
outside any org, so nobody using the page in a browser sees them:

- a page that failed to render on the server
- a crash in the browser, even for someone signed in
- a failure in a route with no auth guard, unless the route enters an org itself
- a failure before the guard has settled which org the request is for

A platform-admin API key with no org can read them through
`GET /api/v1/admin/logs`, and then sees only lines logged outside an org. At
`single` everyone who can open the page sees every line.

## Which failures have one

Any response with a 5xx status, including 501, 502, 503 and "not configured"
answers: the person looking at it cannot fix it.

A 4xx never has one. The person can act on it, and the message says how. A
reference passed to `errorResponse()` with a 4xx status is left out.

| Failure                                      | Where the reference comes from                                          |
| -------------------------------------------- | ----------------------------------------------------------------------- |
| A route that throws                          | `handleAPIError()`, which the auth guards also call                     |
| A route that answers `errorResponse(…, 5xx)` | `errorResponse()` logs a line itself when it is given no reference      |
| A stream whose source throws                 | `sseResponse()`, on the last frame                                      |
| A chat turn that crashes                     | The chat handler, on its `error` event                                  |
| A page that fails to render on the server    | `onRequestError` in `instrumentation.ts`, worked out from Next's digest |
| A crash in the browser                       | `POST /api/v1/client-errors`, which the error page calls                |

Not covered: 5xx answers from better-auth's own routes, JSON-RPC errors from the
MCP route, `/api/health`, and the reusable `components/error-boundary.tsx`.

## In your own route

A route that throws, or that answers `errorResponse()` with a 5xx, needs nothing.
A route that catches an error and answers in its own words should record the
error, so that the line with the reference is the one that says what went wrong:

```typescript
} catch (err) {
  const reference = recordFailure('Order export failed', err, { log, meta: { orderId } });
  return errorResponse('Could not export the order', {
    code: 'EXPORT_FAILED',
    status: 502,
    reference,
  });
}
```

Use `recordFailure()` **instead of** `log.error()`, not after it. With both, one
failure is two log lines. The same goes for `handleAPIError()`: to log with the
route's own logger and message, pass them,
`handleAPIError(error, { request, log, logMessage: 'Failed to export' })`. In a route with no auth guard, add `request` to the
options so the line has the request ID.

In a stream that sends its own error events, put the returned value on the event:

```typescript
yield { type: 'error', code: 'export_failed', reference: recordFailure('Export failed', err) };
```

An error recorded in a route or a stream and then thrown on keeps its reference
and is logged once, as long as the request ID is known both times: behind an auth
guard, or with `request` passed. With no request ID, the same error object could
belong to another person's request, so each `recordFailure()` logs its own line
with its own reference. The person sees the last one, and every one can be found.

## Pages that fail

**On the server.** Next sends the browser only a digest of the error, so the
reference is worked out from the digest: once by `onRequestError` for the log
line, once by the error page. The digest is made from the error's message and
stack, so the same fault at the same place gives **the same reference each
time**. The time and the request ID tell two of them apart. Every other
reference is new for each failure.

A page does not need to call `recordFailure()` before it throws. If it does, there
are two lines: its own, with a reference nobody is shown, and the one from
`onRequestError`, with the reference on the page.

**In the browser.** The error page tells the server which kind of error it was,
and shows the reference that comes back. If the report does not get through
(offline, over the rate limit, more than 10 seconds), the page shows no
reference: one that is in no log would send people looking for nothing. The log
line says which error page and which kind of error, and has no message, stack or
address, because the route is public. With Sentry set up it has the Sentry event
ID, and the stack is there.

## Rules

- **Never make a reference yourself, or in the browser.** `recordFailure()` is
  the one place a failure gets one, because it is also what logs it.
- **Never show the request ID instead.** A caller can choose its own
  `x-request-id`, so it can repeat and it can say anything.
- **Never pass a value a caller sent as `reference`.**
- Production responses say nothing else about the error: no stack, no exception
  text.

## The format

Eight characters in two groups, from the digits 2 to 9 and 16 capitals. There
are no vowels, and none of the characters that are mistaken for another: no 0 or
O, no 1, I or L, no Z, S or B. There are about 110 billion references.

## See Also

- [Problem Log](./problem-log.md) - What an org's admins can read about its failures
- `lib/errors/reference.ts` - Making and checking a reference
- `lib/errors/failure.ts` - `recordFailure()`
- `lib/errors/request-error.ts` - Failures Next catches
- `lib/errors/browser-crash.ts` and `app/api/v1/client-errors/route.ts` - Browser crashes
