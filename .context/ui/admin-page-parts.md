# Admin Page Parts

What Sunrise's admin pages are built from, and what a fork's admin pages can
be built from too (sunrise#1444). The parts live in
`components/admin/page-parts/`. Restyle them from `app/brand-theme.css`, never
by editing a page.

## Why they exist

Each admin page used to lay itself out by hand. Most drew a heading of their
own under the header strip's title, so the page had two titles (and two `<h1>`
elements), and put forms and tables straight on the background. Beside a
fork's restyled pages they looked like a different product, and restyling them
in the fork meant carrying an edit on each page through every sync. With
shared parts, one change to the theme restyles every page.

## The rules

A page built from the parts:

- **draws no title of its own.** The header strip (`components/admin/admin-header.tsx`)
  is the page's one title. It names a segment from `admin.nav` or the
  fork's `lib/app/admin-breadcrumbs.ts`. A record page names its record with
  `<BreadcrumbLabel segment={id} label={name} />`
  (`components/admin/breadcrumb-context.tsx`); without it, the strip shows the
  raw id.
- **starts with a `<PageHeader>`**: one line on what the page is for, in
  plain words, and an ⓘ for anything longer.
- **puts nothing on the canvas but the header row.** Everything else goes in a
  `<SectionCard>`, a `<TableCard>` or a `<Note>`.
- **shows a link to another page as a visible button**, through `PageHeader`'s
  `links`. Never inside a ⋯ menu: nobody guesses a link is behind an actions
  button, and a menu with one item opens as what looks like a tooltip.
- **uses ⓘ only for help that opens** (`<FieldHelp>`). Information on a note
  has no icon; a warning has its triangle. See
  [contextual-help.md](./contextual-help.md#the-info-icon-always-opens-help).

A table row's own ⋯ menu is the exception to the menu rule: a row has no room
for a button per action. Even there, keep links out of it. The users table
shows Edit as a link button and Delete as a button rather than a menu.

## The parts

| Part         | File               | Use                                                                                                                                                                                                                     |
| ------------ | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Page header  | `page-header.tsx`  | `<PageHeader description help links action menu>`. No title. Buttons left to right: links (each with an arrow), a lone secondary action as a plain button, the main action, then a ⋯ menu only for two or more actions. |
| Section card | `section-card.tsx` | `<SectionCard title titleId description action footer flush as labelledBy>`. A card with a hairline edge; a titled card is a region named by its title. `labelledBy` names it by a heading its body draws.              |
| Table card   | `table-card.tsx`   | `<TableCard label title description action toolbar footer>`. The table edge to edge in its card, the toolbar (search, filters) above and paging below; `label` names the region.                                        |
| Settings row | `settings-row.tsx` | `<SettingsRow label htmlFor hint help>`. The label and its ⓘ on the left, the control on the right; stacks below `sm`. Stack rows in a `<SectionCard flush>`.                                                           |
| Note         | `note.tsx`         | `<Note tone role>`. One line on a tinted band: `info` with no icon, `warning` with its triangle. `role` is `note` (the default), `status` for news, `alert` for a failure.                                              |

`PageHeader` and `SettingsRow` are client components (the menu and the ⓘ);
pass them plain props and elements from a server page. `SectionCard`,
`TableCard` and `Note` render on the server.

## The look is theme tokens

The parts draw only from theme tokens, so `app/brand-theme.css` restyles every
page that uses them (see [surface-theming.md](./surface-theming.md)). Four
tokens were added for them in `app/globals.css`, light and dark:

| Token                                                     | What it colours                                                                         |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `--color-canvas`                                          | The admin main area (`bg-canvas` in `app/admin/layout.tsx`), so cards stand out from it |
| `--color-note-info`, `--color-note-info-foreground`       | An information note                                                                     |
| `--color-note-warning`, `--color-note-warning-foreground` | A warning note                                                                          |

Cards use `--color-card` and `--color-border`, as every shadcn card does. For
example, a fork that wants a grey admin with white cards:

```css
[data-surface='admin'] {
  --color-canvas: #f1f3f5;
  --color-card: #ffffff;
}
```

## Where they are used

Overview, Users, a user, Logs, Feature flags, Organisations, an organisation,
Subdomains, Members, Options, AI keys, Support access, Domains, Billing,
Waitlist and Roles and access. The AI orchestration pages are not on the parts
yet; they sit on the canvas as they are.

## Not here

- **Status pills, tabs in the URL, figures, side sheets, a page-wide save
  bar.** ConQuest's kit has them (`components/app/admin/kit/` in that fork);
  Sunrise adds one when a page of its own needs it.
- **A lint rule.** Nothing stops a page drawing its own card. This guide and
  code review do.
