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
  raw id. A test (`tests/unit/components/admin/admin-header.test.tsx`) walks
  `app/admin` and fails on a Sunrise segment the strip cannot name.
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

## Every colour is a theme variable

The parts, and the admin pages built from them, draw every colour from a theme
variable, so `app/brand-theme.css` restyles them all and a fork edits no
Sunrise file (see [surface-theming.md](./surface-theming.md)). No colour is
written into a class: never `bg-red-50`, `text-amber-600` or a hex value. A
test (`tests/unit/components/admin/page-parts/colour-tokens.test.ts`) fails on
one in a part, or anywhere in the orchestration and price list pages.

Added for the admin in `app/globals.css`, light and dark:

| Variable                                                  | What it colours                                                                         |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `--color-canvas`                                          | The admin main area (`bg-canvas` in `app/admin/layout.tsx`), so cards stand out from it |
| `--color-tone-info`, `--color-tone-info-foreground`       | An information note; the info log level                                                 |
| `--color-tone-success`, `--color-tone-success-foreground` | A success message, a verified badge, a live dot, a healthy bar                          |
| `--color-tone-warning`, `--color-tone-warning-foreground` | A warning note; an expiring invitation, a pending badge, a high reading                 |
| `--color-tone-danger`, `--color-tone-danger-foreground`   | An error band or message; a danger reading                                              |
| `--color-category-1` to `--color-category-9`              | Things told apart by colour, not judged by it: step types, chart series, clusters       |

A tone's plain variable is the band; its `-foreground` is the text or icon on
the band or on a card, and the solid colour of a dot or bar
(`bg-tone-success-foreground`). A border on a band is the foreground at low
opacity (`border-tone-danger-foreground/20`).

The rest come from the shared shadcn variables:

| What                                       | Variable                                                 |
| ------------------------------------------ | -------------------------------------------------------- |
| A card and its edge                        | `--color-card`, `--color-border`                         |
| A tab track; the chosen tab                | `--color-muted`; `--color-background`                    |
| The sidebar's current page; a row on hover | `--color-primary`; `--color-accent`                      |
| A tag (`Badge`)                            | `--color-secondary`, `--color-primary`, `--color-border` |
| A delete button                            | `--color-destructive`, `--color-destructive-foreground`  |

A category colour is one colour, drawn solid (`bg-category-1`), as text
(`text-category-1`) or as a band (`bg-category-1/15`). Their order is their
default hue (blue, purple, teal, rose, orange, indigo, amber, emerald, yellow);
a fork reorders or recolours them.

A canvas chart (ECharts) cannot read a CSS variable: it is handed colours as
strings. It reads them with `useThemeColours({ key: '--color-…' })`
(`lib/hooks/use-theme-colours.ts`), which reads the current values from
`<html>` and reads them again when the theme or surface changes. An SVG chart
or a class takes `var(--color-…)` directly and needs no hook.

To change one only on the admin, set it under `[data-surface='admin']`, so the
consumer pages keep theirs.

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
Waitlist and Roles and access; every AI orchestration page (t-1260); and the
price list, a draft and a published version, whose status badges and Save and
Publish buttons sit in the page header.

A list page's table is a `TableCard` with its search and filters as the
toolbar and its paging as the footer. A form's fields sit in a `SectionCard`
under its sticky save bar, and each tab's body in a `SectionCard as="div"`.
The workflow builder fills the page, so it is one card of its own; the
evaluation runner's two panels are a card each.

## Not here

- **Status pills, tabs in the URL, figures, side sheets, a page-wide save
  bar.** ConQuest's kit has them (`components/app/admin/kit/` in that fork);
  Sunrise adds one when a page of its own needs it.
- **A lint rule.** Nothing stops a page drawing its own card. This guide and
  code review do.
