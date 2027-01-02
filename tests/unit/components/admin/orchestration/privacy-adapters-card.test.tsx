// @vitest-environment happy-dom

/**
 * PrivacyAdaptersCard (§128 t-1248) — the read-only list of every privacy
 * adapter on the orchestration settings page, over
 * `GET /api/v1/admin/orchestration/privacy/adapters`.
 *
 * Each state the agreed design names: app adapters added, Sunrise only, a
 * replaced core detector, a failed app init; plus health text never rendered
 * as markup, and one request per load.
 *
 * @see components/admin/orchestration/privacy-adapters-card.tsx
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import {
  PrivacyAdaptersCard,
  type PrivacyAdapterRowView,
  type PrivacyAdaptersView,
} from '@/components/admin/orchestration/privacy-adapters-card';
import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';

vi.mock('@/lib/api/client', () => ({
  apiClient: { get: vi.fn() },
  APIClientError: class APIClientError extends Error {},
}));

function core(id: string, kind: 'detector' | 'classifier' = 'detector'): PrivacyAdapterRowView {
  return {
    id,
    kind,
    source: 'sunrise',
    egress: 'in_process',
    jurisdiction: null,
    required: kind === 'detector' ? true : null,
    timeoutMs: 1000,
    replaces: null,
    mediaTypes: null,
    health: { status: 'no_check' },
    approvals: null,
  };
}

const CORE_ONLY: PrivacyAdaptersView = {
  tenancy: 'multi',
  appInitFailure: null,
  coreFailure: null,
  adapters: [
    core('core.rules'),
    core('core.known-values'),
    core('core.lists'),
    core('core.sensitivity-phrases', 'classifier'),
  ],
  replaced: [],
  checkedAt: '2026-12-15T12:00:00.000Z',
};

const WITH_APP: PrivacyAdaptersView = {
  ...CORE_ONLY,
  adapters: [
    core('core.rules'),
    core('core.known-values'),
    {
      ...core('acme.names'),
      source: 'app',
      replaces: 'core.lists',
    },
    {
      ...core('acme.presidio'),
      source: 'app',
      egress: 'self_hosted',
      timeoutMs: 400,
      health: { status: 'responding' },
    },
    {
      ...core('acme.comprehend'),
      source: 'app',
      egress: 'external',
      jurisdiction: 'US',
      required: false,
      timeoutMs: 1000,
      health: { status: 'not_responding', reason: 'timeout', detail: null },
      approvals: { approved: 3, of: 12 },
    },
    core('core.sensitivity-phrases', 'classifier'),
  ],
  replaced: [{ id: 'core.lists', kind: 'detector', replacedBy: 'acme.names' }],
};

function answer(view: PrivacyAdaptersView) {
  vi.mocked(apiClient.get).mockResolvedValue(view);
}

/** The table row whose first cell reads `id`. */
async function rowFor(id: string): Promise<HTMLElement> {
  const cell = await screen.findByText(id, { selector: 'td:first-child > code' });
  const tr = cell.closest('tr');
  if (!tr) throw new Error(`no row for ${id}`);
  return tr;
}

