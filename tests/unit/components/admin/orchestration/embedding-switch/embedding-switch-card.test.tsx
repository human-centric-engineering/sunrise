// @vitest-environment happy-dom

/**
 * The "Embedding model" card (§132 t-1254), in the four states the agreed
 * design's boards draw: choosing, re-embedding, ready with some not finished,
 * and after. Each renders from a `GET .../embeddings/switch` answer in the
 * designed shape, and is found by the words a person reads.
 *
 * The cut-over endpoint is t-1253's and does not exist on this branch: its
 * answers here are mocked to the contract in the design.
 *
 * @see components/admin/orchestration/embedding-switch/embedding-switch-card.tsx
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { EmbeddingSwitchCard } from '@/components/admin/orchestration/embedding-switch/embedding-switch-card';
import { SharedSettingsAccessProvider } from '@/components/admin/shared-settings-access';
import { API } from '@/lib/api/endpoints';
import type {
  EmbeddingSwitchEstimate,
  EmbeddingSwitchRun,
  EmbeddingSwitchRunOrg,
  EmbeddingSwitchView,
} from '@/lib/orchestration/knowledge/embedding-switch/types';

// The real APIClientError, so the card reads `status`, `code` and `message` as in the app.
vi.mock('@/lib/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/client')>()),
  apiClient: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

import { apiClient, APIClientError } from '@/lib/api/client';

const get = vi.mocked(apiClient.get);
const post = vi.mocked(apiClient.post);
const patch = vi.mocked(apiClient.patch);

// ─── Fixtures, in the shapes t-1252's endpoints answer ────────────────────────

const OPTIONS = [
  { id: 'pm-small', providerSlug: 'openai', modelId: 'text-embedding-3-small' },
  { id: 'pm-nomic', providerSlug: 'ollama', modelId: 'nomic-embed-text' },
];

function org(over: Partial<EmbeddingSwitchRunOrg> & { name: string }): EmbeddingSwitchRunOrg {
  return {
    orgId: `org_${over.name}`,
    documentsDone: 0,
    documentsTotal: 1,
    state: 'embedding',
    costUsd: 0,
    failed: [],
    ...over,
  };
}

function run(over: Partial<EmbeddingSwitchRun> = {}): EmbeddingSwitchRun {
  return {
    id: 'sw_1',
    state: 'embedding',
    fromModelId: 'text-embedding-3-small',
    toModelId: 'nomic-embed-text',
    startedAt: '2026-12-15T14:02:00.000Z',
    startedBy: { id: 'usr_1', name: 'Simon Holmes' },
    chunksDone: 2984,
    chunksTotal: 4812,
    costUsd: 0.23,
    failedDocuments: 2,
    orgs: [
      org({
        name: 'Acme Ltd',
        documentsDone: 41,
        documentsTotal: 41,
        state: 'ready',
        costUsd: 0.09,
      }),
      org({ name: 'Globex', documentsDone: 18, documentsTotal: 57, costUsd: 0.06 }),
      org({
        name: 'Initech',
        documentsDone: 7,
        documentsTotal: 9,
        costUsd: 0.02,
        failed: [
          {
            documentId: 'doc_1',
            name: 'handbook-2024.pdf',
            reason: 'The model refused the text (too long for one chunk)',
          },
          {
            documentId: 'doc_2',
            name: 'pricing.docx',
            reason: 'The provider did not answer, 5 tries',
          },
        ],
      }),
      ...Array.from({ length: 9 }, (_, i) => org({ name: `Waiting ${i}`, documentsTotal: 3 })),
    ],
    switchedAt: null,
    providerUnreachableSince: null,
    ...over,
  };
}

function view(over: Partial<EmbeddingSwitchView> = {}): EmbeddingSwitchView {
  return {
    current: { modelId: 'text-embedding-3-small', provider: 'openai', dimensions: 1536 },
    run: null,
    candidates: [
      {
        modelId: 'text-embedding-3-small',
        provider: 'openai',
        dimensions: 1536,
        selectable: false,
        whyNot: 'This is the model in use.',
      },
      {
        modelId: 'nomic-embed-text',
        provider: 'ollama',
        dimensions: 768,
        selectable: true,
        whyNot: null,
      },
      {
        modelId: 'text-embedding-3-large',
        provider: 'openai',
        dimensions: 3072,
        selectable: false,
        whyNot: 'No search index serves width 3072.',
      },
    ],
    ...over,
  };
}

const ESTIMATE: EmbeddingSwitchEstimate = {
  chunks: 4812,
  orgs: 12,
  estimatedCostUsd: 0.38,
  local: false,
};

/** A ready run: Initech's two failed documents are the only ones unfinished. */
function readyRun(over: Partial<EmbeddingSwitchRun> = {}): EmbeddingSwitchRun {
  const base = run({ state: 'ready', chunksDone: 4810 });
  return {
    ...base,
    orgs: base.orgs.map((o) => ({
      ...o,
      state: 'ready',
      documentsDone: o.failed.length > 0 ? o.documentsDone : o.documentsTotal,
    })),
    ...over,
  };
}

