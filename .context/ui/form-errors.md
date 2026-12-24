# Form save errors

How a form shows a save the server refused. **One mechanism for every form**
(§124 owner ruling, 2026-10-26): a form never draws its own error box for a
failed save.

The failure this exists to prevent: on a long page whose Save stays on screen
as you scroll, the error was drawn at the top of the form, off-screen. Nothing
brought it into view, so the save looked like it did nothing. The stale notice
was also amber, which doesn't read as a failure.

## The pieces

| Piece                    | Where                                                  | Job                                                                                                    |
| ------------------------ | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `readSaveError()`        | `lib/errors/save-error.ts`                             | Turns what a save threw into a `SaveFailure`: a message, the named fields, `stale`                     |
| `applyFieldErrors()`     | `lib/errors/save-error.ts`                             | Puts a failure's field messages on a react-hook-form form through `setError`                           |
| `isStaleSave()`          | `lib/errors/save-error.ts`                             | Whether a save was refused as stale, for a page that needs only that                                   |
| `invalidSave()`          | `lib/errors/save-error.ts`                             | A save react-hook-form's validation blocked, as a failure: the field count, each field named           |
| `unreadableNumbers()`    | `lib/errors/save-error.ts`                             | The number fields the browser couldn't read, as a failure; `save.submit` checks it on every press      |
| `useSaveFailure()`       | `lib/hooks/use-save-failure.ts`                        | Owns a page's failure: reports what a save threw, and clears it on every press of Save                 |
| `SaveErrorText`          | `lib/errors/save-error.ts`                             | The summary's words (`forms.saveError`); `useSaveFailure` passes them in the viewer's language         |
| `apiErrorFromResponse()` | `lib/api/client.ts`                                    | The `APIClientError` a failed raw `fetch` would have raised through `apiClient`                        |
| `useCommittedDialog()`   | `lib/hooks/use-committed-dialog.ts`                    | Locks a dialog while its save runs, and clears its failure as it opens and closes                      |
| `<SaveError>`            | `components/forms/form-error.tsx`                      | Shows the failure by Save: red, `role="alert"`, brought into view and focused when it appears          |
| `<StaleSaveNotice>`      | `components/admin/orchestration/stale-save-notice.tsx` | `<SaveError>`'s stale variant, mounted on its own by a page with no `<SaveError>` (lists, the builder) |

`<FormError>` in the same file is unchanged and is **not** for a failed save:
it is the inline box for a client-side message or an auth-flow code (an OAuth
failure that comes back in the URL, shown by Sign In until the form's own
sign-in fails).

