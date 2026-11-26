export const INDEX_HTML = `<!doctype html>
<html lang="en" data-theme="light">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sheepdog Workbench</title>
  <link rel="stylesheet" href="/app.css" />
</head>
<body>
  <div class="shell" data-ui="workbench-shell">
    <aside class="rail" aria-label="Control rail">
      <header class="rail-head">
        <div class="brand">
          <svg class="brand-mark" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M4 12a8 8 0 0 1 16 0v5a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3v-5Z" />
            <path d="M9 12h.01M15 12h.01M9.5 16c1.5 1 3.5 1 5 0" />
          </svg>
          <span class="brand-name">Sheepdog</span>
          <span class="conn-dot" data-ui="ws-connection-status" data-state="connecting" title="Stream connecting" aria-label="Stream connecting"></span>
        </div>
        <span class="shadow-pill" id="shadow-pill" hidden title="Shadow mode: external sends suppressed">SHADOW</span>
      </header>

      <nav class="rail-tabs" aria-label="Views">
        <button type="button" class="icon-btn active" data-tab="approvals" title="Approvals" aria-label="Approvals">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 4 7v6c0 5 3.5 7.5 8 8 4.5-.5 8-3 8-8V7l-8-4Z"/><path d="m9 12 2 2 4-4"/></svg>
          <span class="tab-count" id="count-approvals"></span>
        </button>
        <button type="button" class="icon-btn" data-tab="outbox" title="Outbox" aria-label="Outbox">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z"/></svg>
          <span class="tab-count" id="count-outbox"></span>
        </button>
        <button type="button" class="icon-btn" data-tab="items" title="Items" aria-label="Items">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>
          <span class="tab-count" id="count-items"></span>
        </button>
      </nav>

      <div class="rail-list" id="rail-list" role="listbox" aria-label="Active records"></div>

      <footer class="rail-dock" data-ui="rail-dock">
        <button type="button" class="owner-chip" id="owner-btn" title="Owner session" aria-label="Owner session">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 20c1.6-3.5 4.5-5 8-5s6.4 1.5 8 5"/></svg>
          <span id="owner-label">owner</span>
        </button>
        <div class="dock-actions">
          <button type="button" class="icon-btn" id="refresh-btn" title="Refresh state" aria-label="Refresh state">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
          </button>
          <button type="button" class="icon-btn" id="theme-btn" title="Toggle light or dark theme" aria-label="Toggle light or dark theme">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>
          </button>
        </div>
      </footer>
    </aside>

    <main class="stage" aria-label="Inspection stage">
      <header class="stage-head">
        <div class="stage-title-wrap">
          <h1 class="stage-title" id="stage-title">Control</h1>
        </div>
        <button type="button" class="island" id="status-island" data-ui="status-island" data-quiet="true" title="Pending attention" aria-label="Pending attention">
          <span class="island-line" aria-hidden="true"></span>
          <span class="island-text" id="island-text"></span>
        </button>
      </header>

      <section class="stage-body" id="stage-body"></section>

      <form class="composer" id="composer-form" autocomplete="off">
        <input id="composer-input" class="composer-input" type="text" placeholder="Message web:control..." aria-label="Message input" />
        <button type="submit" class="icon-btn send-btn" title="Send message" aria-label="Send message">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2 11 13"/><path d="m22 2-7 20-4-9-9-4 20-7Z"/></svg>
        </button>
      </form>
    </main>
  </div>

  <div class="row-menu" id="row-menu" role="menu" hidden></div>
  <div class="toast" id="toast" role="status" aria-live="polite" hidden></div>
  <script src="/app.js"></script>
</body>
</html>
`;