describe('PrivacyAdaptersCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('makes one request when it loads, and one more per press of Check again', async () => {
    answer(CORE_ONLY);
    const user = userEvent.setup();
    render(<PrivacyAdaptersCard />);
    await rowFor('core.rules');
    expect(apiClient.get).toHaveBeenCalledTimes(1);
    expect(apiClient.get).toHaveBeenCalledWith(API.ADMIN.ORCHESTRATION.PRIVACY_ADAPTERS);

    await user.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(apiClient.get).toHaveBeenCalledTimes(2));
    await screen.findByRole('button', { name: 'Check again' });
    expect(apiClient.get).toHaveBeenCalledTimes(2);
  });

  it("with Sunrise only: core's rows, and the sentence that the app added none", async () => {
    answer(CORE_ONLY);
    render(<PrivacyAdaptersCard />);
    const rules = await rowFor('core.rules');
    expect(within(rules).getByText('Sunrise')).toBeInTheDocument();
    expect(within(rules).getByText('Stays in this app')).toBeInTheDocument();
    expect(within(rules).getByText('Required')).toBeInTheDocument();
    expect(within(rules).getByText('No check')).toBeInTheDocument();
    const classifier = await rowFor('core.sensitivity-phrases');
    expect(within(classifier).getByText('As the confidential policy says')).toBeInTheDocument();
    expect(
      screen.getByText(
        'This app has added no adapters of its own. Nothing leaves the app to be checked.'
      )
    ).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(
      screen.getByText(/Adapters are added in the app's code, not on this page/)
    ).toBeInTheDocument();
  });

  it("with the app's adapters: where each sends text, its country, its timeout, health and approvals", async () => {
    answer(WITH_APP);
    render(<PrivacyAdaptersCard />);

    const presidio = await rowFor('acme.presidio');
    expect(within(presidio).getByText('This app')).toBeInTheDocument();
    expect(within(presidio).getByText('A service you run')).toBeInTheDocument();
    expect(within(presidio).getByText('Required · 400 ms')).toBeInTheDocument();
    expect(within(presidio).getByText(/Responding/)).toBeInTheDocument();

    const comprehend = await rowFor('acme.comprehend');
    expect(within(comprehend).getByText('Another company')).toBeInTheDocument();
    expect(within(comprehend).getByText('US')).toBeInTheDocument();
    expect(within(comprehend).getByText('Optional · 1 s')).toBeInTheDocument();
    expect(within(comprehend).getByText('Approved for 3 of 12 organisations')).toBeInTheDocument();
    expect(within(comprehend).getByText(/Not responding/)).toBeInTheDocument();
    expect(within(comprehend).getByText('Did not answer in time')).toBeInTheDocument();

    // Core's timeout is not shown: only an app adapter's.
    expect(within(await rowFor('core.rules')).getByText('Required')).toBeInTheDocument();
    expect(
      screen.queryByText('This app has added no adapters of its own.', { exact: false })
    ).not.toBeInTheDocument();
  });

  it('with a replaced core detector: an amber status naming both, and the replaced row as not running', async () => {
    answer(WITH_APP);
    render(<PrivacyAdaptersCard />);
    const notice = await screen.findByRole('status');
    expect(notice).toHaveTextContent("One of Sunrise's own adapters has been replaced.");
    expect(notice).toHaveTextContent('core.lists no longer runs; acme.names runs in its place.');

    const replaced = await rowFor('core.lists');
    expect(within(replaced).getByText('Not running')).toBeInTheDocument();
    expect(within(replaced).getByText(/Replaced by/)).toHaveTextContent('Replaced by acme.names');
    // Just above the adapter that runs in its place.
    expect(replaced.nextElementSibling).toBe(await rowFor('acme.names'));
  });

  it("with a failed app init: says so with the stage's remedy, in place of the table", async () => {
    answer({
      ...CORE_ONLY,
      appInitFailure: {
        message: "the app's initAppPrivacyAdapters() threw: missing PRESIDIO_URL",
        remedy: 'Fix the app’s privacy adapters (lib/app/privacy-adapters.ts) and restart.',
      },
    });
    render(<PrivacyAdaptersCard />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      "The app's privacy adapters failed to set up, so every LLM call is refused until this is fixed."
    );
    expect(alert).toHaveTextContent('missing PRESIDIO_URL');
    expect(alert).toHaveTextContent('lib/app/privacy-adapters.ts');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('with a core install failure: says so in place of the table', async () => {
    answer({
      ...CORE_ONLY,
      coreFailure: { message: 'a core privacy adapter failed to install: x', remedy: 'Restart.' },
    });
    render(<PrivacyAdaptersCard />);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "One of Sunrise's own privacy adapters failed to install"
    );
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('with a core install failure and a failed app init at once: shows both, so neither hides the other', async () => {
    answer({
      ...CORE_ONLY,
      coreFailure: { message: 'a core privacy adapter failed to install: x', remedy: 'Restart.' },
      appInitFailure: { message: 'the app threw: missing PRESIDIO_URL', remedy: 'Fix the app.' },
    });
    render(<PrivacyAdaptersCard />);
    const alerts = await screen.findAllByRole('alert');
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toHaveTextContent("One of Sunrise's own privacy adapters failed to install");
    expect(alerts[1]).toHaveTextContent('missing PRESIDIO_URL');
    expect(alerts[1]).toHaveTextContent('Fix the app.');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('shows a health detail with markup as text, never as markup', async () => {
    const markup = '<img src=x onerror="alert(1)"><b>down</b>';
    answer({
      ...CORE_ONLY,
      adapters: [
        {
          ...core('acme.markup'),
          source: 'app',
          health: { status: 'not_responding', reason: 'reported', detail: markup },
        },
      ],
    });
    const { container } = render(<PrivacyAdaptersCard />);
    const row = await rowFor('acme.markup');
    expect(within(row).getByText(markup)).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
  });

  it('words a check that threw or answered unreadably, and shows no count line where there is none', async () => {
    answer({
      ...CORE_ONLY,
      adapters: [
        {
          ...core('acme.threw'),
          source: 'app',
          health: { status: 'not_responding', reason: 'threw', detail: null },
        },
        {
          ...core('acme.odd'),
          source: 'app',
          egress: 'external',
          health: { status: 'not_responding', reason: 'unreadable', detail: null },
        },
      ],
    });
    render(<PrivacyAdaptersCard />);
    expect(
      within(await rowFor('acme.threw')).getByText(
        'The check failed with an error; see the server log'
      )
    ).toBeInTheDocument();
    const odd = await rowFor('acme.odd');
    expect(
      within(odd).getByText('The check gave an answer that could not be read')
    ).toBeInTheDocument();
    expect(within(odd).queryByText(/Approved for/)).not.toBeInTheDocument();
  });

  it('drops the earlier table when a re-check fails, so no stale health is shown', async () => {
    answer({
      ...CORE_ONLY,
      adapters: [{ ...core('acme.ok'), source: 'app', health: { status: 'responding' } }],
    });
    const user = userEvent.setup();
    render(<PrivacyAdaptersCard />);
    await rowFor('acme.ok');

    vi.mocked(apiClient.get).mockRejectedValueOnce(new Error('rate limited'));
    await user.click(screen.getByRole('button', { name: 'Check again' }));

    expect(await screen.findByText(/could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByText(/Responding/)).not.toBeInTheDocument();
  });

  it('says a failed load, and Check again loads it', async () => {
    vi.mocked(apiClient.get).mockRejectedValueOnce(new Error('rate limited'));
    const user = userEvent.setup();
    render(<PrivacyAdaptersCard />);
    expect(
      await screen.findByText(
        'The privacy adapters could not be loaded. Press Check again to try again.'
      )
    ).toBeInTheDocument();

    answer(CORE_ONLY);
    await user.click(screen.getByRole('button', { name: 'Check again' }));
    await rowFor('core.rules');
    expect(screen.queryByText(/could not be loaded/)).not.toBeInTheDocument();
  });
});