**A hand-drawn save-error box fails the build**, and so does a `<form>`
without `noValidate` or `method="post"`: `npm run check:save-errors` (in `npm run validate`, and
its own CI step). See [The check](#the-check).

The words these use ("2 fields need fixing.", "Enter a number.") are the
catalogue's `forms.saveError`. `useSaveFailure()` reads them in the viewer's
language. Called on their own, `invalidSave()`, `unreadableNumbers()` and
`fieldCount()` take an optional `SaveErrorText` and default to
`englishSaveErrorText`, which a test holds equal to the catalogue. A form
that shows a count itself uses
`useTranslations('forms.saveError')('fieldsNeedFixing', { count })`.

## The rules

1. **Placement is the form's job, movement is the component's.** Put
   `<SaveError>` directly beside the Save button that was pressed: inside the
   same sticky bar when Save is sticky, so the error stays in view with it.
   The component decides nothing about where it sits.
2. **Red, always.** A refused save failed, including a stale one.
3. **Every new failure moves.** Each failure is a new object from
   `readSaveError()`, and each one brings the error into view and takes focus,
   so a second refusal with the same message still moves. Clear it on every
   press of Save, before validation: a press that client validation blocks
   never reaches the submit handler, and an old summary must not sit beside
   the new client errors. `useSaveFailure()`'s `submit()` does both.
4. **Named fields get the focus.** When the server named fields, their
   messages go under those fields, the summary by Save says how many
   (`"2 fields need fixing."`), and focus moves to the first of them **in page
   order** (not the order the server sent). Without named fields, or when the
   first can't be found or take focus, the error box itself takes focus.
5. **Nothing the server said is lost.** A path the form has no field for joins
   the summary text instead.
   A server failure (a 5xx) also shows its reference under the message, for the
   person to quote. `readSaveError()` takes it from the `APIClientError`; a form
   does nothing. See [Error References](../errors/error-references.md).
6. **No toast.** The app has no toast system, and the stale notice needs room
   for its explanation and its Reload and Copy buttons.
7. **The form validates, not the browser.** Every `<form>` sets `noValidate`.
   Without it, a limit on an input (`required`, `min`/`max`, `type="email"`,
   `pattern`, `minLength`, a `type="number"` with no `step`) makes the browser
   block Save with a bubble of its own, before the form's validation runs, so
   none of the above happens. Validation stays client-side: before adding
   `noValidate`, check the form's schema (or, for a plain-state form, its Save
   handler) holds every limit its inputs declare, and keep the attributes for
   the spinner and keyboard. A decimal `step` (`0.1`) is a spinner increment
   here, not a rule; `step` left out means whole numbers, so the schema says
   `.int()`. One limit no schema can hold: a number field the browser can't
   read (`1,000` in Firefox, `1e` in Chrome) reads as `''`, which a form takes
   for blank, so a typed budget would save as no cap. `save.submit` blocks
   that press first ("1 field needs a number.", focus on the field); a form
   that holds its failure itself calls `unreadableNumbers(e.currentTarget)` at
   the top of its submit.

## Reading the failure

The server sends field errors in two shapes; `readSaveError()` reads both.

| Sender                                        | `details` shape                   |
| --------------------------------------------- | --------------------------------- |
| `validateRequestBody` / `validateQueryParams` | `{ errors: [{ path, message }] }` |
| `handleAPIError` on a raw `ZodError`          | `Record<path, string[]>`          |

Both come from a `VALIDATION_ERROR`, and only that code is read for fields:
another error's `details` can be record-shaped metadata
(`{ unknownIds: [...] }`), which is not fields. A route that answers
`VALIDATION_ERROR` with metadata of its own sends it beside the list shape,
which wins (`{ errors: [...], unknownProviders: [...] }` from the org
providers `PUT`); bare, it would be read as a field named `unknownProviders`.

Every distinct message for a field is kept, joined, under that field: when
several paths land on one field (each element of an array), each problem is
said at once rather than costing another save.

**Server paths are not form field names.** A form declares a table from the
server path to the field that shows it. The table is typed to the form's own
field names, so `applyFieldErrors()` can only set fields the form has:

```ts
const SERVER_FIELDS: Partial<Record<string, keyof SettingsFormData>> = {
  defaultApprovalTimeoutMs: 'approvalTimeout',
  'searchConfig.bm25Weight': 'bm25Weight',
  // a path missing here (escalationConfig.emailAddresses.0) joins the summary
};
```

**List only fields that render their error** (`errors.x?.message` under the
control). A select or switch that renders none must stay out of the table, so
its message reaches the summary; mapped, it would be set on the form and shown
nowhere. The same goes for a field the form shows only in some states (the
agent form's trigger keywords, the capability form's approval timeout): add
it to a memoised table only while it shows. An array element's path
(`retryBackoffMs.1`) falls back to its array's entry, so the table lists the
array once.

Every mapped field needs a `name` or `id` on the page equal to its field name,
or focus can't reach it: a Select's trigger takes the `id`, and a checkbox
group takes it on its `role="group"` wrapper with `tabIndex={-1}`.

Without a table, each server path is taken as the field name. That is for a
plain-state form placing messages itself; a react-hook-form form always
passes a table, and the types refuse it otherwise.

An error the server never wrote gets the form's `fallback` message: a thrown
bug, and the network failures and non-JSON responses `apiClient` raises as
`NETWORK_ERROR` / `INVALID_RESPONSE`, whose own text ("Failed to fetch") is the
browser's.