export const APP_CSS = `:root,
html[data-theme="light"] {
  --bg: #EAEEF4;
  --surface: rgba(255, 255, 255, 0.72);
  --surface-strong: rgba(255, 255, 255, 0.90);
  --hairline: rgba(15, 23, 42, 0.10);
  --text: #0F172A;
  --muted: #526071;
  --hover: rgba(15, 23, 42, 0.05);
  --active: rgba(15, 23, 42, 0.09);
  --dot-ok: #334155;
  --dot-warn: #B45309;
  --dot-danger: #B91C1C;
  --accent: #0F172A;
  --accent-fg: #F8FAFC;
  --code-bg: rgba(15, 23, 42, 0.045);
  --shadow-pop: 0 10px 30px rgba(15, 23, 42, 0.12);
}

html[data-theme="dark"] {
  --bg: #090B0E;
  --surface: rgba(22, 26, 33, 0.76);
  --surface-strong: rgba(26, 31, 40, 0.92);
  --hairline: rgba(248, 250, 252, 0.10);
  --text: #F1F5F9;
  --muted: #94A3B8;
  --hover: rgba(248, 250, 252, 0.06);
  --active: rgba(248, 250, 252, 0.11);
  --dot-ok: #CBD5E1;
  --dot-warn: #F59E0B;
  --dot-danger: #F87171;
  --accent: #F1F5F9;
  --accent-fg: #090B0E;
  --code-bg: rgba(255, 255, 255, 0.05);
  --shadow-pop: 0 14px 34px rgba(0, 0, 0, 0.50);
}

* { box-sizing: border-box; }

html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
  font-size: 13px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}

.shell {
  display: grid;
  grid-template-columns: 280px minmax(0, 1fr);
  width: 100%;
  height: 100vh;
  overflow: hidden;
}

.rail {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--surface);
  backdrop-filter: blur(20px);
  border-right: 1px solid var(--hairline);
  min-width: 0;
}

.rail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 14px;
  border-bottom: 1px solid var(--hairline);
}

.brand {
  display: flex;
  align-items: center;
  gap: 8px;
}

.brand-mark { color: var(--text); flex-shrink: 0; }

.brand-name {
  font-weight: 600;
  letter-spacing: -0.02em;
  font-size: 13.5px;
}

.conn-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--muted);
  display: inline-block;
  flex-shrink: 0;
}
.conn-dot[data-state="connected"] { background: var(--dot-ok); }
.conn-dot[data-state="error"] { background: var(--dot-danger); }

.shadow-pill {
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.06em;
  padding: 2px 6px;
  border-radius: 999px;
  border: 1px solid var(--dot-warn);
  color: var(--dot-warn);
}

.rail-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--hairline);
}

.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 30px;
  min-width: 30px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}

.icon-btn:hover { background: var(--hover); color: var(--text); }
.icon-btn.active { background: var(--active); color: var(--text); }

.tab-count {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.tab-count:empty { display: none; }

.rail-list {
  flex: 1;
  overflow-y: auto;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.rail-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 8px;
  border-radius: 8px;
  cursor: pointer;
  color: var(--text);
  user-select: none;
}

.rail-row:hover { background: var(--hover); }
.rail-row.selected { background: var(--active); }

.row-icon {
  color: var(--muted);
  flex-shrink: 0;
  display: inline-flex;
}

.row-label {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 12.5px;
}

.row-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--dot-ok);
}
.row-dot.warn { background: var(--dot-warn); }
.row-dot.danger { background: var(--dot-danger); }

.row-dots-btn {
  opacity: 0;
  width: 22px;
  height: 22px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
}

.rail-row:hover .row-dots-btn,
.rail-row.selected .row-dots-btn,
.row-dots-btn:focus-visible {
  opacity: 1;
}
.row-dots-btn:hover { background: var(--active); color: var(--text); }

.rail-dock {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 10px;
  border-top: 1px solid var(--hairline);
}

.owner-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 8px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text);
  font-size: 12.5px;
  cursor: pointer;
}
.owner-chip:hover { background: var(--hover); }

.dock-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.stage {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
  background: transparent;
}

.stage-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 49px;
  padding: 0 20px;
  border-bottom: 1px solid var(--hairline);
  background: var(--surface);
  backdrop-filter: blur(20px);
}

.stage-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.02em;
}

.island {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 26px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid var(--hairline);
  background: var(--surface-strong);
  color: var(--text);
  cursor: pointer;
  transition: width 160ms ease, border-color 160ms ease;
}

.island-line {
  width: 16px;
  height: 1.5px;
  background: var(--muted);
  border-radius: 1px;
}

.island[data-quiet="false"] {
  border-color: var(--dot-warn);
}
.island[data-quiet="false"] .island-line {
  background: var(--dot-warn);
}

.island-text {
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}
.island-text:empty { display: none; }

.stage-body {
  flex: 1;
  overflow-y: auto;
  padding: 20px 24px;
  max-width: 820px;
}

.detail-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  padding-bottom: 12px;
  margin-bottom: 14px;
  border-bottom: 1px solid var(--hairline);
  color: var(--muted);
  font-size: 12px;
}

.detail-meta strong {
  color: var(--text);
  font-weight: 500;
}

.detail-code {
  margin: 0 0 16px 0;
  padding: 14px 16px;
  border-radius: 10px;
  background: var(--code-bg);
  border: 1px solid var(--hairline);
  font-family: ui-monospace, "SF Mono", Menlo, monospace;
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-x: auto;
}

.detail-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}

.action-btn {
  height: 32px;
  padding: 0 14px;
  border-radius: 8px;
  border: 1px solid var(--hairline);
  background: var(--surface-strong);
  color: var(--text);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}
.action-btn:hover { background: var(--active); }
.action-btn.primary {
  background: var(--accent);
  color: var(--accent-fg);
  border-color: transparent;
}
.action-btn.danger {
  color: var(--dot-danger);
  border-color: var(--dot-danger);
}
.action-btn:disabled { opacity: 0.45; cursor: not-allowed; }

.detail-note {
  color: var(--muted);
  font-size: 12px;
  margin: 8px 0 0 0;
}

.empty-state {
  color: var(--muted);
  padding: 36px 0;
  font-size: 13px;
}

.composer {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 16px;
  border-top: 1px solid var(--hairline);
  background: var(--surface);
  backdrop-filter: blur(20px);
}

.composer-input {
  flex: 1;
  height: 34px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--hairline);
  background: var(--surface-strong);
  color: var(--text);
  font-size: 13px;
  outline: none;
}
.composer-input:focus { border-color: var(--text); }

.row-menu {
  position: fixed;
  z-index: 50;
  min-width: 150px;
  padding: 4px;
  border-radius: 10px;
  border: 1px solid var(--hairline);
  background: var(--surface-strong);
  backdrop-filter: blur(20px);
  box-shadow: var(--shadow-pop);
}

.row-menu-item {
  display: block;
  width: 100%;
  text-align: left;
  padding: 6px 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text);
  font-size: 12.5px;
  cursor: pointer;
}
.row-menu-item:hover { background: var(--hover); }

.toast {
  position: fixed;
  right: 18px;
  bottom: 62px;
  z-index: 60;
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid var(--hairline);
  background: var(--surface-strong);
  box-shadow: var(--shadow-pop);
  font-size: 12px;
  color: var(--text);
}
`;