function finishedRun(state: EmbeddingSwitchRun['state'] = 'ready'): EmbeddingSwitchRun {
  return {
    ...readyRun(),
    state,
    failedDocuments: 0,
    orgs: readyRun().orgs.map((o) => ({ ...o, failed: [], documentsDone: o.documentsTotal })),
  };
}

function renderCard(options = OPTIONS) {
  return render(<EmbeddingSwitchCard options={options} />);
}

const picker = () => screen.getByRole('combobox', { name: /change to/i });
/** The value beside "In use". */
const inUse = () => screen.getByText('In use').nextElementSibling;

beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.useRealTimers();
});

// ─── Choosing ────────────────────────────────────────────────────────────────

describe('choosing', () => {
  it('shows the model in use, the picker, and the "Main" board\'s words once a model is picked', async () => {
    get.mockResolvedValue(view());
    post.mockResolvedValue(ESTIMATE);
    const user = userEvent.setup();
    renderCard();

    expect(await screen.findByText('Embedding model')).toBeInTheDocument();
    expect(screen.getByText('In use')).toBeInTheDocument();
    expect(screen.getByText('text-embedding-3-small · openai · 1536 wide')).toBeInTheDocument();

    await user.selectOptions(picker(), 'ollama::nomic-embed-text');

    expect(await screen.findByText('What switching will do')).toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(API.ADMIN.ORCHESTRATION.EMBEDDING_SWITCH_ESTIMATE, {
      body: { modelId: 'nomic-embed-text', provider: 'ollama' },
    });
    expect(screen.getByText('4,812 document chunks in 12 organisations')).toBeInTheDocument();
    expect(
      screen.getByText('about $0.38, paid by the install, not charged to any organisation')
    ).toBeInTheDocument();
    expect(screen.getByText('roughly doubles until the switch is finished')).toBeInTheDocument();
    expect(screen.getByText('keeps answering from the model in use')).toBeInTheDocument();
    expect(screen.getByText('re-embedded in the background after the switch')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Nothing is deleted until you switch, and you can cancel at any point before then.'
      )
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start re-embedding' })).toBeEnabled();
  });

  it('stops saying it is working out the estimate when the admin goes back to "Choose a model"', async () => {
    get.mockResolvedValue(view());
    let answer: (value: EmbeddingSwitchEstimate) => void = () => {};
    post.mockReturnValue(
      new Promise<EmbeddingSwitchEstimate>((resolve) => {
        answer = resolve;
      })
    );
    const user = userEvent.setup();
    renderCard();
    await user.selectOptions(await screen.findByRole('combobox'), 'ollama::nomic-embed-text');
    expect(screen.getByText('Working out what switching will do…')).toBeInTheDocument();

    await user.selectOptions(picker(), '');
    expect(screen.queryByText('Working out what switching will do…')).not.toBeInTheDocument();
    await act(async () => answer(ESTIMATE));
    expect(screen.queryByText('What switching will do')).not.toBeInTheDocument();
  });

  it('says what to do when there is no embedding model to choose', async () => {
    get.mockResolvedValue(view({ candidates: [] }));
    renderCard();
    expect(await screen.findByText(/^No embedding models to choose from\./)).toBeInTheDocument();
  });

  it('shows a model that cannot be chosen as disabled, with why', async () => {
    get.mockResolvedValue(view());
    renderCard();
    await screen.findByText('Embedding model');

    const large = screen.getByRole('option', { name: /text-embedding-3-large/ });
    expect(large).toBeDisabled();
    expect(large).toHaveTextContent('No search index serves width 3072.');
    expect(screen.getByRole('option', { name: /nomic-embed-text/ })).toBeEnabled();
  });

  it('shows a cost with no list price as not known, never as free or $0', async () => {
    get.mockResolvedValue(view());
    post.mockResolvedValue({ ...ESTIMATE, estimatedCostUsd: null });
    const user = userEvent.setup();
    renderCard();
    await user.selectOptions(await screen.findByRole('combobox'), 'ollama::nomic-embed-text');

    expect(
      await screen.findByText(/^not known, as this model has no list price/)
    ).toBeInTheDocument();
    expect(screen.queryByText(/\$0\.00/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^free/)).not.toBeInTheDocument();
  });

  it('shows a local model as free', async () => {
    get.mockResolvedValue(view());
    post.mockResolvedValue({ ...ESTIMATE, estimatedCostUsd: 0, local: true });
    const user = userEvent.setup();
    renderCard();
    await user.selectOptions(await screen.findByRole('combobox'), 'ollama::nomic-embed-text');

    expect(
      await screen.findByText("free: the model runs on this install's own machine")
    ).toBeInTheDocument();
  });

  it('starts re-embedding and shows the run the start answered', async () => {
    get.mockResolvedValue(view());
    post.mockResolvedValueOnce(ESTIMATE).mockResolvedValueOnce(run());
    const user = userEvent.setup();
    renderCard();
    await user.selectOptions(await screen.findByRole('combobox'), 'ollama::nomic-embed-text');
    await user.click(await screen.findByRole('button', { name: 'Start re-embedding' }));

    expect(post).toHaveBeenLastCalledWith(API.ADMIN.ORCHESTRATION.EMBEDDING_SWITCH, {
      body: { modelId: 'nomic-embed-text', provider: 'ollama' },
    });
    expect(await screen.findByText('Re-embedding, 62% done.')).toBeInTheDocument();
  });

  it('shows a failed start through SaveError, beside the button', async () => {
    get.mockResolvedValue(view());
    post
      .mockResolvedValueOnce(ESTIMATE)
      .mockRejectedValueOnce(
        new APIClientError('A switch is already running.', 'SWITCH_RUNNING', 409)
      );
    const user = userEvent.setup();
    renderCard();
    await user.selectOptions(await screen.findByRole('combobox'), 'ollama::nomic-embed-text');
    await user.click(await screen.findByRole('button', { name: 'Start re-embedding' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('A switch is already running.');
  });

  it('shows a refused estimate through SaveError and offers no start', async () => {
    get.mockResolvedValue(view());
    post.mockRejectedValueOnce(
      new APIClientError('No search index serves width 768.', 'EMBEDDING_WIDTH_NOT_INDEXED', 422)
    );
    const user = userEvent.setup();
    renderCard();
    await user.selectOptions(await screen.findByRole('combobox'), 'ollama::nomic-embed-text');

    expect(await screen.findByRole('alert')).toHaveTextContent('No search index serves width 768.');
    expect(screen.getByRole('button', { name: 'Start re-embedding' })).toBeDisabled();
  });
});

// ─── Choosing with nothing stored: the direct change a new install makes ─────

describe('choosing with nothing stored', () => {
  it('sets the model on the settings directly when there is no model in use', async () => {
    get
      .mockResolvedValueOnce(view({ current: null }))
      .mockResolvedValue(
        view({ current: { modelId: 'nomic-embed-text', provider: 'ollama', dimensions: 768 } })
      );
    post.mockResolvedValue({ ...ESTIMATE, chunks: 0, orgs: 0 });
    patch.mockResolvedValue({});
    const user = userEvent.setup();
    renderCard();
    expect(await screen.findByText('None chosen yet')).toBeInTheDocument();
    await user.selectOptions(picker(), 'ollama::nomic-embed-text');

    expect(await screen.findByText('Nothing to re-embed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start re-embedding' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Use this model' }));

    expect(patch).toHaveBeenCalledWith(API.ADMIN.ORCHESTRATION.SETTINGS, {
      body: { activeEmbeddingModelId: 'pm-nomic' },
    });
    // The model in use is read again after the change.
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    // And shown as the one in use.
    await waitFor(() => expect(screen.queryByText('None chosen yet')).not.toBeInTheDocument());
    expect(screen.getByText('In use').parentElement).toHaveTextContent('nomic-embed-text');
  });

  it('never offers a start with no model in use, even when the page lacks the row', async () => {
    get.mockResolvedValue(view({ current: null }));
    post.mockResolvedValue({ ...ESTIMATE, chunks: 0, orgs: 0 });
    const user = userEvent.setup();
    renderCard([]);
    await user.selectOptions(await screen.findByRole('combobox'), 'ollama::nomic-embed-text');
    await user.click(await screen.findByRole('button', { name: 'Use this model' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This model is not in the list of models the settings can set.'
    );
    expect(patch).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Start re-embedding' })).not.toBeInTheDocument();
  });

  it('keeps the card when the read after a direct change fails, and says so', async () => {
    get
      .mockResolvedValueOnce(view({ current: null }))
      .mockRejectedValue(new APIClientError('down', 'INTERNAL_ERROR', 500));
    post.mockResolvedValue({ ...ESTIMATE, chunks: 0, orgs: 0 });
    patch.mockResolvedValue({});
    const user = userEvent.setup();
    renderCard();
    await user.selectOptions(await screen.findByRole('combobox'), 'ollama::nomic-embed-text');
    await user.click(await screen.findByRole('button', { name: 'Use this model' }));

    expect(
      await screen.findByText(/^The change went through, but the card could not be refreshed\./)
    ).toBeInTheDocument();
    expect(screen.queryByText('The embedding model could not be loaded.')).not.toBeInTheDocument();
    expect(picker()).toBeInTheDocument();
  });

  it('offers no start with no model in use, even when the settings refuse the direct change', async () => {
    get.mockResolvedValue(view({ current: null }));
    post.mockResolvedValue({ ...ESTIMATE, chunks: 0, orgs: 0 });
    patch.mockRejectedValue(
      new APIClientError('Vectors are stored.', 'EMBEDDING_SWITCH_REQUIRED', 409)
    );
    const user = userEvent.setup();
    renderCard();
    await user.selectOptions(await screen.findByRole('combobox'), 'ollama::nomic-embed-text');
    await user.click(await screen.findByRole('button', { name: 'Use this model' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Vectors are stored.');
    expect(screen.queryByRole('button', { name: 'Start re-embedding' })).not.toBeInTheDocument();
  });

  it('sets it directly when a model is in use but no chunk is stored', async () => {
    get.mockResolvedValue(view());
    post.mockResolvedValue({ ...ESTIMATE, chunks: 0, orgs: 0 });
    patch.mockResolvedValue({});
    const user = userEvent.setup();
    renderCard();
    await user.selectOptions(await screen.findByRole('combobox'), 'ollama::nomic-embed-text');
    await user.click(await screen.findByRole('button', { name: 'Use this model' }));
    expect(patch).toHaveBeenCalledTimes(1);
  });

  it('offers the switch when the settings refuse the direct change', async () => {
    get.mockResolvedValue(view());
    post.mockResolvedValue({ ...ESTIMATE, chunks: 0, orgs: 0 });
    patch.mockRejectedValue(
      new APIClientError(
        'Vectors are stored: change the model through the switch.',
        'EMBEDDING_SWITCH_REQUIRED',
        409
      )
    );
    const user = userEvent.setup();
    renderCard();
    await user.selectOptions(await screen.findByRole('combobox'), 'ollama::nomic-embed-text');
    await user.click(await screen.findByRole('button', { name: 'Use this model' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Vectors are stored: change the model through the switch.'
    );
    expect(screen.getByRole('button', { name: 'Start re-embedding' })).toBeEnabled();
    expect(screen.getByText('What switching will do')).toBeInTheDocument();
  });

  it('starts a switch, not a direct change, when chunks are stored', async () => {
    get.mockResolvedValue(view());
    post.mockResolvedValue(ESTIMATE);
    const user = userEvent.setup();
    renderCard();
    await user.selectOptions(await screen.findByRole('combobox'), 'ollama::nomic-embed-text');
    await screen.findByText('What switching will do');
    expect(screen.queryByRole('button', { name: 'Use this model' })).not.toBeInTheDocument();
  });
});

// ─── Re-embedding ────────────────────────────────────────────────────────────

describe('re-embedding', () => {
  it('shows the "Running" board: notice, progress, totals, the org table and its buttons', async () => {
    // Started today: the notice gives the time alone, as the board does.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-15T16:00:00.000Z'));
    get.mockResolvedValue(view({ run: run() }));
    renderCard();

    expect(await screen.findByText('Re-embedding, 62% done.')).toBeInTheDocument();
    const notice = screen.getByText('Re-embedding, 62% done.').closest('[role="status"]');
    expect(notice).toHaveTextContent(
      /Search is still answering from text-embedding-3-small\. Started 2:02\sPM by Simon Holmes\./
    );
    expect(screen.getByRole('img', { name: '62% done' })).toBeInTheDocument();
    expect(screen.getByText('Changing to')).toBeInTheDocument();
    expect(screen.getByText('2,984 of 4,812')).toBeInTheDocument();
    expect(screen.getByText('$0.23')).toBeInTheDocument();

    const table = screen.getAllByRole('table')[0];
    const rows = within(table).getAllByRole('row');
    expect(rows[0]).toHaveTextContent('OrganisationDocumentsStateCost');
    // Problems first, then under way, then done; the nine not started fold into one row.
    expect(rows[1]).toHaveTextContent(
      'Initech7 of 92 documents failedWill be tried again. See which$0.02'
    );
    expect(rows[2]).toHaveTextContent('Globex18 of 57Re-embedding$0.06');
    expect(rows[3]).toHaveTextContent('Acme Ltd41 of 41Done$0.09');
    expect(rows[4]).toHaveTextContent('9 more organisations–Waiting–');
    expect(within(rows[1]).getByRole('link', { name: 'See which' })).toHaveAttribute(
      'href',
      '#embedding-switch-unfinished'
    );

    expect(screen.getByRole('button', { name: 'Switch now' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel the change' })).toBeEnabled();
    expect(
      screen.getByText('Cancelling removes the new vectors and leaves search exactly as it is.')
    ).toBeInTheDocument();
  });

  describe('while the provider cannot be reached (t-1285)', () => {
    const SINCE = '2026-12-15T15:30:00.000Z';
    const notice = async () =>
      (await screen.findByText('The provider of nomic-embed-text cannot be reached.')).closest(
        '[role="status"]'
      );

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-15T16:00:00.000Z'));
    });

    it.each([
      ['from the start', 0, 'Re-embedding, 0% done.'],
      ['part way', 2984, 'Re-embedding, 62% done.'],
    ])('says so for one down %s, beside the progress', async (_when, chunksDone, progress) => {
      get.mockResolvedValue(view({ run: run({ chunksDone, providerUnreachableSince: SINCE }) }));
      renderCard();

      expect(await notice()).toHaveTextContent(
        /It has not answered since 3:30\sPM\. Re-embedding keeps trying, about once a minute, and carries on when it answers\. Search still answers from text-embedding-3-small, and nothing is lost\./
      );
      expect(screen.getByText(progress)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Cancel the change' })).toBeEnabled();
    });

    it('gives the date too for an outage from another day', async () => {
      get.mockResolvedValue(
        view({ run: run({ providerUnreachableSince: '2026-12-13T15:30:00.000Z' }) })
      );
      renderCard();
      expect(await notice()).toHaveTextContent(/since Dec 13, 2026, 3:30\sPM/);
    });

    it('says nothing of it while the provider answers', async () => {
      get.mockResolvedValue(view({ run: run() }));
      renderCard();
      await screen.findByText('Re-embedding, 62% done.');
      expect(screen.queryByText(/cannot be reached/)).not.toBeInTheDocument();
    });
  });

  it('gives the date too when the run started on another day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-17T09:00:00.000Z'));
    get.mockResolvedValue(view({ run: run() }));
    renderCard();
    const notice = (await screen.findByText('Re-embedding, 62% done.')).closest('[role="status"]');
    expect(notice).toHaveTextContent(/Started Dec 15, 2026, 2:02\sPM by Simon Holmes\./);
  });

  it('leaves out who started it when the account is gone', async () => {
    get.mockResolvedValue(view({ run: run({ startedBy: null }) }));
    renderCard();
    const notice = (await screen.findByText('Re-embedding, 62% done.')).closest('[role="status"]');
    expect(notice).toHaveTextContent(/Started [^.]*\.$/);
    expect(notice).not.toHaveTextContent(' by ');
  });

  it('draws every row from the one GET: no other request is made per row', async () => {
    get.mockResolvedValue(view({ run: run() }));
    renderCard();
    await screen.findByText('Globex');

    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(API.ADMIN.ORCHESTRATION.EMBEDDING_SWITCH);
    expect(post).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });

  it('names the documents of no org in words', async () => {
    const base = run();
    get.mockResolvedValue(
      view({
        run: {
          ...base,
          orgs: [
            ...base.orgs,
            { ...org({ name: 'x', documentsDone: 1 }), orgId: null, name: null },
          ],
        },
      })
    );
    renderCard();
    expect(await screen.findByText('Documents in no organisation')).toBeInTheDocument();
  });

  it('draws no org table with one group, as at single-org mode', async () => {
    get.mockResolvedValue(
      view({
        run: run({
          failedDocuments: 0,
          orgs: [org({ name: 'Install', documentsDone: 18, documentsTotal: 57 })],
        }),
      })
    );
    renderCard();
    await screen.findByText('Re-embedding, 62% done.');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByText('2,984 of 4,812')).toBeInTheDocument();
  });

  it('lists 50 orgs past 50 and shows the rest on "Show all"', async () => {
    const orgs = Array.from({ length: 60 }, (_, i) =>
      org({ name: `Org ${String(i).padStart(2, '0')}`, documentsDone: 1, documentsTotal: 2 })
    );
    get.mockResolvedValue(view({ run: run({ failedDocuments: 0, orgs }) }));
    const user = userEvent.setup();
    renderCard();
    await screen.findByText('Org 00');

    expect(screen.getByText('Org 49')).toBeInTheDocument();
    expect(screen.queryByText('Org 50')).not.toBeInTheDocument();
    expect(screen.getByText('10 more rows')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show all 60' }));
    expect(screen.getByText('Org 59')).toBeInTheDocument();
  });
});

// ─── Ready ───────────────────────────────────────────────────────────────────

describe('ready, some not finished', () => {
  it('shows the amber notice and the unfinished documents with their reasons', async () => {
    get.mockResolvedValue(view({ run: readyRun() }));
    renderCard();

    const notice = (
      await screen.findByText('Ready to switch, with 2 documents not finished.')
    ).closest('[role="status"]');
    expect(notice).toHaveTextContent(
      'If you switch now, these 2 documents drop out of search for Initech until they are re-embedded.'
    );
    expect(notice).toHaveTextContent('Nothing is deleted.');
    expect(screen.getByText('handbook-2024.pdf')).toBeInTheDocument();
    expect(
      screen.getByText('The model refused the text (too long for one chunk)')
    ).toBeInTheDocument();
    expect(screen.getByText('pricing.docx')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel the change' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Switch now' })).toBeEnabled();
  });

  it('sends nothing until the admin confirms, then sends acceptUnfinished: true', async () => {
    get.mockResolvedValue(view({ run: readyRun() }));
    post.mockResolvedValue(readyRun({ state: 'switching' }));
    const user = userEvent.setup();
    renderCard();
    await user.click(await screen.findByRole('button', { name: 'Switch now' }));

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(
      '2 documents are not finished and will drop out of search for Initech until re-embedded.'
    );
    expect(post).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: 'Switch now' }));

    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(API.ADMIN.ORCHESTRATION.EMBEDDING_SWITCH_CUTOVER, {
      body: { acceptUnfinished: true },
    });
    expect(await screen.findByText(/^Switching to nomic-embed-text\./)).toBeInTheDocument();
  });

  it('sends nothing when the admin says "Not yet"', async () => {
    get.mockResolvedValue(view({ run: readyRun() }));
    const user = userEvent.setup();
    renderCard();
    await user.click(await screen.findByRole('button', { name: 'Switch now' }));
    await user.click(await screen.findByRole('button', { name: 'Not yet' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(post).not.toHaveBeenCalled();
  });

  it('with nothing unfinished, sends acceptUnfinished: false after one confirmation', async () => {
    get.mockResolvedValue(view({ run: finishedRun() }));
    post.mockResolvedValue(finishedRun('switching'));
    const user = userEvent.setup();
    renderCard();

    expect(await screen.findByText('Ready to switch.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Switch now' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).not.toHaveTextContent(/not finished/);
    await user.click(within(dialog).getByRole('button', { name: 'Switch now' }));

    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(API.ADMIN.ORCHESTRATION.EMBEDDING_SWITCH_CUTOVER, {
      body: { acceptUnfinished: false },
    });
  });

  it.each([
    [409, 'SWITCH_NOT_READY', 'The switch is not ready.'],
    [422, 'DOCUMENTS_UNFINISHED', 'Documents are unfinished.'],
  ])(
    'shows a %s from the switch through SaveError with its message',
    async (status, code, message) => {
      get.mockResolvedValue(view({ run: readyRun() }));
      post.mockRejectedValue(new APIClientError(message, code, status));
      const user = userEvent.setup();
      renderCard();
      await user.click(await screen.findByRole('button', { name: 'Switch now' }));
      const dialog = await screen.findByRole('alertdialog');
      await user.click(within(dialog).getByRole('button', { name: 'Switch now' }));

      expect(await within(dialog).findByRole('alert')).toHaveTextContent(message);
    }
  );

  it('reads the run again when the switch is refused, so the card is not left stale', async () => {
    // The card thought nothing was unfinished; a document arrived meanwhile.
    get
      .mockResolvedValueOnce(view({ run: finishedRun() }))
      .mockResolvedValueOnce(view({ run: finishedRun() }))
      .mockResolvedValue(view({ run: readyRun() }));
    post.mockRejectedValue(
      new APIClientError('2 documents are unfinished.', 'DOCUMENTS_UNFINISHED', 422)
    );
    const user = userEvent.setup();
    renderCard();
    await user.click(await screen.findByRole('button', { name: 'Switch now' }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Switch now' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      '2 documents are unfinished.'
    );
    // Once on load, once before asking, once after the refusal.
    expect(get).toHaveBeenCalledTimes(3);
    expect(screen.getByText('Ready to switch, with 2 documents not finished.')).toBeInTheDocument();
  });

  it('reads the model in use again once the switch answers done', async () => {
    get
      .mockResolvedValueOnce(view({ run: finishedRun() }))
      .mockResolvedValueOnce(view({ run: finishedRun() }))
      .mockResolvedValue(
        view({
          current: { modelId: 'nomic-embed-text', provider: 'ollama', dimensions: 768 },
          run: { ...finishedRun('done'), switchedAt: '2026-12-15T15:40:00.000Z' },
        })
      );
    post.mockResolvedValue({ ...finishedRun('done'), switchedAt: '2026-12-15T15:40:00.000Z' });
    const user = userEvent.setup();
    renderCard();
    await user.click(await screen.findByRole('button', { name: 'Switch now' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Switch now' })
    );

    await waitFor(() => expect(inUse()).toHaveTextContent('nomic-embed-text · ollama · 768 wide'));
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('does not ask when the run read before asking is no longer ready', async () => {
    get.mockResolvedValueOnce(view({ run: finishedRun() })).mockResolvedValue(view({ run: run() }));
    const user = userEvent.setup();
    renderCard();
    await user.click(await screen.findByRole('button', { name: 'Switch now' }));

    expect(await screen.findByText('Re-embedding, 62% done.')).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it('does not ask when the read before asking fails', async () => {
    get
      .mockResolvedValueOnce(view({ run: finishedRun() }))
      .mockRejectedValue(new APIClientError('down', 'INTERNAL_ERROR', 500));
    const user = userEvent.setup();
    renderCard();
    await user.click(await screen.findByRole('button', { name: 'Switch now' }));

    expect(await screen.findByText(/could not be refreshed/)).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('reads the run before asking, so the question says what is true now', async () => {
    // Ready with nothing unfinished when last polled; a document has failed since.
    get
      .mockResolvedValueOnce(view({ run: finishedRun() }))
      .mockResolvedValue(view({ run: readyRun() }));
    post.mockResolvedValue(readyRun({ state: 'switching' }));
    const user = userEvent.setup();
    renderCard();
    expect(await screen.findByText('Ready to switch.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Switch now' }));

    const dialog = await screen.findByRole('alertdialog');
    expect(get).toHaveBeenCalledTimes(2);
    expect(dialog).toHaveTextContent('2 documents are not finished');
    await user.click(within(dialog).getByRole('button', { name: 'Switch now' }));
    expect(post).toHaveBeenCalledWith(API.ADMIN.ORCHESTRATION.EMBEDDING_SWITCH_CUTOVER, {
      body: { acceptUnfinished: true },
    });
  });
});

// ─── Cancel ──────────────────────────────────────────────────────────────────

describe('cancel', () => {
  it('asks once, then posts cancel, and the card returns to choosing', async () => {
    get.mockResolvedValue(view({ run: run() }));
    post.mockResolvedValue(run({ state: 'cancelled' }));
    const user = userEvent.setup();
    renderCard();
    await user.click(await screen.findByRole('button', { name: 'Cancel the change' }));

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Cancel the change?');
    expect(post).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: 'Cancel the change' }));

    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(API.ADMIN.ORCHESTRATION.EMBEDDING_SWITCH_CANCEL);
    expect(await screen.findByRole('combobox', { name: /change to/i })).toBeInTheDocument();
    expect(screen.queryByText('Re-embedding, 62% done.')).not.toBeInTheDocument();
  });

  it('keeps going when the admin says so', async () => {
    get.mockResolvedValue(view({ run: run() }));
    const user = userEvent.setup();
    renderCard();
    await user.click(await screen.findByRole('button', { name: 'Cancel the change' }));
    await user.click(await screen.findByRole('button', { name: 'Keep going' }));
    expect(post).not.toHaveBeenCalled();
    expect(screen.getByText('Re-embedding, 62% done.')).toBeInTheDocument();
  });

  it('shows a refused cancel through SaveError, in the dialog that asked', async () => {
    get.mockResolvedValue(view({ run: run() }));
    post.mockRejectedValue(
      new APIClientError('The switch can no longer be cancelled.', 'SWITCH_NOT_CANCELLABLE', 409)
    );
    const user = userEvent.setup();
    renderCard();
    await user.click(await screen.findByRole('button', { name: 'Cancel the change' }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel the change' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'The switch can no longer be cancelled.'
    );
  });
});

// ─── After ───────────────────────────────────────────────────────────────────

describe('after', () => {
  it('says when it switched and what is still catching up, with the picker below', async () => {
    const done = {
      ...readyRun(),
      state: 'done' as const,
      switchedAt: '2026-12-15T15:40:00.000Z',
    };
    get.mockResolvedValue(
      view({
        current: { modelId: 'nomic-embed-text', provider: 'ollama', dimensions: 768 },
        run: done,
      })
    );
    renderCard();

    const notice = (await screen.findByText(/^Switched on Dec 15, 2026 at 3:40\sPM\.$/)).closest(
      '[role="status"]'
    );
    expect(notice).toHaveTextContent(
      'Search answers from nomic-embed-text. The old vectors have been removed. 2 documents in Initech and older messages are still being re-embedded in the background.'
    );
    expect(inUse()).toHaveTextContent('nomic-embed-text · ollama · 768 wide');
    expect(picker()).toHaveDisplayValue('Choose a model');
  });

  it('with nothing left, says only that older messages are catching up', async () => {
    get.mockResolvedValue(
      view({ run: { ...finishedRun('done'), switchedAt: '2026-12-15T15:40:00.000Z' } })
    );
    renderCard();
    expect(
      await screen.findByText(/Older messages are re-embedded in the background after a switch\./)
    ).toBeInTheDocument();
  });

  it('gives no time when the switch time was not recorded', async () => {
    get.mockResolvedValue(view({ run: { ...finishedRun('done'), switchedAt: null } }));
    renderCard();
    const notice = (await screen.findByText('Switched.')).closest('[role="status"]');
    expect(notice).toHaveTextContent('Search answers from nomic-embed-text.');
    expect(notice).not.toHaveTextContent(/Switched on/);
  });

  it('shows the picker alone after a cancelled run', async () => {
    get.mockResolvedValue(view({ run: run({ state: 'cancelled' }) }));
    renderCard();
    expect(await screen.findByRole('combobox', { name: /change to/i })).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});

// ─── Polling ─────────────────────────────────────────────────────────────────

describe('polling', () => {
  async function flush(): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }
  async function tick(ms = 5_000): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  it.each(['embedding', 'switching'] as const)(
    're-reads the GET every 5 seconds while %s',
    async (state) => {
      vi.useFakeTimers();
      get.mockResolvedValue(view({ run: run({ state }) }));
      renderCard();
      await flush();
      expect(get).toHaveBeenCalledTimes(1);

      await tick(4_999);
      expect(get).toHaveBeenCalledTimes(1);
      await tick(1);
      expect(get).toHaveBeenCalledTimes(2);
      await tick();
      expect(get).toHaveBeenCalledTimes(3);
    }
  );

  it.each(['ready', 'done', 'cancelled'] as const)('does not poll while %s', async (state) => {
    vi.useFakeTimers();
    get.mockResolvedValue(view({ run: run({ state, switchedAt: '2026-12-15T15:40:00.000Z' }) }));
    renderCard();
    await flush();
    await tick(60_000);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('stops once a poll answers a state it does not poll in', async () => {
    vi.useFakeTimers();
    get.mockResolvedValueOnce(view({ run: run() })).mockResolvedValue(view({ run: readyRun() }));
    renderCard();
    await flush();
    await tick();
    expect(get).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Ready to switch, with 2 documents not finished.')).toBeInTheDocument();

    await tick(60_000);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('stops on unmount', async () => {
    vi.useFakeTimers();
    get.mockResolvedValue(view({ run: run() }));
    const { unmount } = renderCard();
    await flush();
    unmount();
    await tick(60_000);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('says so when a poll fails, and tries again', async () => {
    vi.useFakeTimers();
    get
      .mockResolvedValueOnce(view({ run: run() }))
      .mockRejectedValueOnce(new APIClientError('down', 'INTERNAL_ERROR', 500))
      .mockResolvedValue(view({ run: run({ chunksDone: 3000 }) }));
    renderCard();
    await flush();
    await tick();
    expect(
      screen.getByText('Progress could not be checked just now. Trying again.')
    ).toBeInTheDocument();
    await tick();
    expect(get).toHaveBeenCalledTimes(3);
    expect(screen.getByText('3,000 of 4,812')).toBeInTheDocument();
    expect(
      screen.queryByText('Progress could not be checked just now. Trying again.')
    ).not.toBeInTheDocument();
  });

  it('says how often progress moves', async () => {
    get.mockResolvedValue(view({ run: run() }));
    renderCard();
    expect(
      await screen.findByText(
        'Progress moves about once a minute, when the maintenance job runs. This card checks every 5 seconds.'
      )
    ).toBeInTheDocument();
  });
});

// ─── When the GET fails ──────────────────────────────────────────────────────

describe('when the GET fails', () => {
  it("shows the server's words for a 403 (an admin switched into a customer org)", async () => {
    get.mockRejectedValue(
      new APIClientError(
        'The embedding switch covers every organisation’s documents and can only be viewed from the install organisation.',
        'FORBIDDEN',
        403,
        { reason: 'SHARED_SETTINGS_INSTALL_ORG_ONLY' }
      )
    );
    renderCard();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'can only be viewed from the install organisation.'
    );
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('says it could not be loaded otherwise, and tries again on request', async () => {
    get.mockRejectedValueOnce(new APIClientError('Internal', 'INTERNAL_ERROR', 500));
    get.mockResolvedValueOnce(view());
    const user = userEvent.setup();
    renderCard();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The embedding model could not be loaded.'
    );
    expect(screen.getByRole('alert')).not.toHaveTextContent('Internal');

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('combobox', { name: /change to/i })).toBeInTheDocument();
  });
});

// ─── Read-only ───────────────────────────────────────────────────────────────

describe('read-only', () => {
  it('disables every action where shared settings cannot be changed', async () => {
    get.mockResolvedValue(view({ run: readyRun() }));
    render(
      <SharedSettingsAccessProvider readOnly canSwitch={false}>
        <EmbeddingSwitchCard options={OPTIONS} />
      </SharedSettingsAccessProvider>
    );
    expect(await screen.findByRole('button', { name: 'Switch now' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel the change' })).toBeDisabled();
  });
});