Keep a path out of the table when the server's message wouldn't make sense
under the field: the webhook form's `retryBackoffMs` messages are in
milliseconds, and its field takes seconds.

## Recipe: a react-hook-form form

```tsx
const { setError, handleSubmit, formState: { errors }, ... } = useForm<FormData>(...);
const save = useSaveFailure({
  fallback: 'Could not save. Try again in a moment.',
  fields: SERVER_FIELDS,
  setError,
  errors, // the summary follows the fields as they are fixed
});

const onSubmit = async (values: FormData) => {
  try {
    await apiClient.patch(url, { body: values });
  } catch (err) {
    save.report(err); // reads it, sets field messages, shows it
  }
};

<form method="post" noValidate onSubmit={save.submit(handleSubmit(onSubmit, save.invalid))}>

// beside Save:
<div className="sticky bottom-4 space-y-2">
  <SaveError failure={save.failure} stale={{ what: 'This record' }} />
  <Button type="submit">Save</Button>
</div>
```

The field renders its message as it already does (`errors.x?.message`).
`save.invalid` is react-hook-form's `onInvalid`: when the form's own
validation blocks Save, it puts `"2 fields need fixing."` by Save and focus on
the first blocked field in page order (a field in an array by its registered
path, `variants.1.label`).

**Pass `errors`** (`formState.errors`) **so the summary follows the fields**
(t-1013). Without it the count stays as it was at the press. The person fixes
every field, the field messages go, and `"3 fields need fixing."` stays by Save
until they press it again: the form looks valid but says it is broken. With
it, the count drops as fields are fixed and the summary goes when none are
left. These are updates to the failure already showing (`updated: true`), so
`<SaveError>` shows them without moving focus away from the field being typed
in. Only a save react-hook-form's validation blocked follows the fields. A
server's failure, one the page showed with `show()` or `block()`, and an
unreadable number (`"1 field needs a number."`) stay until the next Save,
because react-hook-form's errors don't say when they were fixed. A server
message `report()` put on a field is still cleared from that field when it
re-validates; only the summary by Save stays. Since `useSaveFailure` now reads
`errors`, call it after `useForm`.

Once the count reaches zero the failure is cleared, not hidden: a field broken
again afterwards shows its own message, and the summary comes back only on the
next press. A count that goes back up, even to what the press said, is still
an update and moves nothing.

A form that holds its failure in its own state passes
`(errors) => setSaveFailure(invalidSave(errors))` instead, and keeps the count
from the press. Prefer the hook: Sunrise's own forms all use it.
`report()` passes `shouldFocus: false` to `setError`, because `<SaveError>`
does the focusing and picks the first field in page order. It returns the
failure, so a caller can branch on `stale`.

A check the form makes itself when Save is pressed (invalid JSON in an editor,
a name that must match the slug) is a failed save too: `save.show(message)`
puts it in the same place.

A form whose blocked save needs its own wording passes `summarise`, a
function of the errors that builds the failure in place of `invalidSave`. The
agent and capability forms do: they are **tabbed**, so their summary names
only the fields `<SaveError>` can bring forward (their `SERVER_FIELDS`
entries), and the agent form lists the blocked fields under their tabs. The
hook runs it on the press and again as the fields change, so it follows them
like the default count (t-1029). Don't build that summary in `onInvalid` and
pass it to `show()`: a shown failure stays until the next Save.

```tsx
const summarise = useCallback(
  (errors: FieldErrors<FormData>): SaveFailure<string> => {
    const fields = namedFields(errors); // only SERVER_FIELDS entries
    return { message: fieldCount(fields.length), stale: false, fields };
  },
  [serverFields]
);
const save = useSaveFailure({ fallback, fields: serverFields, setError, errors, summarise });
<form method="post" noValidate onSubmit={save.submit(handleSubmit(onSubmit, save.invalid))}>
```

The summary goes once no field is blocked, whatever `summarise` returns for
no fields.