export const APP_JS = `(function () {
  'use strict';
  const STORAGE_KEY = 'sheepdog_web_bearer';
  const THEME_KEY = 'sheepdog_web_theme';

  let bearerToken = window.sessionStorage.getItem(STORAGE_KEY) || '';
  let activeTab = 'approvals';
  let selectedId = null;
  let latestState = null;

  const railList = document.getElementById('rail-list');
  const stageTitle = document.getElementById('stage-title');
  const stageBody = document.getElementById('stage-body');
  const connDot = document.querySelector('[data-ui="ws-connection-status"]');
  const shadowPill = document.getElementById('shadow-pill');
  const island = document.getElementById('status-island');
  const islandText = document.getElementById('island-text');
  const ownerLabel = document.getElementById('owner-label');
  const rowMenu = document.getElementById('row-menu');
  const toastEl = document.getElementById('toast');

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.hidden = false;
    window.clearTimeout(showToast._t);
    showToast._t = window.setTimeout(() => { toastEl.hidden = true; }, 3200);
  }

  function applyTheme(theme) {
    const t = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', t);
    try { window.localStorage.setItem(THEME_KEY, t); } catch (_e) {}
  }

  applyTheme(window.localStorage.getItem(THEME_KEY) || 'light');

  document.getElementById('theme-btn').addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    applyTheme(next);
  });

  function createSvgIcon(kind) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '15');
    svg.setAttribute('height', '15');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const paths = {
      shield: ['M12 3 4 7v6c0 5 3.5 7.5 8 8 4.5-.5 8-3 8-8V7l-8-4Z'],
      mail: ['M4 6h16v12H4z', 'm4 7 8 6 8-6'],
      item: ['M5 7h14', 'M5 12h14', 'M5 17h9'],
      dots: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
    };
    for (const d of (paths[kind] || paths.item)) {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  async function redeemCodeFromHash() {
    const hash = window.location.hash || '';
    const match = /code=([a-f0-9]+)/i.exec(hash);
    if (!match) return;
    const code = match[1];
    window.history.replaceState(null, '', window.location.pathname);
    const res = await fetch('/api/auth/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    if (!res.ok) {
      showToast('Bootstrap code invalid or expired');
      return;
    }
    const data = await res.json();
    if (data && typeof data.token === 'string') {
      bearerToken = data.token;
      window.sessionStorage.setItem(STORAGE_KEY, bearerToken);
    }
  }

  async function apiFetch(path, opts) {
    const headers = Object.assign(
      { Authorization: 'Bearer ' + bearerToken },
      opts && opts.body ? { 'Content-Type': 'application/json' } : {},
      (opts && opts.headers) || {},
    );
    const res = await fetch(path, Object.assign({}, opts || {}, { headers }));
    if (!res.ok) {
      let errText = 'Request failed (' + res.status + ')';
      try {
        const j = await res.json();
        if (j && j.error) errText = j.error;
      } catch (_e) {}
      throw new Error(errText);
    }
    return res.json();
  }

  function closeRowMenu() {
    rowMenu.hidden = true;
    rowMenu.textContent = '';
  }

  document.addEventListener('click', (e) => {
    if (!rowMenu.hidden && !rowMenu.contains(e.target)) {
      closeRowMenu();
    }
  });

  function openRowMenu(x, y, entries) {
    rowMenu.textContent = '';
    for (const entry of entries) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'row-menu-item';
      btn.textContent = entry.label;
      btn.addEventListener('click', () => {
        closeRowMenu();
        entry.onClick();
      });
      rowMenu.appendChild(btn);
    }
    rowMenu.style.left = Math.min(x, window.innerWidth - 180) + 'px';
    rowMenu.style.top = Math.min(y, window.innerHeight - 140) + 'px';
    rowMenu.hidden = false;
  }

  async function runAction(tokenId) {
    try {
      const res = await apiFetch('/api/action', {
        method: 'POST',
        body: JSON.stringify({ tokenId }),
      });
      showToast(res.summary || res.outcome);
      await refreshState();
    } catch (err) {
      showToast(err.message);
    }
  }

  async function runResolveOutbox(outboxId, resolution) {
    try {
      const res = await apiFetch('/api/outbox/resolve', {
        method: 'POST',
        body: JSON.stringify({ outboxId, resolution }),
      });
      showToast('Outbox updated: ' + res.status);
      await refreshState();
    } catch (err) {
      showToast(err.message);
    }
  }

  async function runStopItem(itemId) {
    try {
      const res = await apiFetch('/api/items/' + encodeURIComponent(itemId) + '/stop', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      showToast(res.summary || 'Item stopped');
      await refreshState();
    } catch (err) {
      showToast(err.message);
    }
  }

  function getTabRecords() {
    if (!latestState) return [];
    if (activeTab === 'approvals') return latestState.pendingAsks || [];
    if (activeTab === 'outbox') return latestState.outboxEntries || [];
    return latestState.items || [];
  }

  function getRecordId(rec) {
    if (activeTab === 'approvals') return rec.askRef;
    if (activeTab === 'outbox') return rec.outboxId;
    return rec.id;
  }

  function renderRail() {
    const records = getTabRecords();
    railList.textContent = '';

    const openAskCount = (latestState.pendingAsks || []).filter((a) => a.status === 'open').length;
    const ambCount = (latestState.outboxEntries || []).filter(
      (o) => o.status === 'ambiguous' || o.status === 'quarantined_legacy' || o.status === 'audience_drifted',
    ).length;
    const attentionCount = openAskCount + ambCount;

    document.getElementById('count-approvals').textContent = openAskCount > 0 ? String(openAskCount) : '';
    document.getElementById('count-outbox').textContent = ambCount > 0 ? String(ambCount) : '';
    document.getElementById('count-items').textContent = (latestState.items || []).length > 0 ? String(latestState.items.length) : '';

    island.setAttribute('data-quiet', attentionCount === 0 ? 'true' : 'false');
    islandText.textContent = attentionCount === 0 ? '' : String(attentionCount);
    shadowPill.hidden = !latestState.shadowMode;
    ownerLabel.textContent = latestState.ownerPartyId || 'owner';

    if (records.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'Nothing here yet.';
      railList.appendChild(empty);
      return;
    }

    if (!selectedId || !records.some((r) => getRecordId(r) === selectedId)) {
      selectedId = getRecordId(records[0]);
    }

    for (const rec of records) {
      const id = getRecordId(rec);
      const row = document.createElement('div');
      row.className = 'rail-row' + (id === selectedId ? ' selected' : '');
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', id === selectedId ? 'true' : 'false');
      row.setAttribute('data-record-id', id);

      const iconWrap = document.createElement('span');
      iconWrap.className = 'row-icon';
      iconWrap.appendChild(
        createSvgIcon(activeTab === 'approvals' ? 'shield' : activeTab === 'outbox' ? 'mail' : 'item'),
      );

      const label = document.createElement('span');
      label.className = 'row-label';
      if (activeTab === 'approvals') {
        label.textContent = rec.askKind + ' · ' + (rec.targetChannelId || rec.partyId);
      } else if (activeTab === 'outbox') {
        label.textContent = rec.kind + ' · ' + (rec.channelId || 'web:control');
      } else {
        label.textContent = rec.title || rec.id;
      }

      const dot = document.createElement('span');
      dot.className = 'row-dot';
      if (activeTab === 'approvals') {
        if (rec.status === 'open') dot.classList.add('warn');
        else if (rec.status === 'denied' || rec.status === 'approved_but_blocked') dot.classList.add('danger');
      } else if (activeTab === 'outbox') {
        if (rec.status === 'ambiguous' || rec.status === 'quarantined_legacy' || rec.status === 'shadow_suppressed') dot.classList.add('warn');
        else if (rec.status === 'failed_permanent' || rec.status === 'audience_drifted') dot.classList.add('danger');
      } else if (rec.stopped) {
        dot.classList.add('danger');
      }

      const dotsBtn = document.createElement('button');
      dotsBtn.type = 'button';
      dotsBtn.className = 'row-dots-btn';
      dotsBtn.title = 'Actions';
      dotsBtn.setAttribute('aria-label', 'Row actions');
      dotsBtn.appendChild(createSvgIcon('dots'));

      const buildMenuItems = () => {
        if (activeTab === 'approvals' && rec.status === 'open') {
          return (rec.actionButtons || []).map((b) => ({
            label: b.label,
            onClick: () => runAction(b.tokenId),
          }));
        }
        if (activeTab === 'outbox' && rec.status === 'ambiguous') {
          return [
            { label: 'Confirm sent', onClick: () => runResolveOutbox(rec.outboxId, 'confirm_sent') },
            { label: 'Force resend', onClick: () => runResolveOutbox(rec.outboxId, 'force_resend') },
            { label: 'Abandon', onClick: () => runResolveOutbox(rec.outboxId, 'abandon') },
          ];
        }
        if (activeTab === 'outbox' && rec.status === 'quarantined_legacy') {
          return [
            { label: 'Release legacy row', onClick: () => runResolveOutbox(rec.outboxId, 'release_quarantine') },
            { label: 'Discard', onClick: () => runResolveOutbox(rec.outboxId, 'abandon') },
          ];
        }
        if (activeTab === 'items' && !rec.stopped) {
          return [{ label: 'Stop item', onClick: () => runStopItem(rec.id) }];
        }
        return [{ label: 'Inspect', onClick: () => { selectedId = id; renderAll(); } }];
      };

      row.addEventListener('click', () => {
        selectedId = id;
        renderAll();
      });
      row.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        openRowMenu(ev.clientX, ev.clientY, buildMenuItems());
      });
      dotsBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const rect = dotsBtn.getBoundingClientRect();
        openRowMenu(rect.right - 150, rect.bottom + 4, buildMenuItems());
      });

      row.appendChild(iconWrap);
      row.appendChild(label);
      row.appendChild(dot);
      row.appendChild(dotsBtn);
      railList.appendChild(row);
    }
  }

  function appendMetaPair(container, k, v) {
    const span = document.createElement('span');
    span.textContent = k + ': ';
    const strong = document.createElement('strong');
    strong.textContent = v;
    span.appendChild(strong);
    container.appendChild(span);
  }

  function renderStage() {
    stageBody.textContent = '';
    const records = getTabRecords();
    const rec = records.find((r) => getRecordId(r) === selectedId);
    if (!rec) {
      stageTitle.textContent = activeTab === 'approvals' ? 'Approvals' : activeTab === 'outbox' ? 'Outbox' : 'Items';
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'Select a record from the left rail.';
      stageBody.appendChild(empty);
      return;
    }

    const meta = document.createElement('div');
    meta.className = 'detail-meta';

    if (activeTab === 'approvals') {
      stageTitle.textContent = rec.askKind === 'say_submit' ? 'Outbound Approval' : 'Tool Approval';
      appendMetaPair(meta, 'Status', rec.status);
      appendMetaPair(meta, 'Actor', rec.partyId);
      if (rec.targetChannelId) appendMetaPair(meta, 'Channel', rec.targetChannelId);
      if (rec.itemId) appendMetaPair(meta, 'Item', rec.itemId);
      if (rec.allowedTags && rec.allowedTags.length > 0) {
        appendMetaPair(meta, 'Risk', rec.allowedTags.join(', '));
      }
      stageBody.appendChild(meta);

      const pre = document.createElement('pre');
      pre.className = 'detail-code';
      pre.textContent = rec.fullText;
      stageBody.appendChild(pre);

      if (rec.resolutionSummary) {
        const note = document.createElement('p');
        note.className = 'detail-note';
        note.textContent = rec.resolutionSummary;
        stageBody.appendChild(note);
      }

      if (rec.status === 'open' && rec.actionButtons && rec.actionButtons.length > 0) {
        const actions = document.createElement('div');
        actions.className = 'detail-actions';
        for (const btnSpec of rec.actionButtons) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className =
            'action-btn' +
            (btnSpec.actionKind === 'approve' ? ' primary' : btnSpec.actionKind === 'deny' || btnSpec.actionKind === 'stop' ? ' danger' : '');
          btn.setAttribute('data-action-kind', btnSpec.actionKind);
          btn.setAttribute('data-action-token', btnSpec.tokenId);
          btn.textContent = btnSpec.label;
          btn.addEventListener('click', () => runAction(btnSpec.tokenId));
          actions.appendChild(btn);
        }
        stageBody.appendChild(actions);
      }
      return;
    }

    if (activeTab === 'outbox') {
      stageTitle.textContent = 'Outbox · ' + rec.kind;
      appendMetaPair(meta, 'Status', rec.status);
      appendMetaPair(meta, 'Origin', rec.origin);
      appendMetaPair(meta, 'Channel', rec.channelId || 'web:control');
      if (rec.externalMessageId) appendMetaPair(meta, 'External ID', rec.externalMessageId);
      stageBody.appendChild(meta);

      const pre = document.createElement('pre');
      pre.className = 'detail-code';
      pre.textContent = rec.body;
      stageBody.appendChild(pre);

      if (rec.lastError) {
        const note = document.createElement('p');
        note.className = 'detail-note';
        note.textContent = rec.lastError;
        stageBody.appendChild(note);
      }

      if (rec.status === 'ambiguous' || rec.status === 'quarantined_legacy') {
        const actions = document.createElement('div');
        actions.className = 'detail-actions';
        const specs = rec.status === 'ambiguous'
          ? [
              { label: 'Confirm sent', res: 'confirm_sent', cls: 'primary' },
              { label: 'Force resend', res: 'force_resend', cls: '' },
              { label: 'Abandon', res: 'abandon', cls: 'danger' },
            ]
          : [
              { label: 'Release legacy row', res: 'release_quarantine', cls: 'primary' },
              { label: 'Discard', res: 'abandon', cls: 'danger' },
            ];
        for (const s of specs) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'action-btn ' + s.cls;
          b.textContent = s.label;
          b.addEventListener('click', () => runResolveOutbox(rec.outboxId, s.res));
          actions.appendChild(b);
        }
        stageBody.appendChild(actions);
      }
      return;
    }

    stageTitle.textContent = rec.title || rec.id;
    appendMetaPair(meta, 'Phase', rec.phase);
    appendMetaPair(meta, 'Stopped', rec.stopped ? 'yes' : 'no');
    appendMetaPair(meta, 'Obligations', String(rec.openObligations));
    stageBody.appendChild(meta);

    if (!rec.stopped) {
      const actions = document.createElement('div');
      actions.className = 'detail-actions';
      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.className = 'action-btn danger';
      stopBtn.textContent = 'Stop item';
      stopBtn.addEventListener('click', () => runStopItem(rec.id));
      actions.appendChild(stopBtn);
      stageBody.appendChild(actions);
    }
  }

  function renderAll() {
    if (!latestState) return;
    renderRail();
    renderStage();
  }

  async function refreshState() {
    if (!bearerToken) return;
    try {
      latestState = await apiFetch('/api/state');
      renderAll();
    } catch (err) {
      connDot.setAttribute('data-state', 'error');
      connDot.title = err.message;
    }
  }

  async function startEventStream() {
    if (!bearerToken) return;
    while (true) {
      try {
        const res = await fetch('/api/events', {
          headers: { Authorization: 'Bearer ' + bearerToken },
        });
        if (!res.ok || !res.body) {
          connDot.setAttribute('data-state', 'error');
          await new Promise((r) => window.setTimeout(r, 1500));
          continue;
        }
        connDot.setAttribute('data-state', 'connected');
        connDot.title = 'Live stream connected';
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buf += decoder.decode(chunk.value, { stream: true });
          const parts = buf.split('\\n\\n');
          buf = parts.pop() || '';
          for (const frame of parts) {
            if (frame.indexOf('data:') !== -1) {
              await refreshState();
            }
          }
        }
      } catch (_e) {
        connDot.setAttribute('data-state', 'error');
      }
      await new Promise((r) => window.setTimeout(r, 1500));
    }
  }

  for (const btn of document.querySelectorAll('.rail-tabs .icon-btn')) {
    btn.addEventListener('click', () => {
      activeTab = btn.getAttribute('data-tab') || 'approvals';
      for (const b of document.querySelectorAll('.rail-tabs .icon-btn')) {
        b.classList.toggle('active', b === btn);
      }
      selectedId = null;
      renderAll();
    });
  }

  island.addEventListener('click', () => {
    if (!latestState) return;
    const openAsk = (latestState.pendingAsks || []).find((a) => a.status === 'open');
    if (openAsk) {
      activeTab = 'approvals';
      selectedId = openAsk.askRef;
    } else {
      const amb = (latestState.outboxEntries || []).find(
        (o) => o.status === 'ambiguous' || o.status === 'quarantined_legacy',
      );
      if (amb) {
        activeTab = 'outbox';
        selectedId = amb.outboxId;
      }
    }
    for (const b of document.querySelectorAll('.rail-tabs .icon-btn')) {
      b.classList.toggle('active', b.getAttribute('data-tab') === activeTab);
    }
    renderAll();
  });

  document.getElementById('refresh-btn').addEventListener('click', () => {
    void refreshState();
  });

  document.getElementById('composer-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const input = document.getElementById('composer-input');
    const body = input.value.trim();
    if (!body) return;
    try {
      await apiFetch('/api/message', {
        method: 'POST',
        body: JSON.stringify({ body, channelId: 'web:control' }),
      });
      input.value = '';
      showToast('Message recorded');
      await refreshState();
    } catch (err) {
      showToast(err.message);
    }
  });

  redeemCodeFromHash().then(() => {
    void refreshState();
    void startEventStream();
  });
})();
`;
