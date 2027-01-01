import { appState, computeSharedStats, formatDiff, getStrengthLabel } from './state.js';
import { findPatternWords } from './scan-engine.js';

export function showToast(msg, type = 'info') {
  const cont = document.getElementById('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  cont.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

export function renderHeaderStatus() {
  const dictBadge = document.getElementById('dictBadge');
  dictBadge.textContent = appState.activeDictVersion
    ? `v${appState.activeDictVersion.version_number} · ${appState.activeDictVersion.total_words.toLocaleString()} words`
    : (appState.words.length ? `${appState.words.length.toLocaleString()} words` : 'No dictionary loaded');

  const syncPill = document.getElementById('syncPill');
  const syncText = document.getElementById('syncText');
  syncPill.classList.remove('live', 'offline');
  if (!appState.online) {
    syncPill.classList.add('offline');
    syncText.textContent = appState.pendingCount > 0 ? `Offline (${appState.pendingCount})` : 'Offline';
  } else if (appState.pendingCount > 0) {
    syncText.textContent = `Syncing (${appState.pendingCount})`;
  } else if (appState.realtimeStatus === 'SUBSCRIBED') {
    syncPill.classList.add('live');
    syncText.textContent = 'Live Sync';
  } else {
    syncText.textContent = appState.realtimeStatus === 'CONNECTING' ? 'Connecting' : 'Reconnecting';
  }

  const accBtn = document.getElementById('btnAccountMenu');
  if (appState.profile) {
    accBtn.classList.remove('hidden');
    document.getElementById('userBadgeName').textContent = `${appState.profile.display_name} (${appState.profile.role})`;
  } else accBtn.classList.add('hidden');

  const scanMeta = document.getElementById('scanMetaText');
  if (appState.activeScanSnapshot) {
    const s = appState.activeScanSnapshot;
    scanMeta.textContent = `${s.total_patterns.toLocaleString()} patterns (len ${s.min_len}-${s.max_len}, ${s.scan_mode}) · by ${s.created_by_name}`;
  } else scanMeta.textContent = 'Belum ada scan aktif';
}

export function renderStats() {
  const s = computeSharedStats();
  document.getElementById('stTotal').textContent = s.total.toLocaleString();
  document.getElementById('stValid').textContent = s.valid.toLocaleString();
  document.getElementById('stInvalid').textContent = s.invalid.toLocaleString();
  document.getElementById('stUntested').textContent = s.untested.toLocaleString();
  document.getElementById('stMatch').textContent = s.match.toLocaleString();
  document.getElementById('stMismatch').textContent = s.mismatch.toLocaleString();
  document.getElementById('stEntered').textContent = s.actualEntered.toLocaleString();
  document.getElementById('stNotEntered').textContent = s.actualNotEntered.toLocaleString();
  document.getElementById('stPriority').textContent = s.priority.toLocaleString();
  const tested = s.valid + s.invalid, pct = s.total > 0 ? Math.round((tested / s.total) * 100) : 0;
  document.getElementById('valProgressText').textContent = `Validasi: ${pct}% (${tested.toLocaleString()}/${s.total.toLocaleString()})`;
  document.getElementById('valProgressFill').style.width = `${pct}%`;
}

export function renderPatternPage() {
  const activeEl = document.activeElement;
  let focusKey = null, selStart = null;
  if (activeEl?.dataset?.actField && activeEl.dataset.pattern) {
    focusKey = `${activeEl.dataset.pattern}::${activeEl.dataset.actField}`;
    selStart = activeEl.selectionStart;
  }

  const listEl = document.getElementById('patternList');
  const total = appState.filteredPatterns.length, pageSize = appState.pagination.pageSize;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  if (appState.pagination.page > totalPages) appState.pagination.page = totalPages;
  const page = appState.pagination.page, startIdx = (page - 1) * pageSize, endIdx = Math.min(total, startIdx + pageSize);

  document.getElementById('pagInfoText').textContent = total === 0
    ? 'Showing 0 patterns'
    : `Showing ${(startIdx + 1).toLocaleString()}–${endIdx.toLocaleString()} of ${total.toLocaleString()} patterns`;

  if (total === 0) {
    listEl.innerHTML = `<div class="card compact-card muted" style="text-align:center;padding:24px;">Tidak ada pattern yang cocok dengan filter atau kamus belum di-scan.</div>`;
  } else {
    const frag = document.createDocumentFragment();
    for (let i = startIdx; i < endIdx; i++) frag.appendChild(buildPatternItemNode(appState.filteredPatterns[i]));
    listEl.innerHTML = '';
    listEl.appendChild(frag);
  }

  renderPaginationControls(page, totalPages);

  if (focusKey) {
    const [pat, field] = focusKey.split('::');
    const target = listEl.querySelector(`input[data-pattern="${CSS.escape(pat)}"][data-act-field="${field}"]`);
    if (target) { target.focus(); if (selStart !== null) try { target.setSelectionRange(selStart, selStart); } catch {} }
  }
}

function renderCmpBadge(cmp) {
  if (cmp.state === 'none') return '';
  if (cmp.state === 'match') return `<span class="cmp-tag match">✓ MATCH</span>`;
  return `<span class="cmp-tag mismatch">✕ MISMATCH (${formatDiff(cmp.diff)})</span>`;
}
function buildPatternItemNode(item) {
  const wrapper = document.createElement('div');
  wrapper.className = 'pattern-item';
  wrapper.dataset.pattern = item.pattern;
  const statusClass = item.validation_status === 'valid' ? 'status-valid' : item.validation_status === 'invalid' ? 'status-invalid' : '';
  const isExpanded = appState.expandedPatterns.has(item.pattern);
  const ratioText = item.ratio >= 100 ? Math.round(item.ratio) : item.ratio.toFixed(1);
  const metaUpdate = item.updated_by_name ? `<span class="meta-hide-comp valid-user-name">· ${escapeHtml(item.updated_by_name)}</span>` : '';
  const selIdx = (appState.selectedPatterns || []).indexOf(item.pattern);

  const box = document.createElement('div');
  const prioClass = item.is_priority ? "is-priority" : "";
  const barPct = Math.min(100, Math.max(8, Math.round(Math.log10(item.ratio + 1) * 42)));
  box.className = `pattern-box ${statusClass} ${prioClass}`;
  box.dataset.pattern = item.pattern;
  box.innerHTML = `
    <div class="pbox-top">
      <div class="pbox-left">
        <button class="icon-btn pin-btn ${item.is_priority ? 'active' : ''}" data-action="pin" title="Priority">${item.is_priority ? '★' : '☆'}</button>
        <span class="pbox-pattern">${escapeHtml(item.pattern)}</span>
      </div>
      <div class="pbox-actions">
        <button class="icon-btn sel-btn ${selIdx >= 0 ? 'selected' : ''}" data-action="select-copy" title="Pilih Copy (Maks 5)">${selIdx >= 0 ? '✓' + (selIdx + 1) : '+'}</button>
        <button class="icon-btn copy-btn" data-action="copy" title="Copy Pattern"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button>
        <button class="icon-btn val-btn ${item.validation_status === 'valid' ? 'active-valid' : ''}" data-action="valid">✓</button>
        <button class="icon-btn val-btn ${item.validation_status === 'invalid' ? 'active-invalid' : ''}" data-action="invalid">✕</button>
        <button class="icon-btn" data-action="expand">${isExpanded ? '▴' : '▾'}</button>
      </div>
    </div>
    <div class="pbox-meta">
      <span class="badge ${item.strength}">${getStrengthLabel(item.strength)}</span>
      <span class="badge">Ratio ${ratioText}x</span>
      <span class="badge meta-hide-comp">Len ${item.len}</span>
      ${metaUpdate}
    </div>
    <div class="pbox-strength-bar"><div class="pbox-strength-fill" style="width:${barPct}%"></div></div>
    <div class="pbox-metrics">
      <div class="metric-row">
        <span class="metric-label">Trigger</span>
        <span class="metric-db">${item.db_trigger.toLocaleString()}</span>
        <input type="number" inputmode="numeric" pattern="[0-9]*" min="0" class="metric-input" placeholder="Act"
          data-pattern="${escapeAttr(item.pattern)}" data-act-field="actual_trigger"
          value="${item.actual_trigger !== null ? item.actual_trigger : ''}" />
        ${renderCmpBadge(item.trigCmp)}
      </div>
      <div class="metric-row">
        <span class="metric-label">Solve</span>
        <span class="metric-db">${item.db_solve.toLocaleString()}</span>
        <input type="number" inputmode="numeric" pattern="[0-9]*" min="0" class="metric-input" placeholder="Act"
          data-pattern="${escapeAttr(item.pattern)}" data-act-field="actual_solve"
          value="${item.actual_solve !== null ? item.actual_solve : ''}" />
        ${renderCmpBadge(item.solveCmp)}
      </div>
    </div>
  `;
  wrapper.appendChild(box);
  if (isExpanded) wrapper.appendChild(buildDetailPanel(item.pattern));
  return wrapper;
}

function buildDetailPanel(pattern) {
  const detail = document.createElement('div');
  detail.className = 'pattern-detail';
  const { triggerWords, solveWords } = findPatternWords(appState.words, pattern);
  const MAX_SHOW = 250, trigSlice = triggerWords.slice(0, MAX_SHOW), solSlice = solveWords.slice(0, MAX_SHOW);
  detail.innerHTML = `
    <div class="detail-cols">
      <div>
        <div class="detail-head">
          <strong>Trigger Words (${triggerWords.length.toLocaleString()})</strong>
          <button class="btn btn-xs btn-ghost" data-action="copy-trigger-words" data-pattern="${escapeAttr(pattern)}">Copy Words</button>
        </div>
        <div class="word-list-box">
          ${trigSlice.length ? trigSlice.map((w) => `<span class="word-chip">${escapeHtml(w)}</span>`).join('') : '<span class="muted small">Tidak ada kata di kamus</span>'}
          ${triggerWords.length > MAX_SHOW ? `<span class="muted small">+${(triggerWords.length - MAX_SHOW).toLocaleString()} lagi...</span>` : ''}
        </div>
      </div>
      <div>
        <div class="detail-head">
          <strong>Solve Words (${solveWords.length.toLocaleString()})</strong>
          <button class="btn btn-xs btn-ghost" data-action="copy-solve-words" data-pattern="${escapeAttr(pattern)}">Copy Words</button>
        </div>
        <div class="word-list-box">
          ${solSlice.length ? solSlice.map((w) => `<span class="word-chip">${escapeHtml(w)}</span>`).join('') : '<span class="muted small">Tidak ada kata di kamus</span>'}
          ${solveWords.length > MAX_SHOW ? `<span class="muted small">+${(solveWords.length - MAX_SHOW).toLocaleString()} lagi...</span>` : ''}
        </div>
      </div>
    </div>
  `;
  return detail;
}

function renderPaginationControls(page, totalPages) {
  const container = document.getElementById('pagButtons'), btns = [];
  btns.push(`<button class="pag-btn" data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>Previous</button>`);
  const pages = new Set([1, totalPages, page, page - 1, page + 1, page - 2, page + 2]);
  const sorted = [...pages].filter((p) => p >= 1 && p <= totalPages).sort((a, b) => a - b);
  let prev = 0;
  for (const p of sorted) {
    if (prev && p - prev > 1) btns.push(`<span class="muted">...</span>`);
    btns.push(`<button class="pag-btn ${p === page ? 'active' : ''}" data-page="${p}">${p}</button>`);
    prev = p;
  }
  btns.push(`<button class="pag-btn" data-page="${page + 1}" ${page >= totalPages ? 'disabled' : ''}>Next</button>`);
  container.innerHTML = btns.join('');
  document.getElementById('jumpInput').max = totalPages;
}

export function renderDictionaryTab() {
  const isAdmin = appState.profile?.role === 'admin';
  document.getElementById('dictAdminUpload').classList.toggle('hidden', !isAdmin);
  document.getElementById('dictUserNotice').classList.toggle('hidden', isAdmin);
  document.getElementById('btnDeleteDict').classList.toggle('hidden', !isAdmin);
  document.getElementById('backupAdminRestore').classList.toggle('hidden', !isAdmin);
  const v = appState.activeDictVersion;
  document.getElementById('dictSummaryText').textContent = v
    ? `Versi Aktif: v${v.version_number} · Total Kata: ${v.total_words.toLocaleString()} · Diupload oleh ${v.uploaded_by_name} (${new Date(v.created_at).toLocaleString()}) · File: ${v.source_filename || '-'}`
    : 'Belum ada database kamus di server. Admin dapat mengupload file TXT/CSV/JSON.';

  const histEl = document.getElementById('versionHistoryList');
  histEl.innerHTML = !appState.dictVersions.length
    ? '<div class="muted small">Belum ada riwayat versi.</div>'
    : appState.dictVersions.map((ver) => `
      <div class="history-item">
        <div>
          <b>v${ver.version_number}</b> ${ver.is_active ? '<span class="badge strong">AKTIF</span>' : ''} · ${ver.total_words.toLocaleString()} kata (${ver.action_type})
          <div class="muted small">Oleh ${escapeHtml(ver.uploaded_by_name)} · ${new Date(ver.created_at).toLocaleString()} · ${escapeHtml(ver.source_filename || '-')}</div>
        </div>
        ${isAdmin && !ver.is_active ? `<button class="btn btn-xs btn-primary" data-restore-version="${ver.id}">Restore v${ver.version_number}</button>` : ''}
      </div>
    `).join('');
  renderDictionaryWordSearch();
}

export function renderDictionaryWordSearch() {
  const q = (document.getElementById('dictWordSearch').value || '').trim().toUpperCase();
  const resInfo = document.getElementById('dictSearchResultInfo'), resBox = document.getElementById('dictWordResults');
  if (!appState.words.length) { resInfo.textContent = 'Kamus kosong.'; resBox.innerHTML = ''; return; }
  const matches = [];
  if (!q) {
    for (let i = 0; i < Math.min(80, appState.words.length); i++) matches.push(appState.words[i]);
    resInfo.textContent = `Menampilkan ${matches.length} kata pertama dari ${appState.words.length.toLocaleString()} kata.`;
  } else {
    let count = 0;
    for (let i = 0; i < appState.words.length; i++) {
      if (appState.words[i].toUpperCase().includes(q)) { count++; if (matches.length < 150) matches.push(appState.words[i]); }
    }
    resInfo.textContent = `Ditemukan ${count.toLocaleString()} kata mengandung "${q}"${count > 150 ? ' (menampilkan 150 pertama)' : ''}.`;
  }
  resBox.innerHTML = matches.map((w) => `<span class="word-chip">${escapeHtml(w)}</span>`).join('');
}

export function renderTeamAndLogs() {
  const isAdmin = appState.profile?.role === 'admin';
  const feedEl = document.getElementById('activityFeedList');
  feedEl.innerHTML = !appState.activityLogs.length
    ? '<div class="muted small">Belum ada aktivitas tercatat.</div>'
    : appState.activityLogs.slice(0, 30).map((log) => `
      <div class="history-item"><div><b>${escapeHtml(log.detail)}</b><div class="muted small">Updated by ${escapeHtml(log.actor_name)} · ${new Date(log.created_at).toLocaleString()}</div></div></div>
    `).join('');

  const blockedIpSet = new Set((appState.blockedIps || []).map((b) => b.ip_address));
  document.getElementById('teamMembersList').innerHTML = appState.profiles.map((p) => {
    const ipBlocked = p.last_ip && blockedIpSet.has(p.last_ip);
    return `
      <div class="history-item" style="${p.is_blocked ? 'border-color:var(--invalid-border);background:var(--invalid-bg);' : ''}">
        <div>
          <b>${escapeHtml(p.display_name)}</b> <span class="muted small">(@${escapeHtml(p.username)})</span>
          <span class="badge ${p.role === 'admin' ? 'strong' : ''}">${p.role.toUpperCase()}</span>
          ${p.is_blocked ? '<span class="badge dead">DIBLOKIR</span>' : ''}
          ${isAdmin && p.last_ip ? `<div class="muted small">IP: <code>${escapeHtml(p.last_ip)}</code> ${ipBlocked ? '<span class="badge dead">IP DIBLOKIR</span>' : ''}</div>` : ''}
          ${isAdmin && p.is_blocked && p.blocked_reason ? `<div class="muted small">Alasan: ${escapeHtml(p.blocked_reason)}</div>` : ''}
        </div>
        ${isAdmin && p.id !== appState.profile?.id ? `<div style="display:flex;gap:4px;flex-wrap:wrap;">
          <button class="btn btn-xs btn-ghost" data-toggle-role="${p.id}" data-next-role="${p.role === 'admin' ? 'user' : 'admin'}">${p.role === 'admin' ? 'Jadi User' : 'Jadi Admin'}</button>
          <button class="btn btn-xs btn-ghost" data-reset-pw="${p.id}" data-username="${escapeAttr(p.username)}">Reset PW</button>
          <button class="btn btn-xs ${p.is_blocked ? 'btn-primary' : 'btn-danger'}" data-toggle-block="${p.id}" data-next-block="${p.is_blocked ? '0' : '1'}" data-username="${escapeAttr(p.username)}">${p.is_blocked ? 'Unblock User' : 'Blokir User'}</button>
          ${p.last_ip ? `<button class="btn btn-xs ${ipBlocked ? 'btn-primary' : 'btn-danger'}" data-toggle-ip-block="${escapeAttr(p.last_ip)}" data-ip-blocked="${ipBlocked ? '1' : '0'}">${ipBlocked ? 'Unblock IP' : 'Blokir IP'}</button>` : ''}
        </div>` : ''}
      </div>
    `;
  }).join('');

  const blkCard = document.getElementById('blockedIpsCard');
  if (blkCard) {
    blkCard.classList.toggle('hidden', !isAdmin);
    if (isAdmin) {
      const blkEl = document.getElementById('blockedIpsList');
      blkEl.innerHTML = !(appState.blockedIps || []).length
        ? '<div class="muted small">Belum ada IP yang diblokir.</div>'
        : appState.blockedIps.map((b) => `
          <div class="history-item">
            <div>
              <code><b>${escapeHtml(b.ip_address)}</b></code>
              <div class="muted small">${b.reason ? escapeHtml(b.reason) + ' · ' : ''}Oleh ${escapeHtml(b.blocked_by_name)} · ${new Date(b.created_at).toLocaleString()}</div>
            </div>
            <button class="btn btn-xs btn-primary" data-unblock-ip="${escapeAttr(b.ip_address)}">Unblock IP</button>
          </div>
        `).join('');
    }
  }

  if (appState.profile) {
    document.getElementById('currentUserInfo').textContent = `Login sebagai ${appState.profile.display_name} (@${appState.profile.username}) · Role: ${appState.profile.role.toUpperCase()}`;
  }
  document.getElementById('thrDead').value = appState.thresholds.dead;
  document.getElementById('thrNearDead').value = appState.thresholds.near_dead;
  document.getElementById('thrStrong').value = appState.thresholds.strong;
  document.getElementById('thrMedium').value = appState.thresholds.medium;
}

export function renderMultiCopyBar() {
  const bar = document.getElementById('multiCopyBar');
  const sel = appState.selectedPatterns || [];
  if (!sel.length) { bar.classList.add('hidden'); return; }
  bar.classList.remove('hidden');
  document.getElementById('multiCopyCount').textContent = `Terpilih (${sel.length}/5)`;
  document.getElementById('btnCopySelected').textContent = `📋 Copy (${sel.length})`;
  document.getElementById('multiCopySep').value = appState.copySeparator;
  document.getElementById('multiCopyChips').innerHTML = sel.map((pat, i) => `
    <span class="mc-chip">${i + 1}. ${escapeHtml(pat)} <button type="button" data-remove-sel="${escapeAttr(pat)}">×</button></span>
  `).join('');
}

export function escapeHtml(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function escapeAttr(str) { return escapeHtml(str).replace(/'/g, '&#39;'); }