A load error is not a save error. When a form shared one state between them,
split it: the load error keeps its own display.

## Recipe: a plain-state form

`useSaveFailure({ fallback, fields: NO_SERVER_FIELDS })`: with an empty table
every server message joins the summary by Save, which is right for a form that
renders no message under its controls. Use the exported constant, not an
inline `{}`: a new table each render gives `save.report` a new identity each
render. A plain form that does place messages passes a
table (or none, to take server paths as field names), and renders each
`save.failure.fields` entry under its field. Call `save.clear()` first thing in
the Save handler when there is no `<form onSubmit>` to wrap.

Its own checks go through `save.block()`, with each field named as its input
is (`id` or `name`), so their messages show by Save and focus goes to the
first. It returns whether it blocked:

```tsx
const problems = name.trim() ? [] : [{ field: 'name', message: 'Name is required.' }];
if (save.block(problems)) return;
```

## Recipe: an auth flow

better-auth's refusals are not `APIClientError`s, so `readSaveError()` can't
read them: `save.show(message)` puts better-auth's message in the same place,
and the `catch` still goes through `save.report(err)` (a network failure gets
the fallback, not the browser's "Failed to fetch").

```tsx
await authClient.signIn.email(body, {
  onError: (ctx) => save.show(ctx.error.message || 'Invalid email or password'),
});
```

**better-auth answers a refusal; it does not throw one** (`lib/auth/client.ts`
sets no `throw: true`). A call with no `onError` must read `error` from its
result, or a refusal looks like success. The password form did exactly that
until t-950: a wrong current password showed "Password changed successfully".

```tsx
const { error } = await authClient.changePassword({ currentPassword, newPassword });
if (error) {
  if (error.code === 'INVALID_PASSWORD') {
    setError('currentPassword', { type: 'server', message: WRONG });
    save.show(tSave('fieldsNeedFixing', { count: 1 }), [
      { field: 'currentPassword', message: WRONG },
    ]); // focuses it
  } else save.show(error.message);
  return;
}
```

A raw `fetch` to a better-auth endpoint (`/api/auth/send-verification-email`)
gets `{ code, message }` back, not the API envelope: show its `message` from
the `!res.ok` branch, and leave `catch` to the fallback.

## Recipe: a dialog

An action confirmed in a dialog shows its failure **inside the dialog**,
directly above its buttons, and the dialog **stays open** on failure, so the
person can read it and try again or cancel. Close it only on success. Radix's
`AlertDialogAction` closes the dialog on click, so its handler calls
`e.preventDefault()`. A dialog that closes and then shows the error elsewhere,
or draws it behind its own overlay, loses it (owner ruling, 2026-10-28).

While the action is in flight the dialog is committed to it: the action
button **and** Cancel are disabled, and the close Radix asks for (Escape, an
outside click) is ignored. Otherwise a second click sends the request twice,
and a failure arriving after the dialog closed is shown nowhere. The dialog's
failure is cleared **as it closes**, however it closes, and again as it
opens, so one row's failure never appears in the next row's dialog (clearing
only after an open lets the old failure render, be announced and take focus
first). `useCommittedDialog()` does all of it; a dialog that
saves uses it rather than writing the guards out:

```tsx
const dialog = useCommittedDialog({
  open: !!target,
  pending: deleting,
  onClose: () => setTarget(null),
  clear: deleteSave.clear,
});

<AlertDialog open={!!target} onOpenChange={dialog.onOpenChange}>
  …
  <SaveError failure={deleteSave.failure} />
  <AlertDialogFooter>
    <AlertDialogCancel {...dialog.cancelProps}>Cancel</AlertDialogCancel>
    <AlertDialogAction {...dialog.actionProps()} onClick={(e) => dialog.confirm(e, handleDelete)}>
      Delete
    </AlertDialogAction>
  </AlertDialogFooter>
</AlertDialog>;
```

`actionProps({ disabled })` adds the action's own reasons to be disabled (an
empty required reason). `confirm(e, run)` takes the action at click time, not
during render, so an action that reads a ref passes the React Compiler's
`react-hooks/refs` rule. A dialog that opens through its own
`DialogTrigger` passes `onOpen`. The save closes the dialog itself on
success.

