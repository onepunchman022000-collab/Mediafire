(function () {
  const STORAGE_KEY = 'mf_store_chat_history_v1';
  const MAX_STORED_MESSAGES = 30;
  const MAX_SEND_MESSAGES = 12;
  const MAX_INPUT_CHARS = 1200;

  if (document.getElementById('ai-chat-root')) return;

  const contextModId = String(document.body.getAttribute('data-context-mod-id') || '').trim();
  const contextModTitle = String(document.body.getAttribute('data-context-mod-title') || '').trim();

  let messages = loadHistory();
  let isOpen = false;
  let isSending = false;
  let lastFailedText = '';

  function loadHistory() {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
        .slice(-MAX_STORED_MESSAGES)
        .map((m) => ({
          role: m.role,
          content: m.content.slice(0, 4000),
          createdAt: typeof m.createdAt === 'string' ? m.createdAt : new Date().toISOString(),
        }));
    } catch {
      return [];
    }
  }

  function saveHistory() {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(messages.slice(-MAX_STORED_MESSAGES)));
    } catch {
      // Ignore storage quota or private browsing errors
    }
  }

  function showLocalToast(text) {
    const existingToast = document.getElementById('toast');
    if (existingToast) {
      existingToast.textContent = text;
      existingToast.classList.add('is-visible');
      window.clearTimeout(existingToast._chatTimer);
      existingToast._chatTimer = window.setTimeout(() => {
        existingToast.classList.remove('is-visible');
      }, 2200);
    }
  }

  function createSvgIcon(paths, size) {
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const def of paths) {
      const el = document.createElementNS(svgNS, def.tag);
      for (const [k, v] of Object.entries(def.attrs)) {
        el.setAttribute(k, v);
      }
      svg.appendChild(el);
    }
    return svg;
  }

  function isSafeChatLink(href) {
    if (!href) return false;
    if (/^\/share\/[a-zA-Z0-9_%-]+$/.test(href)) return true;
    try {
      const u = new URL(href);
      return u.protocol === 'https:';
    } catch {
      return false;
    }
  }

  function appendRichLine(container, line) {
    const cleaned = String(line || '').replace(/\*\*(.+?)\*\*/g, '$1');
    const tokenRegex = /(\/share\/[a-zA-Z0-9_%-]+|https:\/\/[^\s<>]+)/g;
    let lastIndex = 0;
    let match;
    while ((match = tokenRegex.exec(cleaned)) !== null) {
      if (match.index > lastIndex) {
        container.appendChild(document.createTextNode(cleaned.slice(lastIndex, match.index)));
      }
      let rawUrl = match[0];
      let trailing = '';
      while (rawUrl.length > 0 && /[.,;:!?)\]]$/.test(rawUrl)) {
        trailing = rawUrl.slice(-1) + trailing;
        rawUrl = rawUrl.slice(0, -1);
      }
      if (isSafeChatLink(rawUrl)) {
        const a = document.createElement('a');
        a.className = 'ai-chat-link';
        a.href = rawUrl;
        if (rawUrl.startsWith('https://')) {
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
        }
        a.textContent = rawUrl.startsWith('/share/') ? 'Open Release' : rawUrl;
        container.appendChild(a);
      } else {
        container.appendChild(document.createTextNode(rawUrl));
      }
      if (trailing) {
        container.appendChild(document.createTextNode(trailing));
      }
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < cleaned.length) {
      container.appendChild(document.createTextNode(cleaned.slice(lastIndex)));
    }
  }

  function buildMessageBody(text) {
    const wrap = document.createElement('div');
    wrap.className = 'ai-msg-text';
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      if (i > 0) wrap.appendChild(document.createElement('br'));
      appendRichLine(wrap, lines[i]);
    }
    return wrap;
  }

  // Build root floating widget
  const root = document.createElement('div');
  root.id = 'ai-chat-root';
  root.className = 'ai-chat-root';

  const backdrop = document.createElement('div');
  backdrop.className = 'ai-chat-backdrop';
  backdrop.hidden = true;

  const panel = document.createElement('section');
  panel.id = 'ai-chat-panel';
  panel.className = 'ai-chat-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'false');
  panel.setAttribute('aria-label', 'Store AI Assistant');
  panel.hidden = true;

  // Header
  const header = document.createElement('div');
  header.className = 'ai-chat-header';

  const titleGroup = document.createElement('div');
  titleGroup.className = 'ai-chat-title-group';
  const titleEl = document.createElement('h2');
  titleEl.className = 'ai-chat-title';
  titleEl.textContent = 'Store Assistant';
  const subEl = document.createElement('p');
  subEl.className = 'ai-chat-sub';
  subEl.textContent = contextModTitle
    ? 'Ask about ' + contextModTitle
    : 'Store Q&A & Download Help';
  titleGroup.appendChild(titleEl);
  titleGroup.appendChild(subEl);

  const headerActions = document.createElement('div');
  headerActions.className = 'ai-chat-header-actions';

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'ai-chat-icon-btn';
  clearBtn.setAttribute('aria-label', 'Clear conversation');
  clearBtn.title = 'Clear';
  clearBtn.textContent = 'Clear';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'ai-chat-icon-btn ai-chat-close-btn';
  closeBtn.setAttribute('aria-label', 'Close assistant');
  closeBtn.appendChild(
    createSvgIcon(
      [
        { tag: 'line', attrs: { x1: '18', y1: '6', x2: '6', y2: '18' } },
        { tag: 'line', attrs: { x1: '6', y1: '6', x2: '18', y2: '18' } },
      ],
      18
    )
  );

  headerActions.appendChild(clearBtn);
  headerActions.appendChild(closeBtn);
  header.appendChild(titleGroup);
  header.appendChild(headerActions);

  // Messages area
  const messagesEl = document.createElement('div');
  messagesEl.id = 'ai-chat-messages';
  messagesEl.className = 'ai-chat-messages';
  messagesEl.setAttribute('aria-live', 'polite');

  // Inline error bar
  const errorBar = document.createElement('div');
  errorBar.className = 'ai-chat-error';
  errorBar.setAttribute('role', 'alert');
  errorBar.hidden = true;

  const errorText = document.createElement('span');
  errorText.className = 'ai-chat-error-text';

  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'ai-chat-retry-btn';
  retryBtn.textContent = 'Retry';

  errorBar.appendChild(errorText);
  errorBar.appendChild(retryBtn);

  // Composer form
  const form = document.createElement('form');
  form.className = 'ai-chat-composer';

  const inputLabel = document.createElement('label');
  inputLabel.className = 'sr-only';
  inputLabel.setAttribute('for', 'ai-chat-input');
  inputLabel.textContent = 'Ask a question about the Store';

  const inputEl = document.createElement('textarea');
  inputEl.id = 'ai-chat-input';
  inputEl.className = 'ai-chat-input';
  inputEl.rows = 1;
  inputEl.maxLength = MAX_INPUT_CHARS;
  inputEl.placeholder = 'Ask a question about the Store...';

  const sendBtn = document.createElement('button');
  sendBtn.type = 'submit';
  sendBtn.id = 'ai-chat-send';
  sendBtn.className = 'ai-chat-send-btn';
  sendBtn.setAttribute('aria-label', 'Send message');
  sendBtn.appendChild(
    createSvgIcon(
      [
        { tag: 'line', attrs: { x1: '22', y1: '2', x2: '11', y2: '13' } },
        { tag: 'polygon', attrs: { points: '22 2 15 22 11 13 2 9 22 2' } },
      ],
      17
    )
  );

  form.appendChild(inputLabel);
  form.appendChild(inputEl);
  form.appendChild(sendBtn);

  panel.appendChild(header);
  panel.appendChild(messagesEl);
  panel.appendChild(errorBar);
  panel.appendChild(form);

  // Launcher button
  const launcher = document.createElement('button');
  launcher.type = 'button';
  launcher.id = 'ai-chat-launcher';
  launcher.className = 'ai-chat-launcher';
  launcher.setAttribute('aria-expanded', 'false');
  launcher.setAttribute('aria-controls', 'ai-chat-panel');
  launcher.appendChild(
    createSvgIcon(
      [
        {
          tag: 'path',
          attrs: {
            d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
          },
        },
      ],
      18
    )
  );
  const launcherLabel = document.createElement('span');
  launcherLabel.textContent = 'AI Assistant';
  launcher.appendChild(launcherLabel);

  root.appendChild(backdrop);
  root.appendChild(panel);
  root.appendChild(launcher);
  document.body.appendChild(root);

  function getSuggestions() {
    if (contextModTitle) {
      return [
        'Tell me about ' + contextModTitle,
        'How do I install this file?',
        'What is the file size?',
        'Show latest releases',
      ];
    }
    return [
      'What are the latest mods?',
      'How do I install APK and XAPK files?',
      'Which release has the most downloads?',
      'APK will not install, what should I do?',
    ];
  }

  function autoResizeInput() {
    inputEl.style.height = 'auto';
    const nextH = Math.min(Math.max(inputEl.scrollHeight, 42), 112);
    inputEl.style.height = nextH + 'px';
  }

  function syncSendDisabled() {
    sendBtn.disabled = isSending || inputEl.value.trim().length === 0;
  }

  function setError(message, failedText) {
    lastFailedText = failedText || '';
    if (message) {
      errorText.textContent = message;
      errorBar.hidden = false;
      retryBtn.hidden = !lastFailedText;
    } else {
      errorText.textContent = '';
      errorBar.hidden = true;
      retryBtn.hidden = true;
    }
  }

  function scrollToBottom() {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function renderMessages() {
    messagesEl.replaceChildren();
    clearBtn.disabled = messages.length === 0 || isSending;

    if (messages.length === 0 && !isSending) {
      const welcome = document.createElement('div');
      welcome.className = 'ai-chat-welcome';

      const heading = document.createElement('p');
      heading.className = 'ai-chat-welcome-title';
      heading.textContent = 'Hi! How can I help you?';

      const body = document.createElement('p');
      body.className = 'ai-chat-welcome-copy';
      body.textContent = contextModTitle
        ? 'Ask anything about "' + contextModTitle + '", file size, download steps, or other Store releases.'
        : 'Ask about Mods, APKs, XAPKs, ZIPs, LUA scripts, file sizes, or installation help.';

      const chips = document.createElement('div');
      chips.className = 'ai-chat-suggestions';
      for (const promptText of getSuggestions()) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'ai-chat-suggestion';
        chip.textContent = promptText;
        chip.addEventListener('click', () => {
          void submitMessage(promptText);
        });
        chips.appendChild(chip);
      }

      welcome.appendChild(heading);
      welcome.appendChild(body);
      welcome.appendChild(chips);
      messagesEl.appendChild(welcome);
      return;
    }

    for (const msg of messages) {
      const row = document.createElement('div');
      row.className = 'ai-msg-row ' + (msg.role === 'user' ? 'is-user' : 'is-assistant');

      const bubble = document.createElement('div');
      bubble.className = 'ai-msg-bubble';
      bubble.appendChild(buildMessageBody(msg.content));
      row.appendChild(bubble);
      messagesEl.appendChild(row);
    }

    if (isSending) {
      const row = document.createElement('div');
      row.className = 'ai-msg-row is-assistant';
      const bubble = document.createElement('div');
      bubble.className = 'ai-msg-bubble ai-typing';
      bubble.setAttribute('aria-label', 'Assistant is typing');
      for (let i = 0; i < 3; i += 1) {
        const dot = document.createElement('span');
        dot.className = 'ai-typing-dot';
        bubble.appendChild(dot);
      }
      row.appendChild(bubble);
      messagesEl.appendChild(row);
    }

    scrollToBottom();
  }

  function setOpen(nextOpen) {
    isOpen = Boolean(nextOpen);
    panel.hidden = !isOpen;
    backdrop.hidden = !isOpen;
    launcher.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    root.classList.toggle('is-open', isOpen);
    if (isOpen) {
      renderMessages();
      autoResizeInput();
      syncSendDisabled();
      window.setTimeout(() => {
        inputEl.focus();
        scrollToBottom();
      }, 60);
    } else {
      launcher.focus();
    }
  }

  async function submitMessage(rawText, options) {
    const opts = options || {};
    const text = String(rawText || '').trim().slice(0, MAX_INPUT_CHARS);
    if (!text || isSending) return;

    setError('', '');
    if (!opts.isRetry) {
      messages.push({
        role: 'user',
        content: text,
        createdAt: new Date().toISOString(),
      });
      if (messages.length > MAX_STORED_MESSAGES) {
        messages = messages.slice(-MAX_STORED_MESSAGES);
      }
      saveHistory();
      inputEl.value = '';
      autoResizeInput();
    }

    isSending = true;
    syncSendDisabled();
    renderMessages();

    const payloadMessages = messages.slice(-MAX_SEND_MESSAGES).map((m) => ({
      role: m.role,
      content: m.content,
    }));

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: payloadMessages,
          contextModId: contextModId || undefined,
        }),
      });
      const rawText = await res.text();
      let data = null;
      try {
        data = rawText ? JSON.parse(rawText) : null;
      } catch {
        data = null;
      }
      if (!res.ok || !data || !data.ok || !data.reply) {
        let msg = '';
        if (data && typeof data.error === 'string' && data.error) {
          msg = data.error;
        } else if (res.status === 404) {
          msg = 'AI Assistant API is not live on this server yet (404). Redeploy the latest code.';
        } else if (res.status === 503) {
          msg = 'AI Assistant is not configured yet. Add a provider in Admin Panel.';
        } else if (res.status === 429) {
          msg = 'Too many messages right now. Please wait a minute and try again.';
        } else if (!res.ok) {
          msg = 'AI Assistant error (HTTP ' + res.status + '). Check your provider settings in Admin Panel.';
        } else {
          msg = 'Unable to get a reply right now. Please try again.';
        }
        setError(msg, text);
        return;
      }

      messages.push({
        role: 'assistant',
        content: String(data.reply).trim(),
        createdAt: new Date().toISOString(),
      });
      if (messages.length > MAX_STORED_MESSAGES) {
        messages = messages.slice(-MAX_STORED_MESSAGES);
      }
      saveHistory();
    } catch {
      setError('Network error reaching the Store Assistant. Please try again.', text);
    } finally {
      isSending = false;
      syncSendDisabled();
      renderMessages();
    }
  }

  launcher.addEventListener('click', () => setOpen(!isOpen));
  closeBtn.addEventListener('click', () => setOpen(false));
  backdrop.addEventListener('click', () => setOpen(false));

  clearBtn.addEventListener('click', () => {
    if (isSending) return;
    messages = [];
    setError('', '');
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
    renderMessages();
    showLocalToast('Chat cleared.');
  });

  retryBtn.addEventListener('click', () => {
    if (!lastFailedText || isSending) return;
    void submitMessage(lastFailedText, { isRetry: true });
  });

  inputEl.addEventListener('input', () => {
    autoResizeInput();
    syncSendDisabled();
  });

  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submitMessage(inputEl.value);
    }
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    void submitMessage(inputEl.value);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen) {
      setOpen(false);
    }
  });

  syncSendDisabled();
})();
