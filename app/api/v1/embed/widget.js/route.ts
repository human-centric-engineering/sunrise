/**
 * Embeddable Chat Widget — JavaScript Loader
 *
 * GET /api/v1/embed/widget.js
 *
 * Serves a self-contained JavaScript snippet that renders a chat bubble
 * via Shadow DOM. Configured via data attributes on the script tag and
 * a per-agent appearance config fetched on boot from /widget-config.
 *
 *   <script
 *     src="https://your-app.com/api/v1/embed/widget.js"
 *     data-token="YOUR_EMBED_TOKEN"
 *     data-position="bottom-right"
 *     data-theme="light"
 *   ></script>
 *
 * Public — no authentication required (the token is validated by the
 * widget-config and chat-stream endpoints when called).
 *
 * The address the widget calls back to is the install's public URL
 * (`getPublicUrl()`). Never the request's: behind a reverse proxy
 * `request.url` is the internal address the proxy forwarded to (t-1042), and
 * the forwarded headers are the caller's to write, so a request naming
 * another host would put that host into a script other sites run and caches
 * keep.
 */

import { connection } from 'next/server';
import { getPublicUrl } from '@/lib/api/server-fetch';

export async function GET(): Promise<Response> {
  // Read at request time, never prerendered: nothing below reads the request,
  // so under Cache Components a build would otherwise freeze the build
  // machine's URL into the script.
  await connection();
  // Quoted as a JS string, so nothing in the configured URL can end the literal.
  const origin = JSON.stringify(new URL(getPublicUrl()).origin);

  const js = `
(function() {
  'use strict';
  var script = document.currentScript;
  var token = script.getAttribute('data-token');
  var position = script.getAttribute('data-position') || 'bottom-right';
  var theme = script.getAttribute('data-theme') || 'light';
  var originBase = ${origin};
  var apiBase = originBase + '/api/v1/embed';

  if (!token) {
    console.error('[SunriseWidget] data-token attribute is required');
    return;
  }

  var isDark = theme === 'dark';

  // Defaults are also defined server-side (DEFAULT_WIDGET_CONFIG in
  // lib/validations/orchestration.ts). Mirrored here so the widget
  // still mounts coherently if the /widget-config fetch fails.
  var DEFAULTS = {
    primaryColor: '#2563eb',
    surfaceColor: isDark ? '#1f2937' : '#ffffff',
    textColor: isDark ? '#f9fafb' : '#111827',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    headerTitle: 'Chat',
    headerSubtitle: '',
    inputPlaceholder: 'Type a message…',
    sendLabel: 'Send',
    conversationStarters: [],
    footerText: ''
  };

  fetch(apiBase + '/widget-config', { headers: { 'X-Embed-Token': token } })
    .then(function (r) { return r.ok ? r.json() : null; })
    .catch(function () { return null; })
    .then(function (payload) {
      var server = payload && payload.success && payload.data && payload.data.config;
      var voiceInputEnabled = !!(payload && payload.success && payload.data && payload.data.voiceInputEnabled);
      var imageInputEnabled = !!(payload && payload.success && payload.data && payload.data.imageInputEnabled);
      var documentInputEnabled = !!(payload && payload.success && payload.data && payload.data.documentInputEnabled);
      var cfg = DEFAULTS;
      if (server) {
        cfg = {};
        for (var k in DEFAULTS) cfg[k] = DEFAULTS[k];
        for (var k2 in server) cfg[k2] = server[k2];
      }
      cfg.voiceInputEnabled = voiceInputEnabled;
      cfg.imageInputEnabled = imageInputEnabled;
      cfg.documentInputEnabled = documentInputEnabled;
      mount(cfg);
    });

  function mount(cfg) {
    var border = isDark ? '#374151' : '#e5e7eb';
    var surfaceMuted = isDark ? '#374151' : '#f3f4f6';
    var inputBg = isDark ? '#111827' : '#ffffff';
    var statusColor = isDark ? '#9ca3af' : '#6b7280';

    // Create host element with Shadow DOM
    var host = document.createElement('div');
    host.id = 'sunrise-chat-widget';
    // Apply CSS custom properties so the Shadow DOM inherits them. Stored
    // on the host (not the panel) so the bubble — which sits outside the
    // panel — also picks them up.
    host.style.setProperty('--sw-primary', cfg.primaryColor);
    host.style.setProperty('--sw-surface', cfg.surfaceColor);
    host.style.setProperty('--sw-text', cfg.textColor);
    host.style.setProperty('--sw-border', border);
    host.style.setProperty('--sw-surface-muted', surfaceMuted);
    host.style.setProperty('--sw-input-bg', inputBg);
    host.style.setProperty('--sw-status', statusColor);
    host.style.setProperty('--sw-font', cfg.fontFamily);
    document.body.appendChild(host);
    var shadow = host.attachShadow({ mode: 'closed' });

    var posRight = position.includes('right');
    var posBottom = position.includes('bottom');

    shadow.innerHTML = \`
      <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        :host { font-family: var(--sw-font); }
        .bubble {
          position: fixed;
          \${posBottom ? 'bottom: 20px' : 'top: 20px'};
          \${posRight ? 'right: 20px' : 'left: 20px'};
          width: 56px; height: 56px; border-radius: 50%;
          background: var(--sw-primary); color: #fff; cursor: pointer;
          display: flex; align-items: center; justify-content: center;
          box-shadow: 0 4px 12px rgba(0,0,0,0.15); z-index: 99999;
          border: none; font-size: 24px; transition: transform 0.2s;
        }
        .bubble:hover { transform: scale(1.1); }
        .panel {
          display: none; position: fixed;
          \${posBottom ? 'bottom: 88px' : 'top: 88px'};
          \${posRight ? 'right: 20px' : 'left: 20px'};
          width: 380px; max-height: 520px;
          background: var(--sw-surface); color: var(--sw-text);
          border: 1px solid var(--sw-border); border-radius: 12px;
          box-shadow: 0 8px 30px rgba(0,0,0,0.12);
          z-index: 99999; flex-direction: column;
          font-family: var(--sw-font);
          font-size: 14px; overflow: hidden;
        }
        .panel.open { display: flex; }
        .header {
          padding: 12px 16px; border-bottom: 1px solid var(--sw-border);
          display: flex; align-items: flex-start; gap: 8px;
        }
        .header-text { flex: 1; min-width: 0; }
        .header-title { font-weight: 600; font-size: 15px; display: block; }
        .header-subtitle { font-size: 12px; opacity: 0.7; display: block; margin-top: 2px; }
        .new-chat {
          background: none; border: none; cursor: pointer;
          font-size: 14px; color: inherit; opacity: 0.6;
        }
        .new-chat:hover { opacity: 1; }
        .messages {
          flex: 1; overflow-y: auto; padding: 12px 16px; min-height: 200px;
        }
        .msg { margin-bottom: 8px; line-height: 1.5; white-space: pre-wrap; word-wrap: break-word; }
        .msg.user { text-align: right; }
        .msg.user span {
          background: var(--sw-primary); color: #fff;
          padding: 6px 12px; border-radius: 12px 12px 0 12px;
          display: inline-block; max-width: 85%;
        }
        .msg.assistant span {
          background: var(--sw-surface-muted);
          padding: 6px 12px; border-radius: 12px 12px 12px 0;
          display: inline-block; max-width: 85%;
        }
        /* Markdown rendering inside assistant bubbles. The bubble's
           pre-wrap whitespace handling is preserved on text nodes, but
           block elements (p/ul/ol/h*) get their default margins reset so
           the first/last child doesn't push the bubble out of shape. */
        .msg.assistant span > :first-child { margin-top: 0; }
        .msg.assistant span > :last-child { margin-bottom: 0; }
        .msg.assistant span p { margin: 0 0 8px; }
        .msg.assistant span ul,
        .msg.assistant span ol { margin: 4px 0 8px; padding-left: 20px; }
        .msg.assistant span li { margin-bottom: 4px; }
        .msg.assistant span li > p { margin: 0; }
        .msg.assistant span h1,
        .msg.assistant span h2,
        .msg.assistant span h3,
        .msg.assistant span h4,
        .msg.assistant span h5,
        .msg.assistant span h6 { margin: 8px 0 4px; font-size: 1em; font-weight: 600; }
        .msg.assistant span strong { font-weight: 600; }
        .msg.assistant span em { font-style: italic; }
        .msg.assistant span code {
          background: color-mix(in srgb, var(--sw-text) 8%, transparent);
          padding: 1px 4px; border-radius: 3px;
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
          font-size: 0.9em;
        }
        .msg.assistant span pre {
          background: color-mix(in srgb, var(--sw-text) 6%, transparent);
          padding: 8px; border-radius: 4px; overflow-x: auto;
          margin: 4px 0 8px;
        }
        .msg.assistant span pre code { background: transparent; padding: 0; }
        .msg.assistant span blockquote {
          margin: 4px 0 8px; padding-left: 8px;
          border-left: 2px solid var(--sw-border);
          opacity: 0.85;
        }
        .msg.assistant span a { color: var(--sw-primary); text-decoration: underline; }
        .cite-marker {
          display: inline-flex; align-items: center; justify-content: center;
          min-width: 16px; height: 16px; padding: 0 4px; margin: 0 2px;
          border-radius: 3px; font-size: 10px; font-weight: 600;
          line-height: 1; vertical-align: super;
          /* Tint derived from the configured primary so the chip
             harmonises with custom brand colours instead of staying
             stuck on the original blue. */
          background: color-mix(in srgb, var(--sw-primary) \${isDark ? '18%' : '10%'}, transparent);
          color: var(--sw-primary);
          border: none; cursor: pointer; font-family: inherit;
        }
        button.cite-marker:hover { filter: brightness(1.1); }
        button.cite-marker:focus-visible { outline: 2px solid var(--sw-primary); outline-offset: 1px; }
        .cite-marker.cite-bad {
          background: \${isDark ? 'rgba(217, 119, 6, 0.20)' : 'rgba(245, 158, 11, 0.18)'};
          color: \${isDark ? '#fcd34d' : '#92400e'};
          cursor: default;
        }
        .citations-panel {
          margin-top: 8px; padding-top: 8px;
          border-top: 1px solid var(--sw-border);
          font-size: 12px;
        }
        .citations-heading { font-weight: 600; margin-bottom: 6px; opacity: 0.75; }
        .citations-list { list-style: none; padding: 0; margin: 0; }
        .citations-list li {
          margin-bottom: 6px; padding: 6px 8px;
          border: 1px solid var(--sw-border); border-radius: 6px;
        }
        .cite-name { font-weight: 500; }
        .cite-section { opacity: 0.7; }
        .cite-excerpt { margin-top: 4px; opacity: 0.75; line-height: 1.4; white-space: pre-wrap; }
        .approval-card {
          margin-top: 8px; padding: 10px;
          border: 1px solid var(--sw-border); border-radius: 8px;
          background: var(--sw-surface-muted);
        }
        .approval-card .approval-title { font-weight: 600; font-size: 13px; }
        .approval-card .approval-prompt {
          margin-top: 4px; font-size: 13px;
          white-space: pre-wrap; word-wrap: break-word;
        }
        .approval-card .approval-actions { margin-top: 10px; display: flex; gap: 8px; }
        .approval-card button {
          padding: 6px 12px; border: 1px solid var(--sw-border); border-radius: 6px;
          font-size: 13px; font-weight: 500; font-family: inherit; cursor: pointer;
        }
        .approval-card button.approve {
          background: var(--sw-primary); color: #fff; border-color: var(--sw-primary);
        }
        .approval-card button.reject {
          background: var(--sw-surface); color: var(--sw-text);
        }
        .approval-card button:disabled { opacity: 0.5; cursor: not-allowed; }
        .approval-card .approval-status {
          margin-top: 8px; font-size: 12px; color: var(--sw-status);
        }
        .approval-card .approval-reason {
          width: 100%; margin-top: 6px; padding: 6px 8px;
          border: 1px solid var(--sw-border); border-radius: 6px;
          background: var(--sw-input-bg); color: var(--sw-text);
          font-family: inherit; font-size: 13px; resize: vertical;
        }
        .status { font-size: 12px; color: var(--sw-status); font-style: italic; padding: 0 16px 4px; }
        .notice {
          font-size: 12px; line-height: 1.4; color: var(--sw-status);
          background: var(--sw-surface-muted); border-left: 3px solid var(--sw-primary);
          padding: 6px 10px; margin: 0 0 8px; border-radius: 6px;
        }
        .starters {
          padding: 0 12px 8px; display: flex; flex-wrap: wrap; gap: 6px;
        }
        .starter {
          padding: 6px 10px; font-size: 12px; cursor: pointer;
          background: var(--sw-surface-muted); color: var(--sw-text);
          border: 1px solid var(--sw-border); border-radius: 999px;
          font-family: inherit;
        }
        .starter:hover { filter: brightness(1.05); }
        .input-area {
          padding: 8px 12px; border-top: 1px solid var(--sw-border);
          display: flex; gap: 8px; align-items: flex-end;
        }
        .input-area textarea {
          flex: 1; padding: 8px 12px; border: 1px solid var(--sw-border);
          border-radius: 8px; font-size: 14px; outline: none;
          background: var(--sw-input-bg); color: var(--sw-text);
          font-family: inherit; line-height: 1.4;
          /* Auto-grow via JS: rows=1 sets the initial single-line look,
             and the input/value handler bumps height to scrollHeight up
             to max-height. resize:none hides the manual drag handle so
             the box feels like a chat input rather than a form field. */
          resize: none; overflow-y: auto;
          min-height: 36px; max-height: 160px;
        }
        .input-area button {
          /* min-height matches the textarea so the icon buttons sit flush
             with the input edge instead of cropping short above it. */
          padding: 8px 16px; border: none; border-radius: 8px;
          background: var(--sw-primary); color: #fff; cursor: pointer;
          font-size: 14px; font-weight: 500; font-family: inherit;
          min-height: 36px;
        }
        .input-area button:disabled { opacity: 0.5; cursor: not-allowed; }
        .mic-btn {
          padding: 8px 10px; border: 1px solid var(--sw-border); border-radius: 8px;
          background: var(--sw-input-bg); color: var(--sw-text); cursor: pointer;
          font-size: 16px; line-height: 1; font-family: inherit;
          min-width: 36px; min-height: 36px;
        }
        .mic-btn[data-state="recording"] { background: #ef4444; color: #fff; border-color: #ef4444; }
        .mic-btn[data-state="transcribing"] { opacity: 0.6; cursor: wait; }
        .attach-btn {
          position: relative;
          padding: 8px 10px; border: 1px solid var(--sw-border); border-radius: 8px;
          background: var(--sw-input-bg); color: var(--sw-text); cursor: pointer;
          font-size: 16px; line-height: 1; font-family: inherit;
          min-width: 36px; min-height: 36px;
        }
        .attach-btn:disabled { opacity: 0.5; cursor: not-allowed; }
        .attach-badge {
          position: absolute; top: -6px; right: -6px;
          background: var(--sw-primary); color: #fff;
          font-size: 10px; font-weight: 600;
          min-width: 16px; height: 16px; padding: 0 4px;
          border-radius: 8px;
          display: inline-flex; align-items: center; justify-content: center;
          line-height: 1;
        }
        .attach-strip {
          padding: 6px 12px; border-top: 1px solid var(--sw-border);
          background: var(--sw-surface);
          display: flex; flex-wrap: wrap; gap: 6px;
        }
        .attach-chip {
          background: var(--sw-surface-muted);
          border: 1px solid var(--sw-border); border-radius: 6px;
          padding: 3px 6px; font-size: 11px;
          display: inline-flex; align-items: center; gap: 4px;
          max-width: 200px;
        }
        .attach-chip .name {
          overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
          max-width: 140px;
        }
        .attach-chip button {
          background: none; border: none; cursor: pointer; padding: 0 4px;
          color: var(--sw-status); font-size: 12px; line-height: 1;
        }
        .attach-chip button:hover { color: var(--sw-text); }
        .voice-indicator {
          /* Sits above the input row whenever the user is recording. Lives
             outside .input-area so it doesn't fight the row's flex layout,
             and inside .panel so it gets the same surface treatment. The
             panel's flex:1 .messages absorbs the height difference, so the
             input row never jumps when this appears/disappears. */
          padding: 8px 12px; border-top: 1px solid var(--sw-border);
          background: var(--sw-surface);
          display: flex; flex-direction: column; gap: 6px;
        }
        .voice-indicator-hint {
          font-size: 12px; font-weight: 500; color: var(--sw-text);
        }
        .voice-indicator-row { display: flex; align-items: center; gap: 10px; }
        .voice-meter {
          display: flex; align-items: center; gap: 3px; height: 20px;
        }
        .voice-meter span {
          display: inline-block; width: 3px; height: 100%;
          background: var(--sw-primary); border-radius: 2px;
          transform: scaleY(0.15); transform-origin: center;
          transition: transform 80ms linear;
        }
        .voice-elapsed {
          font-size: 12px; color: var(--sw-status); font-variant-numeric: tabular-nums;
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        }
        .voice-error {
          padding: 4px 12px; font-size: 12px; color: #b91c1c;
          background: var(--sw-surface-muted); border-top: 1px solid var(--sw-border);
        }
        .footer {
          padding: 6px 12px 8px; font-size: 11px; opacity: 0.6;
          text-align: center; border-top: 1px solid var(--sw-border);
        }
      </style>
      <button class="bubble" aria-label="Chat">&#x1F4AC;</button>
      <div class="panel">
        <div class="header">
          <div class="header-text">
            <span class="header-title"></span>
            <span class="header-subtitle"></span>
          </div>
          <button class="new-chat" aria-label="New chat" title="New chat">&#x1F5D1;</button>
        </div>
        <div class="messages"></div>
        <div class="status" style="display:none;"></div>
        <div class="starters" style="display:none;"></div>
        <div class="voice-indicator" style="display:none;" role="status" aria-live="polite">
          <div class="voice-indicator-hint" style="display:none;">Speak now — tap to stop</div>
          <div class="voice-indicator-row">
            <div class="voice-meter" aria-hidden="true">
              <span></span><span></span><span></span><span></span><span></span><span></span><span></span>
            </div>
            <span class="voice-elapsed">0:00</span>
          </div>
        </div>
        <div class="attach-strip" style="display:none;"></div>
        <div class="input-area">
          <textarea rows="1"></textarea>
          <input type="file" class="attach-input" multiple hidden />
          <button type="button" class="attach-btn" aria-label="Attach an image or PDF" style="display:none;">&#x1F4CE;<span class="attach-badge" style="display:none;">0</span></button>
          <button type="button" class="mic-btn" aria-label="Start voice input" data-state="idle" style="display:none;">&#x1F3A4;</button>
          <button type="button" class="send-btn"></button>
        </div>
        <div class="voice-error" style="display:none;" role="status" aria-live="polite"></div>
        <div class="footer" style="display:none;"></div>
      </div>
    \`;

    // Apply copy via textContent / setAttribute (XSS-safe — model output and
    // admin-saved strings cannot inject HTML through these paths).
    var titleEl = shadow.querySelector('.header-title');
    var subtitleEl = shadow.querySelector('.header-subtitle');
    titleEl.textContent = cfg.headerTitle;
    if (cfg.headerSubtitle) {
      subtitleEl.textContent = cfg.headerSubtitle;
    } else {
      subtitleEl.style.display = 'none';
    }

    var bubble = shadow.querySelector('.bubble');
    var panel = shadow.querySelector('.panel');
    var messagesEl = shadow.querySelector('.messages');
    var input = shadow.querySelector('.input-area textarea');
    var sendBtn = shadow.querySelector('.send-btn');
    var micBtn = shadow.querySelector('.mic-btn');
    var attachBtn = shadow.querySelector('.attach-btn');
    var attachInput = shadow.querySelector('.attach-input');
    var attachBadge = attachBtn && attachBtn.querySelector('.attach-badge');
    var attachStrip = shadow.querySelector('.attach-strip');
    var voiceErrEl = shadow.querySelector('.voice-error');
    var voiceIndicatorEl = shadow.querySelector('.voice-indicator');
    var voiceIndicatorHintEl = shadow.querySelector('.voice-indicator-hint');
    var voiceMeterBars = shadow.querySelectorAll('.voice-meter span');
    var voiceElapsedEl = shadow.querySelector('.voice-elapsed');
    var statusEl = shadow.querySelector('.status');
    var startersEl = shadow.querySelector('.starters');
    var footerEl = shadow.querySelector('.footer');
    var newChatBtn = shadow.querySelector('.new-chat');

    input.setAttribute('placeholder', cfg.inputPlaceholder);
    sendBtn.textContent = cfg.sendLabel;
    if (cfg.footerText) {
      footerEl.textContent = cfg.footerText;
      footerEl.style.display = '';
    }

    var conversationId = null;
    var sending = false;
    var activeAbort = null;
    // Approval cards each register a teardown function (aborts their
    // submit + poll fetches). On "New chat" we run them all so the
    // bandwidth from any pending polling stops, rather than continuing
    // for the full 5-minute polling budget against a now-orphaned
    // execution.
    var cardTeardowns = [];

    function renderStarters() {
      // Clear existing chips on every call (cheap; list is at most 4).
      while (startersEl.firstChild) startersEl.removeChild(startersEl.firstChild);
      if (messagesEl.children.length > 0 || !cfg.conversationStarters || !cfg.conversationStarters.length) {
        startersEl.style.display = 'none';
        return;
      }
      for (var i = 0; i < cfg.conversationStarters.length; i++) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'starter';
        btn.textContent = cfg.conversationStarters[i];
        (function (text) {
          btn.addEventListener('click', function () {
            input.value = text;
            if (input.__swResize) input.__swResize();
            send();
          });
        })(cfg.conversationStarters[i]);
        startersEl.appendChild(btn);
      }
      startersEl.style.display = '';
    }

    bubble.addEventListener('click', function() {
      panel.classList.toggle('open');
      if (panel.classList.contains('open')) {
        input.focus();
        renderStarters();
      }
    });

    // ── Voice input ────────────────────────────────────────────────────────
    // The mic button is rendered conditionally:
    //   1. cfg.voiceInputEnabled === true (computed server-side from agent
    //      toggle ∧ global toggle ∧ at least one audio-capable provider).
    //   2. Page is on HTTPS or localhost — getUserMedia refuses otherwise.
    //   3. Browser supports MediaRecorder + navigator.mediaDevices.
    // We do NOT try to override the parent site's Permissions-Policy; if
    // mic access is blocked there, getUserMedia rejects with NotAllowedError
    // and we surface a "Microphone disabled by site" message inline.
    var MAX_VOICE_MS = 180000;
    var voiceState = 'idle';
    var voiceRecorder = null;
    var voiceStream = null;
    var voiceChunks = [];
    var voiceStartedAt = 0;
    var voiceAutoStop = null;
    // Live-feedback state (level meter + elapsed timer).
    // Lives outside the recorder lifecycle so teardownVoice can null them
    // out regardless of how recording ended.
    var voiceAudioCtx = null;
    var voiceAnalyser = null;
    var voiceAnalyserSource = null;
    var voiceRafId = 0;
    var voiceElapsedTick = null;
    // One-time hint: "Speak now — tap to stop". Mirrors the React MicButton's
    // key (sunrise.voice-input.hint-dismissed.v1). Stored on the parent
    // origin (widget runs in the embedding page's window) so each site that
    // embeds the widget remembers dismissal independently.
    var VOICE_HINT_KEY = 'sunrise.voice-input.hint-dismissed.v1';
    function voiceHintDismissed() {
      try { return window.localStorage.getItem(VOICE_HINT_KEY) === 'true'; }
      catch (e) { return true; /* private mode / disabled storage → skip hint */ }
    }
    function setVoiceHintDismissed() {
      try { window.localStorage.setItem(VOICE_HINT_KEY, 'true'); } catch (e) { /* noop */ }
    }
    function formatElapsed(ms) {
      var s = Math.floor(ms / 1000);
      var m = Math.floor(s / 60);
      var sec = s % 60;
      return m + ':' + (sec < 10 ? '0' + sec : String(sec));
    }

    function isSecureForMic() {
      try {
        var loc = window.location;
        return loc.protocol === 'https:' || loc.hostname === 'localhost' || loc.hostname === '127.0.0.1';
      } catch (e) { return false; }
    }

    function micSupported() {
      return typeof window.MediaRecorder !== 'undefined' &&
        navigator && navigator.mediaDevices &&
        typeof navigator.mediaDevices.getUserMedia === 'function';
    }

    function setVoiceError(message) {
      if (!message) {
        voiceErrEl.textContent = '';
        voiceErrEl.style.display = 'none';
        return;
      }
      voiceErrEl.textContent = message;
      voiceErrEl.style.display = '';
    }

    function setVoiceState(next) {
      voiceState = next;
      micBtn.setAttribute('data-state', next);
      if (next === 'idle') {
        micBtn.setAttribute('aria-label', 'Start voice input');
        micBtn.innerHTML = '&#x1F3A4;';
        micBtn.disabled = false;
      } else if (next === 'recording') {
        micBtn.setAttribute('aria-label', 'Stop recording');
        micBtn.innerHTML = '&#x25A0;';
        micBtn.disabled = false;
      } else if (next === 'transcribing') {
        micBtn.setAttribute('aria-label', 'Transcribing audio');
        micBtn.innerHTML = '&#x2026;';
        micBtn.disabled = true;
      }
    }

    function pickVoiceMime() {
      var prefs = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4'];
      if (typeof window.MediaRecorder.isTypeSupported !== 'function') return '';
      for (var i = 0; i < prefs.length; i++) {
        if (window.MediaRecorder.isTypeSupported(prefs[i])) return prefs[i];
      }
      return '';
    }

    function startVoiceVisualizer(stream) {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return; // Older browsers — silently skip the meter
      try {
        voiceAudioCtx = new Ctx();
        voiceAnalyserSource = voiceAudioCtx.createMediaStreamSource(stream);
        voiceAnalyser = voiceAudioCtx.createAnalyser();
        voiceAnalyser.fftSize = 64;
        voiceAnalyser.smoothingTimeConstant = 0.7;
        voiceAnalyserSource.connect(voiceAnalyser);
      } catch (e) {
        // Whatever blew up (missing audio tracks, suspended context),
        // bail without animation; recording itself is unaffected.
        try { if (voiceAudioCtx) voiceAudioCtx.close(); } catch (e2) { /* noop */ }
        voiceAudioCtx = null; voiceAnalyser = null; voiceAnalyserSource = null;
        return;
      }

      var binCount = voiceAnalyser.frequencyBinCount;
      var freqData = new Uint8Array(binCount);
      var bars = voiceMeterBars.length;
      // Same shaping as the React MicLevelMeter: speech energy lives in the
      // bottom ~3/4 of the spectrum, so we slice that range across N bars.
      var usable = Math.floor(binCount * 0.75);
      var sliceSize = Math.max(1, Math.floor(usable / bars));

      function tick() {
        if (!voiceAnalyser) return;
        voiceAnalyser.getByteFrequencyData(freqData);
        for (var i = 0; i < bars; i++) {
          var start = i * sliceSize;
          var end = Math.min(start + sliceSize, usable);
          var sum = 0;
          for (var j = start; j < end; j++) sum += freqData[j];
          var avg = sum / (end - start || 1);
          // Floor at 0.08 so bars never visually collapse — a flat row reads
          // as "broken", a tiny minimum reads as "idle but live".
          var level = Math.max(0.08, avg / 255);
          var bar = voiceMeterBars[i];
          if (bar) bar.style.transform = 'scaleY(' + level.toFixed(3) + ')';
        }
        voiceRafId = window.requestAnimationFrame(tick);
      }
      voiceRafId = window.requestAnimationFrame(tick);
    }

    function stopVoiceVisualizer() {
      if (voiceRafId) { window.cancelAnimationFrame(voiceRafId); voiceRafId = 0; }
      try { if (voiceAnalyserSource) voiceAnalyserSource.disconnect(); } catch (e) { /* noop */ }
      try { if (voiceAnalyser) voiceAnalyser.disconnect(); } catch (e) { /* noop */ }
      if (voiceAudioCtx) {
        try { voiceAudioCtx.close(); } catch (e) { /* noop */ }
      }
      voiceAnalyser = null; voiceAnalyserSource = null; voiceAudioCtx = null;
      // Reset bars to idle (in case the indicator is shown again later).
      for (var i = 0; i < voiceMeterBars.length; i++) {
        voiceMeterBars[i].style.transform = 'scaleY(0.15)';
      }
    }

    function showVoiceIndicator() {
      if (!voiceHintDismissed()) {
        voiceIndicatorHintEl.style.display = '';
      } else {
        voiceIndicatorHintEl.style.display = 'none';
      }
      voiceElapsedEl.textContent = '0:00';
      voiceIndicatorEl.style.display = '';
      if (voiceElapsedTick) clearInterval(voiceElapsedTick);
      voiceElapsedTick = setInterval(function () {
        voiceElapsedEl.textContent = formatElapsed(Date.now() - voiceStartedAt);
      }, 200);
    }

    function hideVoiceIndicator() {
      voiceIndicatorEl.style.display = 'none';
      voiceIndicatorHintEl.style.display = 'none';
      if (voiceElapsedTick) { clearInterval(voiceElapsedTick); voiceElapsedTick = null; }
    }

    function teardownVoice() {
      if (voiceAutoStop) { clearTimeout(voiceAutoStop); voiceAutoStop = null; }
      stopVoiceVisualizer();
      hideVoiceIndicator();
      if (voiceStream) {
        try { voiceStream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { /* ignore */ }
        voiceStream = null;
      }
      voiceRecorder = null;
    }

    function startVoiceRecording() {
      setVoiceError('');
      navigator.mediaDevices.getUserMedia({ audio: true })
        .then(function (stream) {
          voiceStream = stream;
          voiceChunks = [];
          var mime = pickVoiceMime();
          try {
            voiceRecorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
          } catch (err) {
            teardownVoice();
            setVoiceError('Could not start the recorder. Try a different browser.');
            setVoiceState('idle');
            return;
          }
          voiceRecorder.addEventListener('dataavailable', function (event) {
            if (event.data && event.data.size > 0) voiceChunks.push(event.data);
          });
          voiceRecorder.addEventListener('stop', function () {
            var type = (voiceChunks[0] && voiceChunks[0].type) || mime || 'audio/webm';
            var blob = new Blob(voiceChunks, { type: type });
            var elapsed = Date.now() - voiceStartedAt;
            teardownVoice();
            if (blob.size === 0) {
              setVoiceState('idle');
              return;
            }
            uploadVoice(blob, type, elapsed);
          });
          voiceStartedAt = Date.now();
          voiceRecorder.start();
          setVoiceState('recording');
          // Once the user has reached the recording state, they've seen the
          // hint (if it was going to show). Flip the dismissed flag so the
          // next session goes straight to the meter-only layout.
          showVoiceIndicator();
          if (!voiceHintDismissed()) setVoiceHintDismissed();
          startVoiceVisualizer(stream);
          voiceAutoStop = setTimeout(function () { stopVoiceRecording(); }, MAX_VOICE_MS);
        })
        .catch(function (err) {
          teardownVoice();
          var name = (err && err.name) || '';
          if (name === 'NotAllowedError' || name === 'SecurityError') {
            setVoiceError('Microphone disabled by your browser or this site.');
          } else if (name === 'NotFoundError') {
            setVoiceError('No microphone was found on this device.');
          } else {
            setVoiceError('Could not access the microphone.');
          }
          setVoiceState('idle');
        });
    }

    function stopVoiceRecording() {
      if (!voiceRecorder || voiceRecorder.state === 'inactive') return;
      try { voiceRecorder.stop(); } catch (e) { /* fired by 'stop' listener anyway */ }
    }

    function filenameFor(mime) {
      if (mime.indexOf('audio/mp4') === 0) return 'audio.mp4';
      if (mime.indexOf('audio/webm') === 0) return 'audio.webm';
      if (mime.indexOf('audio/ogg') === 0) return 'audio.ogg';
      return 'audio.bin';
    }

    function uploadVoice(blob, mime, elapsedMs) {
      setVoiceState('transcribing');
      var fd = new FormData();
      try {
        fd.append('audio', new File([blob], filenameFor(mime), { type: mime }));
      } catch (e) {
        // Older browsers may lack the File constructor — fall back to the Blob.
        fd.append('audio', blob, filenameFor(mime));
      }
      if (elapsedMs > 0) fd.append('clientDurationMs', String(elapsedMs));

      fetch(apiBase + '/speech-to-text', {
        method: 'POST',
        headers: { 'X-Embed-Token': token },
        body: fd
      }).then(function (res) {
        return res.json().then(function (body) { return { res: res, body: body }; });
      }).then(function (out) {
        var ok = out.res.ok && out.body && out.body.success && out.body.data && out.body.data.text;
        if (!ok) {
          var code = (out.body && out.body.error && out.body.error.code) || 'TRANSCRIPTION_FAILED';
          var msg = formatVoiceError(code, out.body && out.body.error && out.body.error.message);
          setVoiceError(msg);
          setVoiceState('idle');
          return;
        }
        var existing = input.value || '';
        input.value = existing ? (existing.replace(/\\s+$/, '') + ' ' + out.body.data.text) : out.body.data.text;
        if (input.__swResize) input.__swResize();
        input.focus();
        setVoiceState('idle');
      }).catch(function () {
        setVoiceError('Could not reach the transcription service.');
        setVoiceState('idle');
      });
    }

    function formatVoiceError(code, fallback) {
      if (code === 'VOICE_DISABLED') return 'Voice input is currently disabled for this chat.';
      if (code === 'NO_AUDIO_PROVIDER') return 'Voice input is not available right now.';
      if (code === 'AUDIO_TOO_LARGE') return 'That recording is too long. Please record a shorter clip.';
      if (code === 'AUDIO_INVALID_TYPE') return 'This browser produced an audio format we cannot transcribe.';
      if (code === 'RATE_LIMITED') return 'Too many voice messages in a short time. Try again in a minute.';
      return fallback || 'Could not transcribe the recording.';
    }

    if (cfg.voiceInputEnabled && isSecureForMic() && micSupported()) {
      micBtn.style.display = '';
      micBtn.addEventListener('click', function () {
        if (voiceState === 'idle') startVoiceRecording();
        else if (voiceState === 'recording') stopVoiceRecording();
      });
    }

    // ── Image / PDF attachments ───────────────────────────────────────
    // Mirrors the picker contract from
    // components/admin/orchestration/chat/attachment-picker-button.tsx
    // but in shadow-DOM vanilla JS. Tracks an in-memory array of
    // ChatAttachment entries, renders a chip strip on add, clears on
    // send. Per-attachment and per-turn size caps mirror the server.
    var MAX_PER_BYTES_BASE64 = 7500000;
    var MAX_COMBINED_BYTES_BASE64 = 37500000;
    var MAX_ATTACHMENTS = 10;
    var pendingAttachments = []; // [{ id, attachment, file }]

    function refreshAttachStrip() {
      if (!attachStrip || !attachBadge) return;
      if (pendingAttachments.length === 0) {
        attachStrip.style.display = 'none';
        attachStrip.innerHTML = '';
        attachBadge.style.display = 'none';
      } else {
        attachStrip.style.display = '';
        attachStrip.innerHTML = '';
        for (var i = 0; i < pendingAttachments.length; i++) {
          (function (entry) {
            var chip = document.createElement('span');
            chip.className = 'attach-chip';
            var nameEl = document.createElement('span');
            nameEl.className = 'name';
            nameEl.textContent = entry.attachment.name;
            chip.appendChild(nameEl);
            var remove = document.createElement('button');
            remove.type = 'button';
            remove.setAttribute('aria-label', 'Remove ' + entry.attachment.name);
            remove.textContent = '\\u00d7';
            remove.addEventListener('click', function () {
              for (var j = 0; j < pendingAttachments.length; j++) {
                if (pendingAttachments[j].id === entry.id) {
                  pendingAttachments.splice(j, 1);
                  break;
                }
              }
              refreshAttachStrip();
            });
            chip.appendChild(remove);
            attachStrip.appendChild(chip);
          })(pendingAttachments[i]);
        }
        attachBadge.style.display = '';
        attachBadge.textContent = String(pendingAttachments.length);
      }
    }

    function readFileBase64(file) {
      return new Promise(function (resolve, reject) {
        var reader = new FileReader();
        reader.onerror = function () { reject(reader.error || new Error('read failed')); };
        reader.onload = function () {
          var result = reader.result || '';
          var idx = String(result).indexOf(',');
          resolve(idx >= 0 ? String(result).slice(idx + 1) : String(result));
        };
        reader.readAsDataURL(file);
      });
    }

    function handleAttachFiles(files) {
      var arr = Array.prototype.slice.call(files);
      if (arr.length === 0) return;
      if (pendingAttachments.length + arr.length > MAX_ATTACHMENTS) {
        showAttachError('You can attach at most ' + MAX_ATTACHMENTS + ' files per message.');
        return;
      }
      // Build the allowed list from the per-toggle state so a user with
      // only documentInputEnabled can't upload images, and vice versa.
      // Mirrors the admin picker's acceptMime derivation.
      var allowed = [];
      if (cfg.imageInputEnabled) {
        allowed.push('image/jpeg', 'image/png', 'image/gif', 'image/webp');
      }
      if (cfg.documentInputEnabled) allowed.push('application/pdf');
      var combinedSize = 0;
      for (var p = 0; p < pendingAttachments.length; p++) {
        combinedSize += pendingAttachments[p].attachment.data.length;
      }
      var processed = 0;
      function done() {
        processed++;
        if (processed === arr.length) refreshAttachStrip();
      }
      for (var i = 0; i < arr.length; i++) {
        (function (file) {
          if (allowed.indexOf(file.type) < 0) {
            showAttachError(file.name + ': unsupported file type "' + file.type + '".');
            done();
            return;
          }
          readFileBase64(file).then(function (base64) {
            if (!base64) { showAttachError(file.name + ': file is empty.'); done(); return; }
            if (base64.length > MAX_PER_BYTES_BASE64) {
              showAttachError(file.name + ': exceeds the per-attachment 5 MB limit.');
              done();
              return;
            }
            if (combinedSize + base64.length > MAX_COMBINED_BYTES_BASE64) {
              showAttachError('Combined attachment size exceeds the 25 MB per-turn limit.');
              done();
              return;
            }
            combinedSize += base64.length;
            pendingAttachments.push({
              id: 'att-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
              attachment: { name: file.name, mediaType: file.type, data: base64 },
              file: file,
            });
            done();
          }).catch(function (err) {
            showAttachError(file.name + ': ' + (err && err.message ? err.message : 'failed to read.'));
            done();
          });
        })(arr[i]);
      }
    }

    function showAttachError(msg) {
      if (!voiceErrEl) return;
      voiceErrEl.textContent = msg;
      voiceErrEl.style.display = '';
      setTimeout(function () {
        // Only clear if the message is still ours — a voice error may
        // have overwritten it in the meantime.
        if (voiceErrEl.textContent === msg) {
          voiceErrEl.textContent = '';
          voiceErrEl.style.display = 'none';
        }
      }, 5000);
    }

    if (attachBtn && attachInput && (cfg.imageInputEnabled || cfg.documentInputEnabled)) {
      var acceptMime = [];
      if (cfg.imageInputEnabled) {
        acceptMime.push('image/jpeg', 'image/png', 'image/gif', 'image/webp');
      }
      if (cfg.documentInputEnabled) acceptMime.push('application/pdf');
      attachInput.setAttribute('accept', acceptMime.join(','));
      // Set the button's aria-label to reflect what the picker actually
      // accepts — paperclip with no descriptor would be ambiguous.
      var attachLabel =
        cfg.imageInputEnabled && cfg.documentInputEnabled
          ? 'Attach an image or PDF'
          : cfg.imageInputEnabled
            ? 'Attach an image'
            : 'Attach a PDF';
      attachBtn.setAttribute('aria-label', attachLabel);
      // capture="environment" prompts iOS/Android to offer the camera
      // alongside the photo library. Desktop browsers ignore it. The
      // attribute is set unconditionally; it's a hint, not a constraint.
      attachInput.setAttribute('capture', 'environment');
      attachBtn.style.display = '';
      attachBtn.addEventListener('click', function () {
        if (sending) return;
        attachInput.click();
      });
      attachInput.addEventListener('change', function (e) {
        if (e.target.files && e.target.files.length > 0) {
          handleAttachFiles(e.target.files);
        }
        // Reset so the same file can be picked again next time.
        e.target.value = '';
      });
    }

    // Forget the conversation and clear its transcript, so what the visitor
    // sees matches what the server holds: a fresh conversation with no history.
    function clearConversation() {
      // Tear down any in-flight approval cards (aborts their polling
      // and submit fetches). Detaching the bubble div via innerHTML='' below
      // doesn't cancel network — closures hold the fetch references.
      for (var t = 0; t < cardTeardowns.length; t++) {
        try { cardTeardowns[t](); } catch (e) { /* best-effort */ }
      }
      cardTeardowns = [];
      conversationId = null;
      messagesEl.innerHTML = '';
    }

    newChatBtn.addEventListener('click', function() {
      if (activeAbort) { activeAbort.abort(); activeAbort = null; }
      clearConversation();
      statusEl.style.display = 'none';
      statusEl.textContent = '';
      input.value = '';
      if (input.__swResize) input.__swResize();
      sending = false;
      sendBtn.disabled = false;
      input.focus();
      renderStarters();
    });

    function addMsg(role, content) {
      // Hide starters once any message exists.
      startersEl.style.display = 'none';
      var div = document.createElement('div');
      div.className = 'msg ' + role;
      var span = document.createElement('span');
      // User messages stay as plain text — they're the user's own input
      // echoed back, no markdown interpretation. Assistant streams go
      // through renderMarkdownInto via setAssistantText below.
      if (role === 'assistant') {
        setAssistantText(span, content || '');
      } else {
        span.textContent = content;
      }
      div.appendChild(span);
      messagesEl.appendChild(div);
      messagesEl.scrollTop = messagesEl.scrollHeight;
      return span;
    }

    // A note the server sends about the conversation as a whole: a
    // \`warning\` event. Only the privacy layer's confidential-content note
    // (§130, \`confidential_*\`) is shown here; the others (an agent's budget,
    // say) are for operators, not a site's visitors. Plain text, never markup.
    function isVisitorNotice(data) {
      return (
        !!data &&
        typeof data.message === 'string' &&
        typeof data.code === 'string' &&
        data.code.indexOf('confidential_') === 0
      );
    }
    function addNotice(text) {
      var div = document.createElement('div');
      div.className = 'notice';
      div.setAttribute('role', 'note');
      div.textContent = text;
      messagesEl.appendChild(div);
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }

    // Re-renders an assistant span as markdown. Safe against XSS: every
    // node is built via document.createElement + textContent / appendChild;
    // raw HTML in the source text becomes an inert text node, not a real
    // element. Called on every streaming delta and again after citations
    // arrive (renderCitations re-runs this then walks the DOM to swap
    // [N] markers in text nodes for cite-marker chips).
    function setAssistantText(span, text) {
      span.textContent = '';
      renderMarkdownInto(span, text || '');
    }

    // Minimal markdown → DOM renderer. Supports the formatting the LLM
    // actually emits in chat: bold/italic/code spans, fenced and inline
    // code, ATX headings, bullet/ordered lists, paragraphs, blockquotes
    // and links. Anything more exotic (tables, footnotes, html blocks)
    // falls through as literal text — that's the trade for not pulling
    // a full parser into the embed bundle.
    function renderMarkdownInto(parent, text) {
      // Normalise line endings so block detection is deterministic.
      var src = String(text).replace(/\\r\\n?/g, '\\n');
      var lines = src.split('\\n');
      var i = 0;
      while (i < lines.length) {
        var line = lines[i];
        // Skip blank-line separators between blocks.
        if (/^\\s*$/.test(line)) { i++; continue; }

        // Fenced code block: \`\`\`lang? ... \`\`\`
        var fence = line.match(/^\\s*\`\`\`(.*)$/);
        if (fence) {
          var buf = [];
          i++;
          while (i < lines.length && !/^\\s*\`\`\`\\s*$/.test(lines[i])) {
            buf.push(lines[i]);
            i++;
          }
          if (i < lines.length) i++; // consume closing fence
          var pre = document.createElement('pre');
          var codeEl = document.createElement('code');
          codeEl.textContent = buf.join('\\n');
          pre.appendChild(codeEl);
          parent.appendChild(pre);
          continue;
        }

        // ATX heading: # … ###### (1–6 leading hashes + space).
        var hMatch = line.match(/^(#{1,6})\\s+(.*)$/);
        if (hMatch) {
          var lvl = hMatch[1].length;
          var h = document.createElement('h' + lvl);
          renderInlineInto(h, hMatch[2]);
          parent.appendChild(h);
          i++;
          continue;
        }

        // Blockquote: > … (one or more consecutive lines).
        if (/^>\\s?/.test(line)) {
          var qbuf = [];
          while (i < lines.length && /^>\\s?/.test(lines[i])) {
            qbuf.push(lines[i].replace(/^>\\s?/, ''));
            i++;
          }
          var bq = document.createElement('blockquote');
          renderMarkdownInto(bq, qbuf.join('\\n'));
          parent.appendChild(bq);
          continue;
        }

        // Unordered list: -, *, or + followed by a space.
        if (/^\\s*[-*+]\\s+/.test(line)) {
          var ul = document.createElement('ul');
          while (i < lines.length && /^\\s*[-*+]\\s+/.test(lines[i])) {
            var liU = document.createElement('li');
            renderInlineInto(liU, lines[i].replace(/^\\s*[-*+]\\s+/, ''));
            ul.appendChild(liU);
            i++;
          }
          parent.appendChild(ul);
          continue;
        }

        // Ordered list: digit(s) then a dot/paren and a space.
        if (/^\\s*\\d+[.)]\\s+/.test(line)) {
          var ol = document.createElement('ol');
          while (i < lines.length && /^\\s*\\d+[.)]\\s+/.test(lines[i])) {
            var liO = document.createElement('li');
            renderInlineInto(liO, lines[i].replace(/^\\s*\\d+[.)]\\s+/, ''));
            ol.appendChild(liO);
            i++;
          }
          parent.appendChild(ol);
          continue;
        }

        // Paragraph: consecutive non-blank, non-block lines joined with
        // an explicit <br> for in-paragraph newlines (matches the LLM's
        // typical intent — single newlines are visible line breaks).
        var pbuf = [line];
        i++;
        while (i < lines.length && !/^\\s*$/.test(lines[i]) && !isBlockStart(lines[i])) {
          pbuf.push(lines[i]);
          i++;
        }
        var p = document.createElement('p');
        for (var pi = 0; pi < pbuf.length; pi++) {
          if (pi > 0) p.appendChild(document.createElement('br'));
          renderInlineInto(p, pbuf[pi]);
        }
        parent.appendChild(p);
      }
    }

    function isBlockStart(line) {
      return /^\\s*$/.test(line)
        || /^(#{1,6})\\s+/.test(line)
        || /^\\s*[-*+]\\s+/.test(line)
        || /^\\s*\\d+[.)]\\s+/.test(line)
        || /^>\\s?/.test(line)
        || /^\\s*\`\`\`/.test(line);
    }

    // Renders inline markdown — bold (**…**), italic (*…* or _…_),
    // inline code (\`…\`) and links ([text](url)) — into a parent
    // element. Citation markers [N] are left as literal text nodes so
    // substituteCitationMarkers can swap them after the fact.
    function renderInlineInto(parent, text) {
      // Order matters: code spans are matched first so their contents
      // are treated literally and don't get re-parsed for bold/italic.
      var pattern = /(\`[^\`\\n]+\`)|(\\*\\*[^*\\n]+\\*\\*)|(__[^_\\n]+__)|(\\*[^*\\n]+\\*)|(_[^_\\n]+_)|(\\[([^\\]\\n]+)\\]\\(([^)\\s]+)\\))/g;
      var lastIndex = 0;
      var match;
      while ((match = pattern.exec(text)) !== null) {
        if (match.index > lastIndex) {
          parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
        }
        if (match[1]) {
          var c = document.createElement('code');
          c.textContent = match[1].slice(1, -1);
          parent.appendChild(c);
        } else if (match[2]) {
          var s = document.createElement('strong');
          s.textContent = match[2].slice(2, -2);
          parent.appendChild(s);
        } else if (match[3]) {
          var s2 = document.createElement('strong');
          s2.textContent = match[3].slice(2, -2);
          parent.appendChild(s2);
        } else if (match[4]) {
          var e = document.createElement('em');
          e.textContent = match[4].slice(1, -1);
          parent.appendChild(e);
        } else if (match[5]) {
          var e2 = document.createElement('em');
          e2.textContent = match[5].slice(1, -1);
          parent.appendChild(e2);
        } else if (match[6]) {
          // Link [text](url). Sanitise the URL — only http/https/mailto
          // are allowed through; other schemes (javascript:, data:) get
          // rendered as plain text so the bubble can't open an exec
          // vector even with a maliciously crafted upstream document.
          var label = match[7];
          var url = match[8];
          if (/^(https?:|mailto:)/i.test(url)) {
            var a = document.createElement('a');
            a.href = url;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.textContent = label;
            parent.appendChild(a);
          } else {
            parent.appendChild(document.createTextNode(match[6]));
          }
        }
        lastIndex = pattern.lastIndex;
      }
      if (lastIndex < text.length) {
        parent.appendChild(document.createTextNode(text.slice(lastIndex)));
      }
    }

    // Walks every text node under \`root\` and replaces [N] runs with
    // cite-marker chips. Called after renderMarkdownInto so the markers
    // can sit inside formatted spans (e.g. inside **bold** or a list
    // item) without breaking the markdown structure.
    function substituteCitationMarkers(root, validMarkers) {
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
      var nodes = [];
      var n;
      while ((n = walker.nextNode())) nodes.push(n);
      for (var i = 0; i < nodes.length; i++) {
        var node = nodes[i];
        if (!/\\[\\d+\\]/.test(node.nodeValue)) continue;
        var parts = node.nodeValue.split(/(\\[\\d+\\])/g);
        var frag = document.createDocumentFragment();
        for (var p = 0; p < parts.length; p++) {
          var m = parts[p].match(/^\\[(\\d+)\\]$/);
          if (m) {
            frag.appendChild(buildCiteMarker(parseInt(m[1], 10), !!validMarkers[parseInt(m[1], 10)]));
          } else if (parts[p]) {
            frag.appendChild(document.createTextNode(parts[p]));
          }
        }
        node.parentNode.replaceChild(frag, node);
      }
    }

    function buildCiteMarker(n, isValid) {
      // Use <button> for valid markers so they're focusable and tappable;
      // hallucinated markers stay as <span> (non-interactive — there's
      // nothing to navigate to) but get an aria-label for screen readers.
      var sup;
      if (isValid) {
        sup = document.createElement('button');
        sup.type = 'button';
        sup.setAttribute('aria-label', 'Source ' + n);
        sup.title = 'Source ' + n;
        (function (markerN) {
          sup.addEventListener('click', function () {
            var msg = sup.closest('.msg');
            if (!msg) return;
            var target = msg.querySelector('[data-cite-id="' + markerN + '"]');
            if (target && typeof target.scrollIntoView === 'function') {
              target.scrollIntoView({ block: 'nearest' });
            }
          });
        })(n);
      } else {
        sup = document.createElement('span');
        sup.setAttribute('aria-label', 'Unmatched citation marker ' + n);
        sup.title = 'Marker [' + n + '] has no matching citation';
      }
      sup.className = 'cite-marker' + (isValid ? '' : ' cite-bad');
      sup.textContent = String(n);
      return sup;
    }

    // Re-renders an assistant bubble with [N] markers replaced by superscript
    // nodes and appends a sources panel below the bubble. Uses createElement
    // + textContent throughout so model output cannot inject HTML.
    function renderCitations(span, fullText, citations) {
      // Defensive early-return: empty envelopes should not happen (the
      // server only emits the citations event when length > 0) but if one
      // arrives we must not falsely flag every [N] in fullText as
      // hallucinated.
      if (!citations || citations.length === 0) return;
      var validMarkers = {};
      for (var i = 0; i < citations.length; i++) {
        validMarkers[citations[i].marker] = true;
      }
      // Re-render the markdown so formatting survives the citation pass,
      // then walk text nodes to swap [N] runs for cite-marker chips.
      span.textContent = '';
      renderMarkdownInto(span, fullText);
      substituteCitationMarkers(span, validMarkers);

      var msgDiv = span.parentElement;
      if (!msgDiv) return;
      var existing = msgDiv.querySelector('.citations-panel');
      if (existing) existing.remove();

      var panel = document.createElement('div');
      panel.className = 'citations-panel';
      var heading = document.createElement('div');
      heading.className = 'citations-heading';
      heading.textContent = 'Sources (' + citations.length + ')';
      panel.appendChild(heading);
      var list = document.createElement('ol');
      list.className = 'citations-list';
      for (var c = 0; c < citations.length; c++) {
        var cite = citations[c];
        var li = document.createElement('li');
        li.setAttribute('data-cite-id', String(cite.marker));
        var marker = document.createElement('span');
        marker.className = 'cite-marker';
        marker.textContent = String(cite.marker);
        li.appendChild(marker);
        var name = document.createElement('span');
        name.className = 'cite-name';
        name.textContent = ' ' + (cite.documentName || cite.patternName || 'Untitled source');
        li.appendChild(name);
        if (cite.section) {
          var section = document.createElement('span');
          section.className = 'cite-section';
          section.textContent = ' \\u00B7 ' + cite.section;
          li.appendChild(section);
        }
        if (cite.excerpt) {
          var excerpt = document.createElement('div');
          excerpt.className = 'cite-excerpt';
          excerpt.textContent = cite.excerpt;
          li.appendChild(excerpt);
        }
        list.appendChild(li);
      }
      panel.appendChild(list);
      msgDiv.appendChild(panel);
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }

    // Renders an Approve / Reject card on a synthetic assistant bubble
    // and drives the full state machine: idle → submitting → waiting →
    // completed / failed / expired. Uses createElement + textContent
    // throughout (no innerHTML); inherits the per-agent theme via the
    // host CSS custom properties (--sw-primary, --sw-surface, etc).
    function renderApprovalCard(pa) {
      if (!pa || !pa.executionId || !pa.approveToken || !pa.rejectToken) return;
      // Mount on a brand-new assistant bubble so the card sits below
      // any preceding assistant text, mirroring the admin surface and
      // the streaming-handler's persisted shape.
      var span = addMsg('assistant', '');
      var bubble = span.parentElement;
      if (!bubble) return;
      span.remove(); // empty span — the card is the visible content

      var card = document.createElement('div');
      card.className = 'approval-card';
      var title = document.createElement('div');
      title.className = 'approval-title';
      title.textContent = 'Action requires your approval';
      card.appendChild(title);
      var promptEl = document.createElement('div');
      promptEl.className = 'approval-prompt';
      promptEl.textContent = pa.prompt || 'Please confirm.';
      card.appendChild(promptEl);

      var actions = document.createElement('div');
      actions.className = 'approval-actions';
      var approveBtn = document.createElement('button');
      approveBtn.type = 'button';
      approveBtn.className = 'approve';
      approveBtn.textContent = 'Approve';
      approveBtn.setAttribute('aria-label', 'Approve action');
      var rejectBtn = document.createElement('button');
      rejectBtn.type = 'button';
      rejectBtn.className = 'reject';
      rejectBtn.textContent = 'Reject';
      rejectBtn.setAttribute('aria-label', 'Reject action');
      actions.appendChild(approveBtn);
      actions.appendChild(rejectBtn);
      card.appendChild(actions);

      var status = document.createElement('div');
      status.className = 'approval-status';
      status.style.display = 'none';
      card.appendChild(status);

      bubble.appendChild(card);
      messagesEl.scrollTop = messagesEl.scrollHeight;

      var POLL_BASE_MS = 2000;
      var POLL_MAX_MS = 5000;
      var POLL_BUDGET_MS = 5 * 60 * 1000;
      var settled = false;
      var cardController = new AbortController();
      cardTeardowns.push(function () {
        settled = true;
        try { cardController.abort(); } catch (e) { /* noop */ }
      });

      function setStatus(text) {
        status.style.display = '';
        status.textContent = text;
      }

      function disableActions() {
        approveBtn.disabled = true;
        rejectBtn.disabled = true;
      }

      function pollExecution(action) {
        var startedAt = Date.now();
        var attempt = 0;

        function tick() {
          if (settled) return;
          if (Date.now() - startedAt > POLL_BUDGET_MS) {
            setStatus(
              'This is taking longer than expected. The workflow may still complete\\u2014ask the agent to check.'
            );
            settled = true;
            return;
          }
          var statusUrl =
            originBase +
            '/api/v1/orchestration/approvals/' +
            encodeURIComponent(pa.executionId) +
            '/status?token=' +
            encodeURIComponent(pa.approveToken);
          fetch(statusUrl, { method: 'GET', signal: cardController.signal })
            .then(function (res) {
              if (!res.ok) throw new Error('status ' + res.status);
              return res.json();
            })
            .then(function (json) {
              var data = (json && json.data) || {};
              if (data.status === 'completed') {
                settled = true;
                var output = extractFinalOutput(data.executionTrace);
                var rendered = safeStringify(output);
                var followup =
                  rendered.length > 0
                    ? 'Workflow approved. Result: ' + rendered
                    : 'Workflow approved successfully.';
                setStatus('Approved \\u2014 workflow completed.');
                sendFollowupWhenIdle(followup);
                return;
              }
              if (data.status === 'cancelled' || data.status === 'failed') {
                settled = true;
                var reason = data.errorMessage || 'Workflow ended';
                var followup2 =
                  action === 'reject'
                    ? 'Workflow rejected: ' + reason
                    : 'Workflow failed: ' + reason;
                setStatus(action === 'reject' ? 'Rejected.' : 'Failed: ' + reason);
                sendFollowupWhenIdle(followup2);
                return;
              }
              attempt += 1;
              var delay = Math.min(POLL_BASE_MS * Math.pow(1.5, attempt - 1), POLL_MAX_MS);
              setTimeout(tick, delay);
            })
            .catch(function (err) {
              if (err && err.name === 'AbortError') return;
              // Transient — retry until the budget expires.
              attempt += 1;
              var delay2 = Math.min(POLL_BASE_MS * Math.pow(1.5, attempt - 1), POLL_MAX_MS);
              setTimeout(tick, delay2);
            });
        }

        tick();
      }

      function submit(action, body) {
        disableActions();
        setStatus('Submitting ' + (action === 'approve' ? 'approval' : 'rejection') + '\\u2026');
        var url =
          originBase +
          '/api/v1/orchestration/approvals/' +
          encodeURIComponent(pa.executionId) +
          '/' +
          action +
          '/embed?token=' +
          encodeURIComponent(action === 'approve' ? pa.approveToken : pa.rejectToken);
        fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body || {}),
          signal: cardController.signal,
        })
          .then(function (res) {
            if (!res.ok) {
              return res.json().then(
                function (j) {
                  throw new Error((j && j.error && j.error.message) || 'Request failed');
                },
                function () {
                  throw new Error('Request failed (' + res.status + ')');
                }
              );
            }
            setStatus('Waiting for the workflow to finish\\u2026');
            pollExecution(action);
          })
          .catch(function (err) {
            if (err && err.name === 'AbortError') return;
            settled = true;
            setStatus('Failed: ' + (err && err.message ? err.message : 'Unknown error'));
          });
      }

      approveBtn.addEventListener('click', function () {
        submit('approve', {});
      });

      rejectBtn.addEventListener('click', function () {
        // Reject requires a reason — render a small inline textarea + confirm.
        if (rejectBtn.dataset.confirming === '1') return;
        rejectBtn.dataset.confirming = '1';
        var reasonField = document.createElement('textarea');
        reasonField.className = 'approval-reason';
        reasonField.placeholder = 'Reason for rejecting';
        reasonField.rows = 2;
        var confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = 'reject';
        confirmBtn.textContent = 'Confirm reject';
        confirmBtn.disabled = true;
        reasonField.addEventListener('input', function () {
          confirmBtn.disabled = !reasonField.value.trim();
        });
        var confirmSubmitted = false;
        confirmBtn.addEventListener('click', function () {
          if (confirmSubmitted) return;
          confirmSubmitted = true;
          confirmBtn.disabled = true;
          reasonField.disabled = true;
          submit('reject', { reason: reasonField.value.trim() });
        });
        actions.appendChild(reasonField);
        actions.appendChild(confirmBtn);
        rejectBtn.disabled = true;
      });
    }

    // Send the synthesised follow-up only when no other chat turn is
    // mid-flight. Without this guard, send() silently drops the message
    // (its first line is "if (sending) return") and the LLM never gets
    // the workflow output. Also preserves any text the user typed into
    // the input while the workflow was running — send() clears
    // input.value synchronously, so we restore it after.
    function sendFollowupWhenIdle(text) {
      if (sending) {
        setTimeout(function () {
          sendFollowupWhenIdle(text);
        }, 500);
        return;
      }
      var preserved = input.value;
      input.value = text;
      send();
      if (preserved) {
        input.value = preserved;
        if (input.__swResize) input.__swResize();
      }
    }

    function extractFinalOutput(trace) {
      if (!Array.isArray(trace) || trace.length === 0) return null;
      for (var i = trace.length - 1; i >= 0; i--) {
        var entry = trace[i];
        if (entry && typeof entry === 'object' && entry.status === 'completed') {
          return entry.output != null ? entry.output : null;
        }
      }
      return null;
    }

    function safeStringify(value) {
      if (value === null || value === undefined) return '';
      var raw;
      if (typeof value === 'string') {
        raw = value;
      } else {
        try {
          raw = JSON.stringify(value);
        } catch (e) {
          raw = '[unserializable]';
        }
      }
      // Cap the rendered output so a workflow that returns a huge
      // payload (entire dataset, large file blob) doesn't blow past
      // the LLM context window on the follow-up turn.
      var MAX_CHARS = 8000;
      if (raw.length <= MAX_CHARS) return raw;
      return raw.slice(0, MAX_CHARS) + '\\u2026 [truncated; ' + raw.length + ' chars total]';
    }

    function parseSseBlocks(buffer) {
      var blocks = buffer.split('\\n\\n');
      var remaining = blocks.pop() || '';
      var events = [];
      for (var b = 0; b < blocks.length; b++) {
        var block = blocks[b];
        if (!block.trim()) continue;
        var lines = block.split('\\n');
        var eventType = null;
        var dataLines = [];
        for (var i = 0; i < lines.length; i++) {
          var line = lines[i];
          if (line.charAt(0) === ':') continue;
          if (line.indexOf('event:') === 0) {
            eventType = line.slice(6).trim();
          } else if (line.indexOf('data:') === 0) {
            dataLines.push(line.slice(5).trim());
          }
        }
        if (!eventType || dataLines.length === 0) continue;
        try {
          var data = JSON.parse(dataLines.join('\\n'));
          events.push({ type: eventType, data: data });
        } catch(e) {}
      }
      return { events: events, remaining: remaining };
    }

    function endStream() {
      sending = false;
      sendBtn.disabled = false;
      activeAbort = null;
      statusEl.style.display = 'none';
      statusEl.textContent = '';
      // Restore focus to the input so the user can type the next
      // message without clicking back in. Clicking the send button
      // moves focus to the button; this returns it to the input.
      // Enter-key submissions already keep focus on the input, so
      // calling focus() here is a no-op in that path.
      input.focus();
    }

    function send() {
      var msg = input.value.trim();
      // Allow empty text when attachments are present — vision turns
      // routinely just ask "what does this show?" with no text body.
      if ((!msg && pendingAttachments.length === 0) || sending) return;
      sending = true;
      sendBtn.disabled = true;
      input.value = '';
      if (input.__swResize) input.__swResize();
      addMsg('user', msg || (pendingAttachments.length > 0 ? '[' + pendingAttachments.length + ' attachment(s)]' : ''));
      var assistantSpan = addMsg('assistant', '\\u2026');

      var controller = new AbortController();
      activeAbort = controller;

      var requestBody = { message: msg, conversationId: conversationId || undefined };
      // Kept so a turn the server refuses as conversation_not_found can be
      // handed back to the visitor whole, attachments included.
      var sentAttachments = pendingAttachments;
      if (pendingAttachments.length > 0) {
        var attList = [];
        for (var ai = 0; ai < pendingAttachments.length; ai++) {
          attList.push(pendingAttachments[ai].attachment);
        }
        requestBody.attachments = attList;
        // Clear the pending list immediately so a retry doesn't double-
        // send. The strip refreshes after the network completes regardless
        // of outcome.
        pendingAttachments = [];
        refreshAttachStrip();
      }

      fetch(apiBase + '/chat/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Embed-Token': token },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      }).then(function(res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        var reader = res.body.getReader();
        var decoder = new TextDecoder();
        var buffer = '';
        var fullText = '';

        function read() {
          reader.read().then(function(result) {
            if (result.done) { endStream(); return; }
            buffer += decoder.decode(result.value, { stream: true });
            var parsed = parseSseBlocks(buffer);
            buffer = parsed.remaining;
            for (var i = 0; i < parsed.events.length; i++) {
              var evt = parsed.events[i];
              if (evt.type === 'start') {
                conversationId = evt.data.conversationId;
                fullText = '';
                assistantSpan.textContent = '';
              } else if (evt.type === 'content' && typeof evt.data.delta === 'string') {
                fullText += evt.data.delta;
                setAssistantText(assistantSpan, fullText);
                messagesEl.scrollTop = messagesEl.scrollHeight;
                statusEl.style.display = 'none';
              } else if (evt.type === 'content_reset') {
                fullText = '';
                assistantSpan.textContent = '';
              } else if (evt.type === 'status' && typeof evt.data.message === 'string') {
                statusEl.textContent = evt.data.message;
                statusEl.style.display = '';
              } else if (evt.type === 'citations' && Array.isArray(evt.data.citations)) {
                renderCitations(assistantSpan, fullText, evt.data.citations);
              } else if (evt.type === 'approval_required' && evt.data.pendingApproval) {
                renderApprovalCard(evt.data.pendingApproval);
              } else if (evt.type === 'warning' && isVisitorNotice(evt.data)) {
                addNotice(evt.data.message);
              } else if (evt.type === 'error') {
                if (evt.data && evt.data.code === 'conversation_not_found') {
                  // The visitor id includes the client IP (#705, t-765), so a
                  // visitor whose address changed no longer owns this
                  // conversation. Start afresh, as New chat does, so the next
                  // message opens a new conversation and the visitor does not
                  // see a history the agent no longer has; and hand the turn
                  // back, text and attachments, so nothing they sent is lost.
                  clearConversation();
                  if (!input.value && msg) {
                    input.value = msg;
                    if (input.__swResize) input.__swResize();
                  }
                  if (pendingAttachments.length === 0 && sentAttachments.length > 0) {
                    pendingAttachments = sentAttachments;
                    refreshAttachStrip();
                  }
                  addMsg(
                    'assistant',
                    'Your earlier conversation could not be continued, so a new one has started. Press Send to send your message again.'
                  );
                  endStream();
                  return;
                } else if (
                  evt.data &&
                  evt.data.code === 'ATTACHMENT_UNREADABLE' &&
                  typeof evt.data.message === 'string'
                ) {
                  // A file could not be checked for personal details, so the
                  // turn ended before anything was saved or sent (§129
                  // t-1259). Show the server's sentence, which names the
                  // visitor's own file, as text; and hand the turn back, text
                  // and attachments, so the visitor can remove the file it
                  // names and send the rest.
                  assistantSpan.textContent = evt.data.message;
                  if (!input.value && msg) {
                    input.value = msg;
                    if (input.__swResize) input.__swResize();
                  }
                  if (pendingAttachments.length === 0 && sentAttachments.length > 0) {
                    pendingAttachments = sentAttachments;
                    refreshAttachStrip();
                  }
                } else if (fullText) {
                  setAssistantText(assistantSpan, fullText);
                } else {
                  assistantSpan.textContent = 'Something went wrong.';
                }
                // Drop any citations panel that may have been appended
                // earlier in the stream — keeping it next to a generic
                // error bubble would mislead the user.
                var bubbleDiv = assistantSpan.parentElement;
                var orphanPanel = bubbleDiv && bubbleDiv.querySelector('.citations-panel');
                if (orphanPanel) orphanPanel.remove();
                endStream();
                return;
              } else if (evt.type === 'done') {
                endStream();
                return;
              }
            }
            read();
          }).catch(function(err) {
            if (err && err.name === 'AbortError') return;
            if (fullText) {
              setAssistantText(assistantSpan, fullText);
            } else {
              assistantSpan.textContent = 'Connection lost.';
            }
            endStream();
          });
        }
        read();
      }).catch(function(err) {
        if (err && err.name === 'AbortError') return;
        assistantSpan.textContent = 'Failed to connect.';
        endStream();
      });
    }

    sendBtn.addEventListener('click', send);

    // Auto-grow the textarea up to the CSS max-height. Reset to 'auto'
    // first so the box shrinks back when the user deletes lines. Called
    // on user input AND any time the script writes to input.value
    // programmatically (voice transcript, send-clear, focus-restore).
    function resizeInput() {
      input.style.height = 'auto';
      input.style.height = input.scrollHeight + 'px';
    }
    input.addEventListener('input', resizeInput);
    // Expose so other code paths (e.g. clearing on send, voice append)
    // can trigger the same logic without duplicating it.
    input.__swResize = resizeInput;

    input.addEventListener('keydown', function(e) {
      // Shift+Enter inserts a newline (the textarea's default
      // behaviour); bare Enter sends. Skip during IME composition so
      // Japanese/Chinese input confirmations don't fire send.
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        send();
      }
    });
  }
})();
`;

  return new Response(js, {
    headers: {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
      // Allow embedding from any origin
      'Access-Control-Allow-Origin': '*',
    },
  });
}