A controlled dialog with no `DialogTrigger` returns no focus when it closes.
One with a trigger hands focus back to it, after a failure shown outside the
dialog has taken focus: prevent that with
`onCloseAutoFocus={(e) => e.preventDefault()}` on that close.

## A page that sends its own `fetch`

`readSaveError()` reads an `APIClientError`; anything else gets the fallback.
A save sent through `apiClient` throws one. A page that has to send its own
`fetch` (a multipart upload, a stream) turns a failed response into the same
error before reporting it:

```ts
const res = await fetch(url, { method: 'POST', body: formData });
if (!res.ok) throw await apiErrorFromResponse(res);
```

Prefer moving a plain JSON save to `apiClient` over this.

## Recipe: a list's row actions

A toggle, delete or retry in a row has no Save to sit beside. Each list
renders **one** `<SaveError>` directly above its table, fed by one
`useSaveFailure()`; every row action clears it, then reports into it. It
brings itself into view and takes focus, so a failure on row 40 is not lost
off-screen (owner ruling, 2026-10-28). An action confirmed in a dialog follows
the dialog recipe instead.

The box sits away from the row, so say which row: a second argument to
`report` leads the server's message with it, as in
``save.report(err, `Couldn't update "${agent.name}"`)``. A bulk action names
the action (`Bulk deactivate failed`).

