// @vitest-environment happy-dom

/**
 * Unit Test: Embed Widget JavaScript Loader
 *
 * GET /api/v1/embed/widget.js
 *
 * Public route — no authentication. Serves a self-contained JS widget
 * configured via data attributes on the script tag.
 *
 * @see app/api/v1/embed/widget.js/route.ts
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { Script } from 'node:vm';

// The install's public URL as `lib/env` holds it, read by the real
// `getPublicUrl()`; each test may change it.
const mockEnv = vi.hoisted(() => ({ BETTER_AUTH_URL: 'https://chat.example.com' }));
vi.mock('@/lib/env', () => ({ env: mockEnv }));
// Outside a real request `connection()` throws; here it only records the wait.
const connection = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  connection,
}));

import { GET } from '@/app/api/v1/embed/widget.js/route';

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** The handler as Next calls it: with the request, which it must not read. */
const handle: (request: NextRequest) => Promise<Response> = GET;

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('GET /api/v1/embed/widget.js', () => {
  it('returns Content-Type application/javascript', async () => {
    const response = await GET();

    expect(response.headers.get('Content-Type')).toContain('application/javascript');
  });

  it('returns Cache-Control with max-age=300', async () => {
    const response = await GET();

    expect(response.headers.get('Cache-Control')).toContain('max-age=300');
  });

  it('returns Access-Control-Allow-Origin: *', async () => {
    const response = await GET();

    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  it('response body includes "use strict"', async () => {
    const response = await GET();
    const body = await response.text();

    expect(body).toContain("'use strict'");
  });

  // ─── The address the widget calls back to (t-1042) ─────────────────────────

  describe('the address the widget calls back to', () => {
    /** Runs the served script as a page does and returns the URL of its first call. */
    async function firstCallOf(response: Response): Promise<string> {
      const body = await response.text();
      const tag = document.createElement('script');
      tag.setAttribute('data-token', 'tok');
      document.body.appendChild(tag);
      Object.defineProperty(document, 'currentScript', { configurable: true, get: () => tag });
      const fetchMock = vi.fn(() => Promise.resolve({ ok: false }));
      vi.stubGlobal('fetch', fetchMock);
      // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the served script, run as a page runs it
      new Function(body)();
      return (fetchMock.mock.calls[0] as unknown as [string])[0];
    }

    afterEach(() => {
      mockEnv.BETTER_AUTH_URL = 'https://chat.example.com';
      vi.unstubAllGlobals();
      document.body.innerHTML = '';
      Reflect.deleteProperty(document, 'currentScript');
    });

    it('is the public address when a proxy forwards the request to an internal one', async () => {
      // As the dev proxy forwarded it: the public name gone, the loopback port in its place.
      const response = await handle(
        new NextRequest('https://localhost:3010/api/v1/embed/widget.js', {
          headers: { host: 'localhost:3010' },
        })
      );

      expect(await firstCallOf(response)).toBe(
        'https://chat.example.com/api/v1/embed/widget-config'
      );
    });

    it('cannot be pointed at another host by what the request says', async () => {
      const response = await handle(
        new NextRequest('https://attacker.example/api/v1/embed/widget.js', {
          headers: {
            host: 'attacker.example',
            'x-forwarded-host': 'attacker.example',
            'x-forwarded-proto': 'http',
            forwarded: 'host=attacker.example;proto=http',
          },
        })
      );

      expect(await response.clone().text()).not.toContain('attacker.example');
      expect(await firstCallOf(response)).toBe(
        'https://chat.example.com/api/v1/embed/widget-config'
      );
    });

    it('is the origin alone when the configured URL carries a path or a port', async () => {
      mockEnv.BETTER_AUTH_URL = 'https://chat.example.com:8443/app/';

      expect(await firstCallOf(await GET())).toBe(
        'https://chat.example.com:8443/api/v1/embed/widget-config'
      );
    });

    it('is read when the request arrives, so a build never freezes it into the script', async () => {
      connection.mockClear();
      let waited = false;
      connection.mockImplementationOnce(async () => {
        // Prerendering stops here: the URL must not have been read yet.
        mockEnv.BETTER_AUTH_URL = 'https://after-the-wait.example.com';
        waited = true;
      });

      expect(await firstCallOf(await GET())).toBe(
        'https://after-the-wait.example.com/api/v1/embed/widget-config'
      );
      expect(waited).toBe(true);
    });

    it('cannot end the string it is written into, whatever the configured URL holds', async () => {
      // A quote is legal in a URL's host, and `URL.origin` keeps it.
      mockEnv.BETTER_AUTH_URL = "https://chat'example.com";
      const body = await (await GET()).text();

      expect(() => new Script(body)).not.toThrow();
      expect(body).toContain('var originBase = "https://chat\'example.com";');
    });
  });

  it('response body includes data-token attribute reference', async () => {
    const response = await GET();
    const body = await response.text();

    expect(body).toContain('data-token');
  });

  it('response body includes X-Embed-Token header reference', async () => {
    const response = await GET();
    const body = await response.text();

    expect(body).toContain('X-Embed-Token');
  });

  it('returns 200 status', async () => {
    const response = await GET();

    expect(response.status).toBe(200);
  });

  // ─── SSE Parser & Event Handling ────────────────────────────────────────────

  it('uses block-based SSE parsing (split on \\n\\n)', async () => {
    const body = await (await GET()).text();

    // Must split by \n\n (block separator), not just \n (line separator)
    expect(body).toContain("buffer.split('\\n\\n')");
    // Must join data lines before JSON.parse
    expect(body).toContain("dataLines.join('\\n')");
  });

  it('extracts event type from event: header line', async () => {
    const body = await (await GET()).text();

    // Must read the event: line to determine type
    expect(body).toContain("line.indexOf('event:') === 0");
    expect(body).toContain('line.slice(6).trim()');
  });

  it('handles content_reset event for provider fallback', async () => {
    const body = await (await GET()).text();

    expect(body).toContain("evt.type === 'content_reset'");
  });

  it('handles done event for explicit stream completion', async () => {
    const body = await (await GET()).text();

    expect(body).toContain("evt.type === 'done'");
  });

  it('handles status event for progress indication', async () => {
    const body = await (await GET()).text();

    expect(body).toContain("evt.type === 'status'");
  });

  it('reads delta from evt.data.delta (not evt.delta)', async () => {
    const body = await (await GET()).text();

    // Must access data.delta from the parsed block, not raw evt.delta
    expect(body).toContain('evt.data.delta');
  });

  it('supports AbortController for stream cancellation', async () => {
    const body = await (await GET()).text();

    expect(body).toContain('new AbortController()');
    expect(body).toContain('signal: controller.signal');
  });

  it('new chat button resets sending state', async () => {
    const body = await (await GET()).text();

    // The new-chat handler must reset sending state to avoid stuck UI
    expect(body).toContain('sending = false');
    expect(body).toContain('sendBtn.disabled = false');
    // Must also abort active stream
    expect(body).toContain('activeAbort.abort()');
  });

  it('endStream restores focus to the input so the next message can be typed without clicking', async () => {
    // The send button is disabled while a turn is mid-flight; clicking
    // it moves focus to the button. After the stream ends, focus must
    // return to the input — otherwise the user has to click back into
    // the input every turn.
    const body = await (await GET()).text();

    // Locate the endStream definition and assert it ends with an
    // input.focus() call. Match across whitespace/newlines.
    const endStreamMatch = body.match(/function endStream\(\)\s*\{[\s\S]*?\n\s*\}/);
    expect(endStreamMatch).not.toBeNull();
    expect(endStreamMatch![0]).toContain('input.focus()');
  });

  it('shows error on mid-stream reader failure', async () => {
    const body = await (await GET()).text();

    // Reader catch must show user-facing text, not silently fail
    expect(body).toContain('Connection lost.');
  });

  it('starts afresh on conversation_not_found and hands the whole turn back (#705, t-765)', async () => {
    // The visitor id includes the client IP; after an address change the old
    // conversation is no longer the visitor's. The widget clears it as New chat
    // does (so the transcript matches the server's fresh conversation) and
    // restores the text and attachments the visitor just sent.
    const body = await (await GET()).text();

    const start = body.indexOf("evt.data.code === 'conversation_not_found'");
    expect(start).toBeGreaterThan(-1);
    const branch = body.slice(start, body.indexOf('} else if (fullText)', start));
    expect(branch).toContain('clearConversation();');
    expect(branch).toContain('input.value = msg;');
    expect(branch).toContain('pendingAttachments = sentAttachments;');
    expect(branch).toContain('a new one has started');

    const clear = body.slice(body.indexOf('function clearConversation()'));
    expect(clear.slice(0, 800)).toContain('conversationId = null;');
    expect(clear.slice(0, 800)).toContain("messagesEl.innerHTML = '';");
  });

  it('serves a script that parses as JavaScript', async () => {
    const body = await (await GET()).text();

    // Compile only: `vm.Script` parses the body without running it.
    expect(() => new Script(body)).not.toThrow();
  });

  it('includes status element in widget HTML', async () => {
    const body = await (await GET()).text();

    expect(body).toContain('class="status"');
  });
});

describe('Embed widget citation rendering', () => {
  it('binds a handler for the `citations` SSE event', async () => {
    const response = await GET();
    const body = await response.text();
    expect(body).toContain("evt.type === 'citations'");
    expect(body).toContain('renderCitations(assistantSpan, fullText, evt.data.citations)');
  });

  it('declares the renderCitations helper that builds marker chips and a sources panel', async () => {
    const response = await GET();
    const body = await response.text();
    expect(body).toContain('function renderCitations(span, fullText, citations)');
    expect(body).toContain("className = 'citations-panel'");
    expect(body).toContain("className = 'cite-marker'");
  });

  it('uses createElement + textContent (no innerHTML) for citation rendering', async () => {
    const response = await GET();
    const body = await response.text();
    // Locate the renderCitations function body — assertion is on the
    // sub-function only, since the surrounding widget code already
    // avoids innerHTML on user-controlled paths.
    const start = body.indexOf('function renderCitations');
    const end = body.indexOf('messagesEl.scrollTop = messagesEl.scrollHeight;', start);
    expect(start).toBeGreaterThan(-1);
    const fnBody = body.slice(start, end);
    expect(fnBody).toContain('document.createElement');
    expect(fnBody).toContain('textContent');
    expect(fnBody).not.toContain('innerHTML');
  });

  it('renders valid citation markers as focusable buttons with aria-label and scroll-on-click', async () => {
    const body = await (await GET()).text();
    // Valid markers use <button> so keyboard and screen-reader users
    // can reach them; invalid (hallucinated) markers stay as <span>
    // because there's no source to navigate to.
    expect(body).toContain("createElement('button')");
    expect(body).toContain("setAttribute('aria-label', 'Source ' + n)");
    expect(body).toContain("setAttribute('aria-label', 'Unmatched citation marker ' + n)");
    expect(body).toContain('scrollIntoView');
    // Each citation li carries a data-cite-id attribute matching the
    // marker so the button's click handler can locate it.
    expect(body).toContain("setAttribute('data-cite-id', String(cite.marker))");
  });

  it('does not transform [N] when the citations envelope is empty (defensive guard)', async () => {
    const body = await (await GET()).text();
    // Server never emits an empty citations event, but if it did, the
    // helper must not flag every [N] in fullText as hallucinated.
    expect(body).toContain('if (!citations || citations.length === 0) return;');
  });

  it('removes any orphaned citations panel when an error event fires after citations', async () => {
    const body = await (await GET()).text();
    // If `done` throws after citations were emitted, the error handler
    // re-fires; the bubble's textContent is reset but the panel must
    // also be removed so the user does not see "Something went wrong"
    // sitting next to a hanging sources list.
    expect(body).toContain("bubbleDiv.querySelector('.citations-panel')");
    expect(body).toContain('orphanPanel.remove()');
  });
});

describe('Embed widget per-agent config (Phase 2)', () => {
  it('fetches /widget-config on boot before mounting', async () => {
    const body = await (await GET()).text();
    // Loader posts X-Embed-Token to /widget-config and waits for the
    // response before calling mount(). Without this the widget would
    // ignore admin-configured colours and copy.
    expect(body).toContain("fetch(apiBase + '/widget-config'");
    expect(body).toContain("'X-Embed-Token': token");
    expect(body).toContain('mount(cfg)');
  });

  it('falls back to DEFAULTS when /widget-config fetch fails', async () => {
    const body = await (await GET()).text();
    // .catch on the fetch chain returns null; mount is still called
    // with DEFAULTS so the widget never silently fails to render.
    expect(body).toContain('var DEFAULTS = {');
    expect(body).toContain('.catch(function () { return null; })');
    expect(body).toContain('cfg = DEFAULTS;');
  });

  it('applies CSS custom properties on the host element', async () => {
    const body = await (await GET()).text();
    // The Shadow DOM inherits these from the host. Inline <style> uses
    // var(--sw-*) so a single property assignment cascades through the
    // tree without re-templating CSS strings per agent.
    expect(body).toContain("host.style.setProperty('--sw-primary', cfg.primaryColor)");
    expect(body).toContain("host.style.setProperty('--sw-surface', cfg.surfaceColor)");
    expect(body).toContain("host.style.setProperty('--sw-text', cfg.textColor)");
    expect(body).toContain("host.style.setProperty('--sw-font', cfg.fontFamily)");
    expect(body).toContain('var(--sw-primary)');
    expect(body).toContain('var(--sw-surface)');
  });

  it('substitutes copy strings via textContent / setAttribute (no innerHTML for user copy)', async () => {
    const body = await (await GET()).text();
    expect(body).toContain('titleEl.textContent = cfg.headerTitle');
    expect(body).toContain('subtitleEl.textContent = cfg.headerSubtitle');
    expect(body).toContain("input.setAttribute('placeholder', cfg.inputPlaceholder)");
    expect(body).toContain('sendBtn.textContent = cfg.sendLabel');
    expect(body).toContain('footerEl.textContent = cfg.footerText');
  });

  it('hides subtitle and footer rows when their config strings are empty', async () => {
    const body = await (await GET()).text();
    expect(body).toContain("subtitleEl.style.display = 'none'");
    // footer is hidden by default markup; only un-hidden when text is set.
    expect(body).toContain('class="footer" style="display:none;"');
  });

  it('declares a renderStarters helper that paints chips before the first message', async () => {
    const body = await (await GET()).text();
    expect(body).toContain('function renderStarters()');
    // Auto-hides once any message exists.
    expect(body).toContain('messagesEl.children.length > 0');
    // Click on a chip drops the text into the input and fires send().
    expect(body).toContain('input.value = text');
    expect(body).toContain('send();');
  });

  it('hides starters as soon as the first message is added', async () => {
    const body = await (await GET()).text();
    // addMsg() always sets startersEl.style.display = 'none' so the
    // chip row vanishes the moment the conversation begins (whether
    // the user typed or clicked a starter).
    expect(body).toContain("startersEl.style.display = 'none'");
  });

  it('cite-marker chip background derives from --sw-primary via color-mix', async () => {
    const body = await (await GET()).text();
    // The chip used to be hardcoded blue rgba; once admins customise
    // primary to (say) green, the chip would have looked off. Tint
    // now follows whatever --sw-primary the loader assigned.
    expect(body).toContain('color-mix(in srgb, var(--sw-primary)');
  });

  // ─── Approval card (Phase 4 of consumer-chat-approvals) ───────────────────

  it('handles approval_required SSE event by calling renderApprovalCard', async () => {
    const body = await (await GET()).text();
    expect(body).toContain("evt.type === 'approval_required'");
    expect(body).toContain('renderApprovalCard');
  });

  it('approval card uses Shadow-DOM-safe DOM construction (no innerHTML in renderer)', async () => {
    const body = await (await GET()).text();
    // renderApprovalCard slice — must build with createElement/textContent only.
    const start = body.indexOf('function renderApprovalCard');
    expect(start).toBeGreaterThan(-1);
    const end = body.indexOf('function extractFinalOutput', start);
    const slice = body.slice(start, end > start ? end : start + 4000);
    expect(slice).not.toContain('innerHTML');
    expect(slice).toContain('createElement');
    expect(slice).toContain('textContent');
  });

  it('approval card POSTs to /<action>/embed with the channel-specific token', async () => {
    const body = await (await GET()).text();
    // URL is concatenated at runtime: ".../<id>/" + action + "/embed?token=...",
    // so assert on the suffix and the channel-specific token field name.
    expect(body).toContain("'/embed?token='");
    expect(body).toContain('pa.approveToken');
    expect(body).toContain('pa.rejectToken');
  });

  it('approval card polls /orchestration/approvals/<id>/status', async () => {
    const body = await (await GET()).text();
    expect(body).toContain("'/api/v1/orchestration/approvals/'");
    expect(body).toContain("'/status?token='");
  });

  it('approval card synthesises a follow-up message via input.value + send()', async () => {
    const body = await (await GET()).text();
    // After terminal poll state, the card writes the follow-up into the
    // existing input field and triggers the existing send() path so the
    // LLM gets a fresh turn carrying the workflow output.
    expect(body).toContain('Workflow approved.');
    expect(body).toContain('Workflow rejected:');
  });

  it('approval-card CSS uses theme custom properties (--sw-primary, etc)', async () => {
    const body = await (await GET()).text();
    expect(body).toContain('.approval-card');
    expect(body).toContain('var(--sw-surface-muted)');
    expect(body).toContain('var(--sw-primary)');
  });

  it('approval card registers a teardown so newChat aborts in-flight polling', async () => {
    const body = await (await GET()).text();
    // Each card pushes a teardown into cardTeardowns; "New chat" iterates
    // and runs them all, aborting the AbortController for that card's
    // submit + poll fetches. Without this, polling would continue
    // for the full 5-minute budget against an abandoned conversation.
    expect(body).toContain('cardTeardowns');
    expect(body).toContain('cardTeardowns.push');
    expect(body).toContain('cardController.abort');
    expect(body).toContain('signal: cardController.signal');
  });
});

describe('Embed widget voice input (Phase 4)', () => {
  it('reads cfg.voiceInputEnabled from the widget-config payload', async () => {
    const body = await (await GET()).text();
    // Server-side flag must be propagated through the config merge so the
    // mic button only renders when the agent + global toggles + audio
    // provider all line up.
    expect(body).toContain('voiceInputEnabled');
    expect(body).toContain('payload.data.voiceInputEnabled');
  });

  it('only mounts the mic button when secure context + MediaRecorder are present', async () => {
    const body = await (await GET()).text();
    // Three preconditions must all hold; we explicitly check protocol +
    // hostname for HTTPS/localhost and feature-detect MediaRecorder +
    // navigator.mediaDevices.getUserMedia.
    expect(body).toContain('isSecureForMic');
    expect(body).toContain('micSupported');
    expect(body).toContain('cfg.voiceInputEnabled');
    expect(body).toContain("protocol === 'https:'");
    expect(body).toContain('window.MediaRecorder');
    expect(body).toContain('navigator.mediaDevices.getUserMedia');
  });

  it('POSTs the recorded audio to the embed speech-to-text endpoint with the embed token', async () => {
    const body = await (await GET()).text();
    expect(body).toContain("apiBase + '/speech-to-text'");
    expect(body).toContain("'X-Embed-Token': token");
    // Recorded blob is wrapped in a File for transparent MIME forwarding.
    expect(body).toContain("fd.append('audio'");
  });

  it('honours the 3-minute client-side cap so users do not upload audio that exceeds the server limit', async () => {
    const body = await (await GET()).text();
    expect(body).toContain('MAX_VOICE_MS');
    expect(body).toContain('180000');
    expect(body).toContain('voiceAutoStop = setTimeout');
  });

  it('runtime-detects an audio MIME the browser actually supports', async () => {
    const body = await (await GET()).text();
    expect(body).toContain('isTypeSupported');
    expect(body).toContain('audio/webm;codecs=opus');
    expect(body).toContain('audio/mp4');
  });

  it('shows an inline message on permission denial rather than a generic error', async () => {
    const body = await (await GET()).text();
    // We surface the parent-site Permissions-Policy story explicitly because
    // there is nothing the embed can do about it server-side.
    expect(body).toContain('Microphone disabled by your browser or this site');
    expect(body).toContain("name === 'NotAllowedError'");
  });

  it('maps standard error codes to user-facing copy', async () => {
    const body = await (await GET()).text();
    expect(body).toContain("code === 'VOICE_DISABLED'");
    expect(body).toContain("code === 'NO_AUDIO_PROVIDER'");
    expect(body).toContain("code === 'AUDIO_TOO_LARGE'");
    expect(body).toContain("code === 'RATE_LIMITED'");
  });

  it('appends the transcript to the existing input value rather than overwriting', async () => {
    const body = await (await GET()).text();
    // Lets the user dictate, edit, and then dictate again without losing
    // their typed prefix.
    expect(body).toContain('input.value = existing');
  });

  it('renders a live recording indicator with level meter + elapsed timer above the input row', async () => {
    const body = await (await GET()).text();
    // Markup — sits between .starters and .input-area, hidden by default.
    expect(body).toContain('class="voice-indicator"');
    expect(body).toContain('class="voice-meter"');
    expect(body).toContain('class="voice-elapsed"');
    // 7 bars (matches the React MicLevelMeter default) so they animate
    // independently and read as a true level meter rather than a single
    // pulse. Counting <span></span> repeats keeps us honest if a refactor
    // accidentally drops some.
    const barOpens = (body.match(/<span><\/span>/g) || []).length;
    expect(barOpens).toBeGreaterThanOrEqual(7);
    // JS hooks — analyser drives the bars, interval drives the timer.
    expect(body).toContain('startVoiceVisualizer');
    expect(body).toContain('AudioContext');
    expect(body).toContain('createMediaStreamSource');
    expect(body).toContain('getByteFrequencyData');
    expect(body).toContain('requestAnimationFrame');
    expect(body).toContain('voiceElapsedTick');
    // Teardown must release the AudioContext + cancel the rAF loop;
    // without this the embed leaks an audio context on every record.
    expect(body).toContain('stopVoiceVisualizer');
    expect(body).toContain('voiceAudioCtx.close');
    expect(body).toContain('cancelAnimationFrame');
  });

  it('shows a one-time "Speak now — tap to stop" hint and dismisses it via localStorage', async () => {
    const body = await (await GET()).text();
    // First-use coaching only — the flag flips the first time the user
    // reaches the `recording` state, so subsequent sessions skip the hint.
    expect(body).toContain('Speak now');
    expect(body).toContain('tap to stop');
    // Shared key with the React MicButton so the field name stays
    // consistent across surfaces (different origins, different storage
    // namespaces — but same identifier helps when grepping or migrating).
    expect(body).toContain("'sunrise.voice-input.hint-dismissed.v1'");
    expect(body).toContain('voiceHintDismissed');
    expect(body).toContain('setVoiceHintDismissed');
    expect(body).toContain('localStorage.getItem');
    expect(body).toContain('localStorage.setItem');
  });
});

// ────────────────────────────────────────────────────────────────────────
// Phase 5 — multi-line message input (textarea, Shift+Enter, auto-grow).
// The widget swapped its single-line <input> for a <textarea> so multi-
// line messages can be composed inline. These tests pin the contract via
// string assertions against the served JS (the widget is a vanilla bundle
// produced by an API route, not a renderable React tree).
// ────────────────────────────────────────────────────────────────────────

describe('Embed widget multi-line message input (Phase 5)', () => {
  it('renders the input as a <textarea>, not a single-line <input>', async () => {
    const body = await (await GET()).text();
    expect(body).toContain('<textarea rows="1"></textarea>');
    // The legacy `<input type="text" />` markup must be gone — a stray
    // copy would silently swallow newlines because single-line inputs
    // ignore "\n" characters in their value.
    expect(body).not.toMatch(/<input type="text"\s*\/?>/);
  });

  it('selects the textarea from the input-area (matching markup change)', async () => {
    const body = await (await GET()).text();
    expect(body).toContain("shadow.querySelector('.input-area textarea')");
  });

  it('Enter sends, Shift+Enter inserts a newline, IME composition is skipped', async () => {
    const body = await (await GET()).text();
    // The keydown handler distinguishes Shift+Enter and skips during
    // IME composition. Both signals must be present in the served JS.
    expect(body).toMatch(/e\.key === 'Enter' && !e\.shiftKey/);
    expect(body).toMatch(/e\.isComposing \|\| e\.keyCode === 229/);
  });

  it('exposes a resize helper and calls it after every programmatic value write', async () => {
    const body = await (await GET()).text();
    // The helper itself: reset to 'auto', then size to scrollHeight.
    expect(body).toContain("input.style.height = 'auto'");
    expect(body).toContain("input.style.height = input.scrollHeight + 'px'");
    expect(body).toContain('input.__swResize = resizeInput');
    // Every code path that writes input.value programmatically must
    // trigger a resize so the textarea grows/shrinks to match. Count
    // the occurrences as a regression guard — currently 5 call sites
    // (starter click, voice transcript append, reset, send clear,
    // followup-restore).
    const resizeCalls = body.match(/input\.__swResize\(\)/g) ?? [];
    expect(resizeCalls.length).toBeGreaterThanOrEqual(5);
  });

  it('caps the auto-grow at a sensible max-height via CSS', async () => {
    const body = await (await GET()).text();
    // The textarea CSS pins min and max heights so the box looks like
    // a single-line input until the user types past the line cap.
    expect(body).toMatch(/\.input-area textarea\s*\{[^}]*min-height:\s*36px/);
    expect(body).toMatch(/\.input-area textarea\s*\{[^}]*max-height:\s*160px/);
    expect(body).toMatch(/\.input-area textarea\s*\{[^}]*resize:\s*none/);
  });
});

describe('Embed widget confidential-content note (§130 t-1037)', () => {
  it('shows a confidential_* warning as a plain-text note, and no other warning', async () => {
    const body = await (await GET()).text();
    expect(body).toContain("evt.type === 'warning' && isVisitorNotice(evt.data)");
    expect(body).toContain("data.code.indexOf('confidential_') === 0");
  });

  it('renders the note with textContent, never markup', async () => {
    const body = await (await GET()).text();
    const start = body.indexOf('function addNotice(text)');
    expect(start).toBeGreaterThan(-1);
    const fn = body.slice(start, body.indexOf('\n    }', start));
    expect(fn).toContain('div.textContent = text;');
    expect(fn).not.toContain('innerHTML');
  });

  it('decides which warnings a visitor sees as the server sends them', async () => {
    const body = await (await GET()).text();
    const start = body.indexOf('function isVisitorNotice(data)');
    const end = body.indexOf('\n    }', start);
    // The served source, run on its own: the function, then its name as the result.
    const isVisitorNotice: unknown = new Script(
      `${body.slice(start, end)}\n    }\nisVisitorNotice;`
    ).runInNewContext({});
    if (typeof isVisitorNotice !== 'function') throw new Error('isVisitorNotice not found');
    expect(isVisitorNotice({ code: 'confidential_personal', message: 'note' })).toBe(true);
    expect(isVisitorNotice({ code: 'confidential_commercial', message: 'note' })).toBe(true);
    // An agent's budget is for operators, not a site's visitors.
    expect(isVisitorNotice({ code: 'budget_warning', message: '85% used' })).toBe(false);
    expect(isVisitorNotice({ code: 'confidential_personal' })).toBe(false);
    expect(isVisitorNotice(null)).toBe(false);
  });
});

describe('Embed widget: a note followed by an error (§130 t-1039)', () => {
  /**
   * Runs the served script in the page, as a site embedding it would: the
   * config fetch fails (defaults), and the chat stream answers with `sse`.
   * The shadow root is opened so the test can read what the visitor sees.
   */
  async function runWidget(sse: string, opts: { attachPdf?: boolean } = {}): Promise<ShadowRoot> {
    const body = await (await GET()).text();
    const tag = document.createElement('script');
    tag.setAttribute('data-token', 'tok');
    document.body.appendChild(tag);
    Object.defineProperty(document, 'currentScript', { configurable: true, get: () => tag });

    let root: ShadowRoot | null = null;
    const attach = HTMLElement.prototype.attachShadow;
    vi.spyOn(HTMLElement.prototype, 'attachShadow').mockImplementation(function (
      this: HTMLElement,
      init: ShadowRootInit
    ) {
      root = attach.call(this, { ...init, mode: 'open' });
      return root;
    });
    const encoded = new TextEncoder().encode(sse);
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        Promise.resolve(
          url.endsWith('/chat/stream')
            ? {
                ok: true,
                body: new ReadableStream({
                  start(controller) {
                    controller.enqueue(encoded);
                    controller.close();
                  },
                }),
              }
            : opts.attachPdf && url.endsWith('/widget-config')
              ? {
                  ok: true,
                  json: () =>
                    Promise.resolve({ success: true, data: { documentInputEnabled: true } }),
                }
              : { ok: false }
        )
      )
    );

    // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the served script, run as a page runs it
    new Function(body)();
    await vi.waitFor(() => expect(root?.querySelector('.send-btn')).toBeTruthy());
    const shadow = root as unknown as ShadowRoot;
    const input = shadow.querySelector('.input-area textarea') as HTMLTextAreaElement;
    input.value = 'I was signed off with depression.';
    if (opts.attachPdf) {
      // Pick a PDF as a visitor would: the file input's change event.
      const picker = shadow.querySelector('.attach-input') as HTMLInputElement;
      Object.defineProperty(picker, 'files', {
        configurable: true,
        value: [new File(['%PDF-1.4 scan'], 'scan.pdf', { type: 'application/pdf' })],
      });
      picker.dispatchEvent(new Event('change', { bubbles: true }));
      await vi.waitFor(() => expect(shadow.querySelector('.attach-chip .name')).toBeTruthy());
    }
    (shadow.querySelector('.send-btn') as HTMLButtonElement).click();
    return shadow;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
    Reflect.deleteProperty(document, 'currentScript');
  });

  it('keeps the note on screen when the turn then ends in an error', async () => {
    const note = 'What you wrote looks personal. It was sent to the AI service.';
    const shadow = await runWidget(
      'event: start\ndata: {"conversationId":"c1"}\n\n' +
        `event: warning\ndata: ${JSON.stringify({ code: 'confidential_personal', message: note })}\n\n` +
        'event: error\ndata: {"code":"output_blocked","message":"Response blocked."}\n\n'
    );

    await vi.waitFor(() =>
      expect(shadow.querySelector('.messages')?.textContent).toContain('Something went wrong.')
    );
    const notices = [...shadow.querySelectorAll('.notice')];
    expect(notices.map((n) => n.textContent)).toEqual([note]);
    expect(notices[0].getAttribute('role')).toBe('note');
  });

  describe('a file that could not be checked (§129 t-1259)', () => {
    const message =
      '"scan.pdf" could not be checked for personal details, so your message was not sent.';
    const unreadable = (text: string) =>
      `event: error\ndata: ${JSON.stringify({ code: 'ATTACHMENT_UNREADABLE', message: text })}\n\n`;
    const bubbles = (shadow: ShadowRoot) => shadow.querySelector('.messages')?.textContent ?? '';

    it('shows the server sentence naming the file, and puts the typed message and the file back', async () => {
      const shadow = await runWidget(unreadable(message), { attachPdf: true });

      await vi.waitFor(() => expect(bubbles(shadow)).toContain(message));
      expect(bubbles(shadow)).not.toContain('Something went wrong.');
      const input = shadow.querySelector('.input-area textarea') as HTMLTextAreaElement;
      expect(input.value).toBe('I was signed off with depression.');
      // The attachment is handed back too: the chip is on the strip again.
      await vi.waitFor(() =>
        expect(shadow.querySelector('.attach-chip .name')?.textContent).toBe('scan.pdf')
      );
    });

    it('renders the message as text, never as markup', async () => {
      const hostile = '<img src=x onerror=alert(1)> "scan.pdf" could not be checked';
      const shadow = await runWidget(unreadable(hostile));

      await vi.waitFor(() => expect(bubbles(shadow)).toContain(hostile));
      expect(shadow.querySelector('.messages img')).toBeNull();
    });
  });
});
