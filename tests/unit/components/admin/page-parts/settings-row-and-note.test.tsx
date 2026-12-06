// @vitest-environment happy-dom

/**
 * Tests: SettingsRow and Note (#1444)
 *
 * A settings row's label names its control and its ⓘ opens help. A note is
 * one line on a tinted band: information draws no icon, so an ⓘ on an admin
 * page always means help that opens; a warning keeps its triangle.
 *
 * @see components/admin/page-parts/settings-row.tsx
 * @see components/admin/page-parts/note.tsx
 */
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { SettingsRow } from '@/components/admin/page-parts/settings-row';
import { Note } from '@/components/admin/page-parts/note';

describe('SettingsRow', () => {
  it('names its control by its label, with a hint', () => {
    render(
      <SettingsRow label="Language" htmlFor="language" hint="What the org sees by default.">
        <input id="language" />
      </SettingsRow>
    );

    expect(screen.getByRole('textbox', { name: 'Language' })).toBeInTheDocument();
    expect(screen.getByText('What the org sees by default.')).toBeInTheDocument();
  });

  it('opens its help from the ⓘ beside the label', async () => {
    const user = userEvent.setup();
    render(
      <SettingsRow label="Language" htmlFor="language" help="Members can choose their own.">
        <input id="language" />
      </SettingsRow>
    );

    await user.click(screen.getByRole('button', { name: 'About Language' }));

    expect(await screen.findByText('Members can choose their own.')).toBeInTheDocument();
  });

  it('draws no ⓘ when there is no help', () => {
    render(
      <SettingsRow label="Language" htmlFor="language">
        <input id="language" />
      </SettingsRow>
    );

    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Language' })).toBeInTheDocument();
  });
});

describe('Note', () => {
  it('draws information with no icon, as a note, from the info tokens', () => {
    render(<Note>Roles here follow the platform role.</Note>);

    const note = screen.getByRole('note');
    expect(note).toHaveTextContent('Roles here follow the platform role.');
    expect(note.querySelector('svg')).toBeNull();
    expect(note).toHaveClass('bg-note-info', 'text-note-info-foreground');
  });

  it('draws a warning with its triangle, from the warning tokens', () => {
    render(<Note tone="warning">Could not load.</Note>);

    const note = screen.getByRole('note');
    expect(note.querySelector('svg')).not.toBeNull();
    expect(note).toHaveClass('bg-note-warning', 'text-note-warning-foreground');
  });

  it('takes the role it is given, so a failure is announced', () => {
    render(
      <Note tone="warning" role="alert">
        The members could not be loaded.
      </Note>
    );

    expect(screen.getByRole('alert')).toHaveTextContent('The members could not be loaded.');
  });
});