A refresh after a save that succeeded is not part of the save. Re-read the
list outside the save's `try`, so a failed refresh isn't reported as the
save failing (a new key's plaintext is already on screen by then). A bulk
action that fails part-way does refresh, so what it did delete goes.

## Finding the field to focus

`<SaveError>` looks inside its enclosing `<form>` (or the document) for an
element whose `name`, or failing that `id`, is a named field. So **a field
can only receive focus if its control carries the field name as `name` or
`id`**. `register()` sets `name`; a `Controller`-driven control (a Select, a
Switch) needs an `id` equal to its field name. A control with neither (a
checkbox group, a multi-select with its own id) still shows its message under
itself, but focus then goes to the summary.

Focus goes to a field only when **every** named field is on the page: with
one missing, the first in page order is unknown, and focusing a later field
would skip an earlier error. It also has to take focus (a disabled input
doesn't). Otherwise the error box takes focus: nothing is lost, the person
just lands on the summary.

## A field on a hidden tab

A field on a tab that isn't showing is as invisible as one off-screen. A
tabbed form controls its tabs and passes `onRevealField`:

```tsx
<SaveError failure={save.failure} onRevealField={(fields) => setTab(earliestTabHolding(fields))} />
```

When not every named field is on the page, `<SaveError>` calls it with all of
them. The form brings forward the **earliest tab, in tab order**, holding one;
when that is the tab already showing, it changes nothing. `<SaveError>` then
looks again over the next few frames and focuses the first named field on the
page. With errors on two tabs, focus goes to the earlier tab's field; the
summary by Save says how many fields need fixing, and the next save brings the
other tab forward. Without `onRevealField`, the error box takes focus.

**A switch that commits late.** A field found in those frames can be on the tab
being left: the switch hasn't committed yet. So for two seconds after the
reveal (`WATCH_MS`), `<SaveError>` watches the form. When the field it focused
unmounts and focus falls to the page with it, that is the switch landing, and
focus moves to the revealed field, or to the error box if none can take it.
This is timed, not counted in frames, because a busy scheduler or a slow device
can hold a commit back past any number of frames (t-997). Before this, such a
switch left focus on `<body>`.

Focus the person moved stays where they put it. If they click or tab elsewhere
while it waits, including on blank space (focus then sits on `<body>` while the
field is still there), the watch ends, so the field unmounting later moves
nothing. An update to the failure while it waits (a field being fixed) leaves
the watch running: `<SaveError>` keys its focus on the press, not on each
failure object. A parent re-rendering, with a new `onRevealField` or not,
starts nothing: only a new press does.

The agent form derives its field → tab map from the agent field registry
(`fieldToTab()`); the capability form declares one beside its table.

## The stale variant

A 412 `STALE_RECORD` (§122) sets `failure.stale`. `<SaveError>` renders the
stale body (what changed, that nothing was saved, **Reload**, and **Copy my
changes** when the page can copy its edits out) when it is given `stale`
props:

```tsx
<SaveError failure={saveFailure} stale={{ what: 'The escalation list', onReload, onCopyChanges }} />
```

Without `stale` props, a stale failure shows its message like any other.

A page that shows the stale notice without a `<SaveError>` (a list whose row
toggles are refused, the workflow builder's toolbar) tells a stale refusal
apart with `isStaleSave(err)` and mounts `<StaleSaveNotice>` with the same
props. It is the same component, so it is
red and moves too. Mounting it is what counts as "appearing", so the page
counts refusals and keys the notice on the count, which remounts it on each
one without hiding it in between (another row's toggle succeeding must not
take the reload prompt away):

```tsx
const [stale, setStale] = useState(0); // refused: setStale((n) => n + 1); reloaded: setStale(0)
{
  stale > 0 && <StaleSaveNotice key={stale} what="That schedule" onReload={reload} />;
}
```

## The check

`scripts/ci/save-error-boxes.ts` (run by `npm run check:save-errors`) reports
a component that renders its own red or destructive box around state a
**mutation**'s failure set. It reads the TypeScript, not class names: 92
components that submit use red classes legitimately (field messages, delete
buttons, load panels).

- **A mutation**: `apiClient.post|patch|put|delete`, a `fetch` with a
  `method` other than `'GET'` (a shorthand `{ method }` counts), or an
  `authClient` call other than a read (`getSession`, `useSession`, `list…`).
- **State it set**: a `useState` setter called with a value in the `catch`
  after one, in a `.catch()` on one's promise chain, in better-auth's
  `onError`, or in either branch of an `if` on one's result (awaited, or a
  `.then((res) => …)` callback's parameter). A value that state flows into
  (`const displayError = error || oauthMessage`, `results[id]`,
  `{ ...fieldErrors }`) counts as it; one it only decides
  (`const label = error ? 'Retry' : 'Save'`) does not.
- **A box**: an element whose `className` names a red or destructive colour,
  showing that state as text (`{error}`, `{error.message}`, `{error || '…'}`).

Not reported: a load error (its `try` reads), `<SaveError>`/`<FormError>`
(they draw the box), and a state that only picks what renders.

It cannot tell a run, test or export from a save: both are a POST. Those are
declared, with the reason, in `BOX_EXEMPTIONS` (`path#state`); an exemption
that stops matching fails the run, so the list can't outlive what it
excuses. **A fork** doesn't edit that core file: it puts
`{/* save-error-box-ignore: <why> */}` on the line directly above the box, or
`// save-error-box-ignore: <why>` where the box sits inside parentheses
(`{error && (`), since JSX braces don't parse there. The reason is required.

**A `<form>` without `noValidate`** is reported too
(`scanBrowserValidation`), whatever its inputs: an input from another file
brings its limits with it, and a scan of one file can't see them. On a form
with no limits `noValidate` changes nothing. `noValidate={false}`, or a value
it can't read, counts as missing. A form that must keep the browser's checks
puts `{/* browser-validation-ignore: <why> */}` on the line above the
`<form>` (or `//` inside parentheses); the reason is required.

**A `<form>` without `method="post"`** is reported as well (`scanFormMethod`),
for the reason in [Before the page has loaded](#before-the-page-has-loaded).
`method="get"`, or a value it can't read, counts as missing. A form whose
fields belong in the URL, such as a search box, puts
`{/* form-method-ignore: <why> */}` on the line above the `<form>` (or `//`
inside parentheses); the reason is required. So does a `<form action={fn}>`:
React sends it by POST and refuses a `method` beside it, and the scan can't tell
a function from a string held in a variable.

What it can't see is listed at the top of the file (a reducer's state, a
setter passed to a helper, a client other than these three). It also matches
state by name across a file, so two components in one file that each declare
`[error, setError]` share it; the marker excuses a load panel caught that way. It raises the
floor; review still matters.

## Before the page has loaded

A server-rendered form works as plain HTML until React attaches `onSubmit`, and
`register()` has already named its inputs. With no `method`, a press in that
window (slow load, blocked script, a chunk missing after a deploy, or no
JavaScript at all) is a GET with every field in the query string, so a password
lands in browser history and in the logs of whatever fronts the site (t-998).

- **Every `<form>` sets `method="post"`.** The fields go in the body instead. A
  URL-encoded POST to a page route renders the page again and nothing reads the
  body, so a press this early does nothing. Where the proxy redirects that page
  (signed out, or already signed in), it answers with a 303, so the browser
  follows with a GET and drops the body. `onSubmit` still takes over once React
  has loaded, and the attribute changes nothing after that. An
  `encType="multipart/form-data"` form differs: Next treats that POST as a Server
  Action, so an early press shows a plain-text error, not the page.
- **A form a signed-out visitor uses, or that changes a password, renders
  `<NoScriptNotice />` first**, so someone with no JavaScript is told before
  typing. A form that only appears once data has loaded puts it in the loading
  state instead, as `accept-invite-form` does, because the form itself never
  reaches them. Admin forms don't need it: the admin console doesn't work
  without JavaScript at all.

**What `<noscript>` can't cover.** It shows only when scripting is off. Someone
whose scripts are on but failing gets no message: pressing too early brings back
an empty form, and a blocked script or a chunk missing after a deploy does so on
every press, because the same bundle fails again. Nothing leaks in either case,
but that person sees what looks like a failed sign-in.

## Out of scope

Load and run errors in panels (execution detail, evaluation runner), error
boundaries, and `ErrorCard` are not save errors and keep their own display.

## Where it is used

- `components/admin/orchestration/settings-form.tsx`: sticky Save at the
  bottom. Only the escalation list is versioned there, so a stale save is
  always that list.
- `components/admin/orchestration/webhook-form.tsx`: sticky Save in the top
  bar.
- The agent and capability forms: sticky Save in the top bar, and tabs.
- The other admin forms with a Save button (profiles, providers, models,
  default models, embedding model, widget appearance, MCP settings,
  evaluations, triggers, feature flags, users, members, support grants, org
  providers).
- The admin lists and dialogs (t-960): users, invitations, members, flags,
  support grants; agents, capabilities, providers and the setup wizard;
  knowledge and MCP; evaluations, experiments, workflows, schedules,
  executions, approvals, webhooks and triggers. Each list has one box above
  its table; each confirm dialog keeps its failure inside and stays open.
- The sign-in and account forms (t-950): sign-in (and its send-verification
  button), sign-up, both steps of password reset, invitation, contact,
  profile, password, preferences, avatar, delete account (a committed
  dialog), the two verify-email pages and the dashboard's email status card.
- `<StaleSaveNotice>`: webhooks table, workflow schedules tab, workflow
  builder.

Not converted, by rule: load errors, test / run / preview / search actions
(test buttons, the audit-models and rerun dialogs, the builder's run panel,
the pairwise judge, LLM generation previews, knowledge search), the chat's
messages (its approval card's approve and reject are converted), and org
switches. Each is declared in `BOX_EXEMPTIONS` with its reason.

## Testing a failed save

`<SaveError>` moves focus in a passive effect, after the commit. Don't change it to a layout effect: a closing dialog's trap would bounce focus to `<body>`. A test can still assert focus straight after `findByRole('alert')`, because `tests/setup.ts` runs pending effects at the end of every async query. A field on a hidden tab takes focus on a later frame, so wait for that.
