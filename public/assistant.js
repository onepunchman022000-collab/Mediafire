(function () {
  const STORAGE_KEY = 'mf_store_chat_history_v1';
  const MAX_STORED_MESSAGES = 60;
  const MAX_SEND_MESSAGES = 20;
  const MAX_INPUT_CHARS = 8000;

  if (document.getElementById('ai-chat-root')) return;

  const contextModId = String(document.body.getAttribute('data-context-mod-id') || '').trim();
  const contextModTitle = String(document.body.getAttribute('data-context-mod-title') || '').trim();

  let messages = loadHistory();
  let isOpen = false;
  let isSending = false;
  let isExpanded = false;
  let lastFailedText = '';
  let assistantStatus = {
    loaded: false,
    configured: true,
    activeModel: '',
  };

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
          content: m.content.slice(0, 24000),
          model: typeof m.model === 'string' ? m.model.slice(0, 120) : '',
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

  function appendLinkedText(container, text) {
    const raw = String(text || '');
    const tokenRegex = /(\/share\/[a-zA-Z0-9_%-]+|https:\/\/[^\s<>]+)/g;
    let lastIndex = 0;
    let match;
    while ((match = tokenRegex.exec(raw)) !== null) {
      if (match.index > lastIndex) {
        container.appendChild(document.createTextNode(raw.slice(lastIndex, match.index)));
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
    if (lastIndex < raw.length) {
      container.appendChild(document.createTextNode(raw.slice(lastIndex)));
    }
  }

  function appendBoldAndLinkedText(container, text) {
    const str = String(text || '');
    const boldRegex = /\*\*([^*\n]+?)\*\*/g;
    let lastIndex = 0;
    let match;
    while ((match = boldRegex.exec(str)) !== null) {
      if (match.index > lastIndex) {
        appendLinkedText(container, str.slice(lastIndex, match.index));
      }
      const strong = document.createElement('strong');
      appendLinkedText(strong, match[1]);
      container.appendChild(strong);
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < str.length) {
      appendLinkedText(container, str.slice(lastIndex));
    }
  }

  function appendFormattedRuns(container, line) {
    const str = String(line || '');
    const codeRegex = /`([^`\n]+?)`/g;
    let lastIndex = 0;
    let match;
    while ((match = codeRegex.exec(str)) !== null) {
      if (match.index > lastIndex) {
        appendBoldAndLinkedText(container, str.slice(lastIndex, match.index));
      }
      const codeEl = document.createElement('code');
      codeEl.className = 'ai-inline-code';
      codeEl.textContent = match[1];
      container.appendChild(codeEl);
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < str.length) {
      appendBoldAndLinkedText(container, str.slice(lastIndex));
    }
  }

  function buildMessageBody(text) {
    const wrap = document.createElement('div');
    wrap.className = 'ai-msg-text';
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i];
      const headingMatch = rawLine.match(/^\s{0,3}#{1,4}\s+(.+)$/);
      const bulletMatch = rawLine.match(/^\s*[-*•]\s+(.+)$/);
      const orderedMatch = rawLine.match(/^\s*(\d+\.)\s+(.+)$/);

      if (headingMatch) {
        const headingEl = document.createElement('div');
        headingEl.className = 'ai-msg-heading';
        appendFormattedRuns(headingEl, headingMatch[1]);
        wrap.appendChild(headingEl);
      } else if (bulletMatch) {
        const row = document.createElement('div');
        row.className = 'ai-msg-bullet';
        const marker = document.createElement('span');
        marker.className = 'ai-msg-bullet-mark';
        marker.textContent = '•';
        const content = document.createElement('span');
        content.className = 'ai-msg-bullet-text';
        appendFormattedRuns(content, bulletMatch[1]);
        row.appendChild(marker);
        row.appendChild(content);
        wrap.appendChild(row);
      } else if (orderedMatch) {
        const row = document.createElement('div');
        row.className = 'ai-msg-bullet';
        const marker = document.createElement('span');
        marker.className = 'ai-msg-bullet-mark is-num';
        marker.textContent = orderedMatch[1];
        const content = document.createElement('span');
        content.className = 'ai-msg-bullet-text';
        appendFormattedRuns(content, orderedMatch[2]);
        row.appendChild(marker);
        row.appendChild(content);
        wrap.appendChild(row);
      } else if (rawLine.trim() === '') {
        const spacer = document.createElement('div');
        spacer.className = 'ai-msg-spacer';
        wrap.appendChild(spacer);
      } else {
        const lineEl = document.createElement('div');
        lineEl.className = 'ai-msg-line';
        appendFormattedRuns(lineEl, rawLine);
        wrap.appendChild(lineEl);
      }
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

  const expandBtn = document.createElement('button');
  expandBtn.type = 'button';
  expandBtn.className = 'ai-chat-icon-btn ai-chat-expand-btn';
  expandBtn.setAttribute('aria-label', 'Expand assistant window');
  expandBtn.title = 'Expand';
  expandBtn.textContent = 'Expand';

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

  headerActions.appendChild(expandBtn);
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
  inputEl.placeholder = 'Ask in Khmer or English...';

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

  function syncSubtitle() {
    const base = contextModTitle ? 'Ask about ' + contextModTitle : 'Store Q&A & Download Help';
    if (!assistantStatus.loaded) {
      subEl.textContent = base;
      return;
    }
    if (!assistantStatus.configured) {
      subEl.textContent = 'Add AI provider in Admin Panel to chat';
      return;
    }
    if (assistantStatus.activeModel) {
      subEl.textContent = base + ' · ' + assistantStatus.activeModel;
      return;
    }
    subEl.textContent = base;
  }

  async function refreshAssistantStatus() {
    try {
      const res = await fetch('/api/chat/status', { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (res.ok && data && data.ok) {
        assistantStatus = {
          loaded: true,
          configured: Boolean(data.configured),
          activeModel: typeof data.activeModel === 'string' ? data.activeModel : '',
        };
        if (Number(data.maxInputChars) > 0) {
          inputEl.maxLength = Number(data.maxInputChars);
        }
        syncSubtitle();
      }
    } catch {
      // Keep default subtitle silently
    }
  }

  function getSuggestions() {
    if (contextModTitle) {
      return [
        'Tell me about ' + contextModTitle,
        'តើត្រូវដំឡើងឯកសារនេះដូចម្តេច? (How to install)',
        'What is the file size & version?',
        'Show latest releases in the Store',
      ];
    }
    return [
      'What are the latest mods & APKs?',
      'តើត្រូវដំឡើង APK និង XAPK ដូចម្តេច?',
      'Which release has the most downloads?',
      'APK will not install, how do I fix it?',
    ];
  }

  function autoResizeInput() {
    inputEl.style.height = 'auto';
    const nextH = Math.min(Math.max(inputEl.scrollHeight, 42), 140);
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

  async function copyAssistantText(text, btn) {
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = 'Copied';
      btn.classList.add('is-copied');
      window.setTimeout(() => {
        btn.textContent = 'Copy';
        btn.classList.remove('is-copied');
      }, 1600);
    } catch {
      showLocalToast('Copy not available on this browser.');
    }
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
        ? 'Ask anything about "' + contextModTitle + '", file size, download steps, or other Store releases in Khmer or English.'
        : 'Ask about Mods, APKs, XAPKs, ZIPs, LUA scripts, file sizes, or installation help in Khmer or English.';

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

      if (msg.role === 'assistant') {
        const actions = document.createElement('div');
        actions.className = 'ai-msg-actions';

        if (msg.model) {
          const modelTag = document.createElement('span');
          modelTag.className = 'ai-msg-model mono';
          modelTag.textContent = msg.model;
          actions.appendChild(modelTag);
        }

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'ai-copy-btn';
        copyBtn.textContent = 'Copy';
        copyBtn.addEventListener('click', () => {
          void copyAssistantText(msg.content, copyBtn);
        });
        actions.appendChild(copyBtn);
        bubble.appendChild(actions);
      }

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
      void refreshAssistantStatus();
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
    const limit = Number(inputEl.maxLength) > 0 ? Number(inputEl.maxLength) : MAX_INPUT_CHARS;
    const text = String(rawText || '').trim().slice(0, limit);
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
      const rawBody = await res.text();
      let data = null;
      try {
        data = rawBody ? JSON.parse(rawBody) : null;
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

      const replyModel = typeof data.model === 'string' ? data.model : assistantStatus.activeModel;
      if (replyModel) {
        assistantStatus.loaded = true;
        assistantStatus.configured = true;
        assistantStatus.activeModel = replyModel;
        syncSubtitle();
      }

      messages.push({
        role: 'assistant',
        content: String(data.reply).trim(),
        model: replyModel || '',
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

  expandBtn.addEventListener('click', () => {
    isExpanded = !isExpanded;
    panel.classList.toggle('is-expanded', isExpanded);
    expandBtn.textContent = isExpanded ? 'Compact' : 'Expand';
    expandBtn.setAttribute('aria-label', isExpanded ? 'Compact assistant window' : 'Expand assistant window');
    scrollToBottom();
  });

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
  void refreshAssistantStatus();
})();
