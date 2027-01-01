import { getSupabaseConfig, saveSupabaseConfig } from './config.js';
import { idbGet, idbSet, enqueueOfflineMutation, getOfflineQueue, removeOfflineMutation } from './db-offline.js';
import {
  initSupabase, signInUser, signUpUser, signOutUser, getSessionAndProfile, fetchAllProfiles, setUserRole,
  fetchActiveDictionaryVersion, fetchDictionaryVersions, fetchDictionaryWords, uploadDictionaryVersion,
  activateDictionaryVersion, fetchActiveScanSnapshot, fetchScanItems, saveScanSnapshot, fetchAllAnnotations,
  rpcUpdateValidation, rpcUpdateActual, rpcUpdatePriority, rpcSyncAnnotationCounts, rpcRestoreAnnotations,
  fetchActivityLogs, subscribeRealtime, unsubscribeRealtime, onAuthEvent, updateOwnPassword,
  sendPasswordResetEmail, rpcSetRecoveryPin, rpcHasRecoveryPin, rpcRecoverPasswordWithPin,
  rpcAdminResetPassword, rpcCheckAndTouchAccess, fetchBlockedIps, rpcSetUserBlocked, rpcBlockIp, rpcUnblockIp
} from './supabase-client.js';
import { runTrapScanWorker, findPatternWords } from './scan-engine.js';
import {
  appState, applyFiltersAndSort, rebuildMergedPatterns, updateSinglePatternInMemory,
  saveThresholds, togglePatternSelection, clearSelectedPatterns
} from './state.js';
import {
  showToast, renderHeaderStatus, renderStats, renderPatternPage,
  renderDictionaryTab, renderDictionaryWordSearch, renderTeamAndLogs, renderMultiCopyBar
} from './ui-render.js';

let authMode = 'login';
let pendingParsedUpload = null;
let pendingBackupData = null;
let lastTapInfo = { pattern: null, time: 0 };
const actualTimers = new Map();

document.addEventListener('DOMContentLoaded', async () => {
  applyAppTheme(localStorage.getItem('lexigen_theme') || 'dark');
  bindEvents();
  updateOnlineStatus();
  const cfg = getSupabaseConfig();
  if (!cfg.url || !cfg.key) { showBackendSetup(); return; }
  try {
    initSupabase();
  } catch (e) {
    showToast('Config Supabase salah: ' + e.message, 'error');
    showBackendSetup();
    return;
  }
  onAuthEvent((event) => {
    if (event === 'PASSWORD_RECOVERY') {
      document.getElementById('authGate').classList.remove('hidden');
      document.getElementById('backendSetupCard').classList.add('hidden');
      document.getElementById('authCard').classList.add('hidden');
      document.getElementById('forgotCard').classList.add('hidden');
      document.getElementById('blockedCard').classList.add('hidden');
      document.getElementById('newPasswordCard').classList.remove('hidden');
      document.getElementById('appWorkspace').classList.add('hidden');
    }
  });
  await checkAuthAndBoot();
});

function updateOnlineStatus() { appState.online = navigator.onLine; renderHeaderStatus(); }

function showBackendSetup() {
  const cfg = getSupabaseConfig();
  document.getElementById('setupSbUrl').value = cfg.url;
  document.getElementById('setupSbKey').value = cfg.key;
  document.getElementById('authGate').classList.remove('hidden');
  document.getElementById('backendSetupCard').classList.remove('hidden');
  document.getElementById('authCard').classList.add('hidden');
  document.getElementById('forgotCard').classList.add('hidden');
  document.getElementById('newPasswordCard').classList.add('hidden');
  document.getElementById('blockedCard').classList.add('hidden');
  document.getElementById('appWorkspace').classList.add('hidden');
}

function showAuthCard() {
  document.getElementById('authGate').classList.remove('hidden');
  document.getElementById('backendSetupCard').classList.add('hidden');
  document.getElementById('authCard').classList.remove('hidden');
  document.getElementById('forgotCard').classList.add('hidden');
  document.getElementById('newPasswordCard').classList.add('hidden');
  document.getElementById('blockedCard').classList.add('hidden');
  document.getElementById('appWorkspace').classList.add('hidden');
}

function showBlockedScreen(access) {
  unsubscribeRealtime();
  document.getElementById('appWorkspace').classList.add('hidden');
  document.getElementById('authGate').classList.remove('hidden');
  document.getElementById('backendSetupCard').classList.add('hidden');
  document.getElementById('authCard').classList.add('hidden');
  document.getElementById('forgotCard').classList.add('hidden');
  document.getElementById('newPasswordCard').classList.add('hidden');
  document.getElementById('blockedCard').classList.remove('hidden');
  const jenis = access.is_user_blocked && access.is_ip_blocked
    ? 'Akun dan IP Anda diblokir.'
    : access.is_ip_blocked ? 'IP Anda diblokir.' : 'Akun Anda diblokir.';
  document.getElementById('blockedReasonText').textContent = `${jenis} Alasan: ${access.reason || '-'}`;
  document.getElementById('blockedIpText').textContent = access.ip ? `IP terdeteksi: ${access.ip}` : '';
}

async function checkAuthAndBoot() {
  try {
    const { session, profile } = await getSessionAndProfile();
    if (!session) { showAuthCard(); return; }
    appState.user = session.user;
    appState.profile = profile || {
      id: session.user.id,
      username: session.user.email.split('@')[0],
      display_name: session.user.email.split('@')[0],
      role: 'user'
    };
    document.getElementById('authGate').classList.add('hidden');
    document.getElementById('appWorkspace').classList.remove('hidden');
    await loadSharedWorkspace();
  } catch (err) {
    if (!navigator.onLine) await bootFromOfflineCache();
    else { showToast(`Gagal memuat sesi: ${err.message}`, 'error'); showAuthCard(); }
  }
}

async function bootFromOfflineCache() {
  const cachedDict = await idbGet('activeDictionary');
  const cachedScan = await idbGet('activeScan');
  const cachedAnn = await idbGet('annotationsSnapshot');
  if (cachedDict) { appState.activeDictVersion = cachedDict.version; appState.words = cachedDict.words || []; }
  if (cachedScan) { appState.activeScanSnapshot = cachedScan.snapshot; appState.scanItems = cachedScan.items || []; }
  if (cachedAnn) appState.annotationsMap = new Map(cachedAnn.map((r) => [r.pattern, r]));
  appState.pendingCount = (await getOfflineQueue()).length;
  rebuildMergedPatterns();
  renderAll();
  showToast('Dimuat dari cache offline lokal.', 'warn');
}

async function loadSharedWorkspace() {
  renderHeaderStatus();
  appState.pendingCount = (await getOfflineQueue()).length;
  if (!navigator.onLine) { await bootFromOfflineCache(); return; }
  try {
    const access = await rpcCheckAndTouchAccess();
    if (!access.allowed) { showBlockedScreen(access); return; }

    await flushOfflineQueue();
    const [dictVer, dictVers, scanSnap, anns, profiles, logs] = await Promise.all([
      fetchActiveDictionaryVersion(), fetchDictionaryVersions(), fetchActiveScanSnapshot(),
      fetchAllAnnotations(), fetchAllProfiles(), fetchActivityLogs(40)
    ]);
    if (appState.profile?.role === 'admin') {
      try { appState.blockedIps = await fetchBlockedIps(); } catch { appState.blockedIps = []; }
    } else appState.blockedIps = [];

    appState.activeDictVersion = dictVer; appState.dictVersions = dictVers;
    appState.activeScanSnapshot = scanSnap; appState.profiles = profiles; appState.activityLogs = logs;
    appState.annotationsMap = new Map(anns.map((r) => [r.pattern, r]));
    await idbSet('annotationsSnapshot', anns);

    if (dictVer) {
      const cachedDict = await idbGet('activeDictionary');
      if (cachedDict?.version?.id === dictVer.id && Array.isArray(cachedDict.words)) appState.words = cachedDict.words;
      else {
        showToast(`Mengunduh kamus v${dictVer.version_number} (${dictVer.total_words.toLocaleString()} kata)...`, 'info');
        appState.words = await fetchDictionaryWords(dictVer.id);
        await idbSet('activeDictionary', { version: dictVer, words: appState.words });
      }
    } else appState.words = [];

    if (scanSnap) {
      document.getElementById('scanMinLen').value = scanSnap.min_len;
      document.getElementById('scanMaxLen').value = scanSnap.max_len;
      document.getElementById('scanMode').value = scanSnap.scan_mode;
      const cachedScan = await idbGet('activeScan');
      if (cachedScan?.snapshot?.id === scanSnap.id && Array.isArray(cachedScan.items)) appState.scanItems = cachedScan.items;
      else {
        appState.scanItems = await fetchScanItems(scanSnap.id);
        await idbSet('activeScan', { snapshot: scanSnap, items: appState.scanItems });
      }
    } else appState.scanItems = [];

    rebuildMergedPatterns();
    renderAll();
    setupRealtime();
  } catch (err) {
    showToast(`Error sinkronisasi: ${err.message}`, 'error');
    await bootFromOfflineCache();
  }
}

function renderAll() {
  renderHeaderStatus(); renderStats(); renderPatternPage(); renderMultiCopyBar();
  renderDictionaryTab(); renderTeamAndLogs(); refreshRecoveryStatus();
}

async function refreshRecoveryStatus() {
  const badge = document.getElementById('recoveryPinBadge');
  if (!badge || !appState.user || !navigator.onLine) return;
  try {
    const has = await rpcHasRecoveryPin();
    badge.innerHTML = has
      ? 'Status Recovery PIN: <b style="color:var(--green-text)">Sudah diatur ✓</b>'
      : 'Status Recovery PIN: <b style="color:var(--amber-text)">Belum diatur ⚠ (segera isi di bawah agar bisa reset jika lupa password)</b>';
  } catch {}
}

function setupRealtime() {
  subscribeRealtime({
    onStatusChange: (status) => {
      appState.realtimeStatus = status;
      renderHeaderStatus();
      if (status === 'SUBSCRIBED') flushOfflineQueue();
    },
    onAnnotationChange: async (payload) => {
      if (payload.eventType === 'DELETE' && payload.old?.pattern) {
        appState.annotationsMap.delete(payload.old.pattern);
        rebuildMergedPatterns();
      } else if (payload.new?.pattern) {
        updateSinglePatternInMemory(payload.new);
        await idbSet('annotationsSnapshot', [...appState.annotationsMap.values()]);
      }
      renderStats(); renderPatternPage();
    },
    onDictionaryVersionChange: async (payload) => {
      appState.dictVersions = await fetchDictionaryVersions();
      if (payload.new?.is_active && payload.new.id !== appState.activeDictVersion?.id) {
        appState.activeDictVersion = payload.new;
        showToast(`Kamus diperbarui ke v${payload.new.version_number} oleh ${payload.new.uploaded_by_name}.`, 'info');
        appState.words = await fetchDictionaryWords(payload.new.id);
        await idbSet('activeDictionary', { version: payload.new, words: appState.words });
        rebuildMergedPatterns(); renderAll();
      } else renderDictionaryTab();
    },
    onScanSnapshotChange: async (payload) => {
      if (payload.new?.is_active && payload.new.id !== appState.activeScanSnapshot?.id) {
        appState.activeScanSnapshot = payload.new;
        showToast(`Hasil scan baru (${payload.new.total_patterns.toLocaleString()} pattern) oleh ${payload.new.created_by_name}`, 'info');
        appState.scanItems = await fetchScanItems(payload.new.id);
        await idbSet('activeScan', { snapshot: payload.new, items: appState.scanItems });
        rebuildMergedPatterns(); renderAll();
      }
    },
    onActivityLog: (row) => {
      appState.activityLogs.unshift(row);
      if (appState.activityLogs.length > 50) appState.activityLogs.pop();
      renderTeamAndLogs();
    },
    onProfilesChange: async () => {
      try {
        const access = await rpcCheckAndTouchAccess();
        if (!access.allowed) { showBlockedScreen(access); return; }
        appState.profiles = await fetchAllProfiles();
        const me = appState.profiles.find((p) => p.id === appState.user?.id);
        if (me) appState.profile = me;
        if (appState.profile?.role === 'admin') appState.blockedIps = await fetchBlockedIps();
        renderHeaderStatus(); renderDictionaryTab(); renderTeamAndLogs();
      } catch {}
    },
    onBlockedIpsChange: async () => {
      try {
        const access = await rpcCheckAndTouchAccess();
        if (!access.allowed) { showBlockedScreen(access); return; }
        if (appState.profile?.role === 'admin') {
          appState.blockedIps = await fetchBlockedIps();
          renderTeamAndLogs();
        }
      } catch {}
    }
  });
}
async function flushOfflineQueue() {
  if (!navigator.onLine) return;
  const queue = await getOfflineQueue();
  if (!queue.length) { appState.pendingCount = 0; renderHeaderStatus(); return; }
  for (const item of queue) {
    try {
      if (item.type === 'validation') {
        const res = await rpcUpdateValidation(item.pattern, item.status, item.db_trigger, item.db_solve, item.expectedVersion);
        if (res?.row) updateSinglePatternInMemory(res.row);
      } else if (item.type === 'actual') {
        const res = await rpcUpdateActual(item.pattern, item.field, item.value, item.db_trigger, item.db_solve, item.expectedVersion);
        if (res?.row) updateSinglePatternInMemory(res.row);
      } else if (item.type === 'priority') {
        const res = await rpcUpdatePriority(item.pattern, item.is_priority, item.db_trigger, item.db_solve);
        if (res?.row) updateSinglePatternInMemory(res.row);
      }
      await removeOfflineMutation(item.qid);
    } catch { break; }
  }
  const rem = await getOfflineQueue();
  appState.pendingCount = rem.length;
  if (rem.length === 0) showToast('Perubahan offline tersinkron!', 'success');
  renderAll();
}

async function handleValidationChange(pattern, nextStatus) {
  const item = appState.mergedPatterns.find((p) => p.pattern === pattern);
  if (!item) return;
  const expectedVer = item.version;
  updateSinglePatternInMemory({
    pattern, db_trigger: item.db_trigger, db_solve: item.db_solve, validation_status: nextStatus,
    actual_trigger: item.actual_trigger, actual_solve: item.actual_solve, is_priority: item.is_priority,
    updated_by_name: appState.profile?.display_name || 'You', updated_at: new Date().toISOString(), version: expectedVer
  });
  renderStats(); renderPatternPage();

  const queueMut = async () => {
    await enqueueOfflineMutation({ type: 'validation', pattern, status: nextStatus, db_trigger: item.db_trigger, db_solve: item.db_solve, expectedVersion: expectedVer });
    appState.pendingCount++; renderHeaderStatus();
  };
  if (!navigator.onLine) { await queueMut(); return; }
  try {
    const res = await rpcUpdateValidation(pattern, nextStatus, item.db_trigger, item.db_solve, expectedVer);
    if (res?.conflict) showToast(`Conflict resolved pada ${pattern}: sebelumnya oleh ${res.prev_by}`, 'warn');
    if (res?.row) { updateSinglePatternInMemory(res.row); await idbSet('annotationsSnapshot', [...appState.annotationsMap.values()]); renderStats(); renderPatternPage(); }
  } catch { await queueMut(); }
}

async function handleActualChange(pattern, field, rawVal) {
  const item = appState.mergedPatterns.find((p) => p.pattern === pattern);
  if (!item) return;
  const trimmed = String(rawVal).trim();
  const parsed = trimmed === '' ? null : Math.max(0, parseInt(trimmed, 10));
  if (trimmed !== '' && Number.isNaN(parsed)) return;
  const expectedVer = item.version;
  updateSinglePatternInMemory({
    pattern, db_trigger: item.db_trigger, db_solve: item.db_solve, validation_status: item.validation_status,
    actual_trigger: field === 'actual_trigger' ? parsed : item.actual_trigger,
    actual_solve: field === 'actual_solve' ? parsed : item.actual_solve,
    is_priority: item.is_priority, updated_by_name: appState.profile?.display_name || 'You',
    updated_at: new Date().toISOString(), version: expectedVer
  });
  renderStats(); renderPatternPage();

  const queueMut = async () => {
    await enqueueOfflineMutation({ type: 'actual', pattern, field, value: parsed, db_trigger: item.db_trigger, db_solve: item.db_solve, expectedVersion: expectedVer });
    appState.pendingCount++; renderHeaderStatus();
  };
  if (!navigator.onLine) { await queueMut(); return; }
  try {
    const res = await rpcUpdateActual(pattern, field, parsed, item.db_trigger, item.db_solve, expectedVer);
    if (res?.conflict) showToast(`Conflict pada ${pattern}: sebelumnya oleh ${res.prev_by}`, 'warn');
    if (res?.row) { updateSinglePatternInMemory(res.row); await idbSet('annotationsSnapshot', [...appState.annotationsMap.values()]); renderStats(); renderPatternPage(); }
  } catch { await queueMut(); }
}

async function handlePriorityToggle(pattern) {
  const item = appState.mergedPatterns.find((p) => p.pattern === pattern);
  if (!item) return;
  const nextVal = !item.is_priority;
  updateSinglePatternInMemory({
    pattern, db_trigger: item.db_trigger, db_solve: item.db_solve, validation_status: item.validation_status,
    actual_trigger: item.actual_trigger, actual_solve: item.actual_solve, is_priority: nextVal,
    updated_by_name: appState.profile?.display_name || 'You', updated_at: new Date().toISOString(), version: item.version
  });
  renderStats(); renderPatternPage();

  const queueMut = async () => {
    await enqueueOfflineMutation({ type: 'priority', pattern, is_priority: nextVal, db_trigger: item.db_trigger, db_solve: item.db_solve });
    appState.pendingCount++; renderHeaderStatus();
  };
  if (!navigator.onLine) { await queueMut(); return; }
  try {
    const res = await rpcUpdatePriority(pattern, nextVal, item.db_trigger, item.db_solve);
    if (res?.row) { updateSinglePatternInMemory(res.row); await idbSet('annotationsSnapshot', [...appState.annotationsMap.values()]); renderStats(); renderPatternPage(); }
  } catch { await queueMut(); }
}

async function copyTextSafe(text) {
  if (navigator.clipboard && window.isSecureContext) { try { await navigator.clipboard.writeText(text); return true; } catch {} }
  const ta = document.createElement('textarea');
  ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select(); ta.setSelectionRange(0, text.length);
  let ok = false; try { ok = document.execCommand('copy'); } catch {}
  document.body.removeChild(ta);
  return ok;
}

async function executeScan() {
  if (!appState.words.length) { showToast('Upload kamus terlebih dahulu di tab Dictionary.', 'warn'); return; }
  const minLen = Math.max(1, parseInt(document.getElementById('scanMinLen').value, 10) || 2);
  const maxLen = Math.max(minLen, parseInt(document.getElementById('scanMaxLen').value, 10) || 7);
  const scanMode = document.getElementById('scanMode').value;
  const btn = document.getElementById('btnRunScan'), progBox = document.getElementById('scanProgressBox');
  const progLabel = document.getElementById('scanProgressLabel'), progPct = document.getElementById('scanProgressPct'), progFill = document.getElementById('scanProgressFill');

  btn.disabled = true; progBox.classList.remove('hidden'); progFill.style.width = '5%';
  try {
    const { items, elapsedMs } = await runTrapScanWorker({
      words: appState.words, minLen, maxLen, scanMode,
      onProgress: (p) => {
        const pct = Math.min(95, Math.round((p.processed / p.total) * 100));
        progFill.style.width = `${pct}%`; progPct.textContent = `${pct}%`;
        progLabel.textContent = p.phase === 'dedup' ? `Deduplikasi ${p.patternsFound.toLocaleString()} kandidat...` : `Memindai ${p.processed.toLocaleString()}/${p.total.toLocaleString()} kata...`;
      }
    });
    appState.scanItems = items;
    if (navigator.onLine && appState.annotationsMap.size > 0) {
      const itemMap = new Map(items.map((x) => [x[0], x])), updates = [];
      for (const pat of appState.annotationsMap.keys()) {
        const f = itemMap.get(pat);
        if (f) updates.push({ pattern: pat, db_trigger: f[1], db_solve: f[2] });
      }
      if (updates.length) await rpcSyncAnnotationCounts(updates);
    }
    if (navigator.onLine) {
      progLabel.textContent = `Menyimpan ${items.length.toLocaleString()} pattern ke server...`;
      const snap = await saveScanSnapshot({
        dictionaryVersionId: appState.activeDictVersion?.id || null, minLen, maxLen, scanMode, items,
        createdByUserId: appState.user.id, createdByName: appState.profile?.display_name || 'User',
        onProgress: (d, t) => { const pct = Math.round((d / t) * 100); progFill.style.width = `${pct}%`; progPct.textContent = `${pct}%`; }
      });
      appState.activeScanSnapshot = snap;
      await idbSet('activeScan', { snapshot: snap, items });
    }
    rebuildMergedPatterns(); renderAll();
    showToast(`Scan selesai (${elapsedMs} ms): ${items.length.toLocaleString()} pattern!`, 'success');
  } catch (err) { showToast(`Scan gagal: ${err.message}`, 'error'); }
  finally { btn.disabled = false; progBox.classList.add('hidden'); }
}

function parseDictionaryFile(filename, text) {
  const lower = filename.toLowerCase();
  let rawList = [], emptyCount = 0;
  if (lower.endsWith('.json')) {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) rawList = parsed.map((x) => (typeof x === 'string' ? x : x?.word || ''));
    else if (Array.isArray(parsed?.words)) rawList = parsed.words;
    else throw new Error('JSON kamus harus berupa array string atau { "words": [...] }');
  } else if (lower.endsWith('.csv')) {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) { emptyCount++; continue; }
      const col = line.split(/[,;]/)[0].replace(/^["']|["']$/g, '').trim();
      if (i === 0 && ['word', 'kata', 'words'].includes(col.toLowerCase())) continue;
      rawList.push(col);
    }
  } else {
    for (const line of text.split(/\r?\n/)) { const w = line.trim(); if (!w) emptyCount++; else rawList.push(w); }
  }
  const seen = new Set(), uniqueWords = [];
  let duplicates = 0;
  for (const r of rawList) {
    const w = String(r ?? '').trim();
    if (!w) emptyCount++;
    else if (seen.has(w)) duplicates++;
    else { seen.add(w); uniqueWords.push(w); }
  }
  const existingSet = new Set(appState.words);
  let toAdd = 0;
  for (const w of uniqueWords) if (!existingSet.has(w)) toAdd++;
  return {
    filename, uniqueWords, emptyCount, duplicates, oldCount: appState.words.length,
    newCount: uniqueWords.length, toAdd, toRemoveIfReplace: appState.words.filter((w) => !seen.has(w)).length
  };
}

async function commitDictionaryUpload(words, filename, actionType) {
  const progBox = document.getElementById('uploadProgressBox'), progFill = document.getElementById('uploadProgressFill'), progPct = document.getElementById('uploadProgressPct');
  progBox.classList.remove('hidden');
  try {
    const newVer = await uploadDictionaryVersion({
      words, filename, actionType, previousVersionId: appState.activeDictVersion?.id || null,
      uploadedByUserId: appState.user.id, uploadedByName: appState.profile?.display_name || 'Admin',
      onProgress: (d, t) => { const pct = Math.round((d / t) * 100); progFill.style.width = `${pct}%`; progPct.textContent = `${pct}%`; }
    });
    appState.activeDictVersion = newVer; appState.words = words;
    appState.dictVersions = await fetchDictionaryVersions();
    await idbSet('activeDictionary', { version: newVer, words });
    pendingParsedUpload = null;
    document.getElementById('uploadPreviewBox').classList.add('hidden');
    document.getElementById('dictFileInput').value = '';
    rebuildMergedPatterns(); renderAll();
    showToast(`Kamus v${newVer.version_number} tersimpan permanen! Klik "Scan & Share" untuk hitung ulang.`, 'success');
  } catch (err) { showToast(`Upload gagal: ${err.message}`, 'error'); }
  finally { progBox.classList.add('hidden'); }
}

function downloadFile(filename, content, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime }), url = URL.createObjectURL(blob), a = document.createElement('a');
  a.href = url; a.download = filename; document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url);
}
function bindEvents() {
  window.addEventListener('online', () => { updateOnlineStatus(); flushOfflineQueue(); });
  window.addEventListener('offline', updateOnlineStatus);

  document.getElementById('btnSaveBackend').addEventListener('click', () => {
    const url = document.getElementById('setupSbUrl').value.trim(), key = document.getElementById('setupSbKey').value.trim();
    if (!url || !key) { showToast('URL dan Anon Key wajib diisi.', 'error'); return; }
    saveSupabaseConfig(url, key);
    try { initSupabase(); } catch (e) { showToast(e.message, 'error'); return; }
    checkAuthAndBoot();
  });
  document.getElementById('btnEditBackend').addEventListener('click', showBackendSetup);

  document.getElementById('authTabLogin').addEventListener('click', () => {
    authMode = 'login'; document.getElementById('authTabLogin').classList.add('active');
    document.getElementById('authTabRegister').classList.remove('active');
    document.getElementById('authDisplayGroup').classList.add('hidden');
    document.getElementById('authRecoveryGroup').classList.add('hidden');
    document.getElementById('authRecoveryPin').required = false;
    document.getElementById('btnAuthSubmit').textContent = 'Login';
  });
  document.getElementById('authTabRegister').addEventListener('click', () => {
    authMode = 'register'; document.getElementById('authTabRegister').classList.add('active');
    document.getElementById('authTabLogin').classList.remove('active');
    document.getElementById('authDisplayGroup').classList.remove('hidden');
    document.getElementById('authRecoveryGroup').classList.remove('hidden');
    document.getElementById('authRecoveryPin').required = true;
    document.getElementById('btnAuthSubmit').textContent = 'Daftar & Masuk';
  });
  document.getElementById('authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('authError'), btn = document.getElementById('btnAuthSubmit');
    errEl.classList.add('hidden'); btn.disabled = true;
    try {
      const u = document.getElementById('authUsername').value, p = document.getElementById('authPassword').value, d = document.getElementById('authDisplayName').value;
      if (authMode === 'login') {
        await signInUser(u, p);
      } else {
        const pin = document.getElementById('authRecoveryPin').value.trim();
        if (pin.length < 6) throw new Error('Recovery PIN minimal 6 karakter/angka');
        await signUpUser(u, p, d);
        try { await rpcSetRecoveryPin(pin); } catch {}
      }
      await checkAuthAndBoot();
    } catch (err) { errEl.textContent = err.message; errEl.classList.remove('hidden'); }
    finally { btn.disabled = false; }
  });
  document.getElementById('btnLogout').addEventListener('click', async () => { unsubscribeRealtime(); await signOutUser(); location.reload(); });
  document.getElementById('btnRetryAccess').addEventListener('click', () => location.reload());
  document.getElementById('btnBlockedLogout').addEventListener('click', async () => { unsubscribeRealtime(); await signOutUser(); location.reload(); });

  document.getElementById('btnOpenForgot').addEventListener('click', () => {
    document.getElementById('authCard').classList.add('hidden');
    document.getElementById('forgotCard').classList.remove('hidden');
  });
  document.getElementById('btnBackToLogin').addEventListener('click', () => {
    document.getElementById('forgotCard').classList.add('hidden');
    document.getElementById('authCard').classList.remove('hidden');
  });
  document.getElementById('forgotTabPin').addEventListener('click', () => {
    document.getElementById('forgotTabPin').classList.add('active');
    document.getElementById('forgotTabEmail').classList.remove('active');
    document.getElementById('forgotPinForm').classList.remove('hidden');
    document.getElementById('forgotEmailForm').classList.add('hidden');
  });
  document.getElementById('forgotTabEmail').addEventListener('click', () => {
    document.getElementById('forgotTabEmail').classList.add('active');
    document.getElementById('forgotTabPin').classList.remove('active');
    document.getElementById('forgotEmailForm').classList.remove('hidden');
    document.getElementById('forgotPinForm').classList.add('hidden');
  });
  document.getElementById('forgotPinForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('fgtPinError'), btn = document.getElementById('btnFgtPinSubmit');
    errEl.classList.add('hidden'); btn.disabled = true;
    try {
      await rpcRecoverPasswordWithPin(
        document.getElementById('fgtPinUser').value,
        document.getElementById('fgtPinCode').value,
        document.getElementById('fgtPinNewPass').value
      );
      showToast('Password berhasil direset! Silakan login.', 'success');
      document.getElementById('forgotPinForm').reset();
      document.getElementById('forgotCard').classList.add('hidden');
      document.getElementById('authCard').classList.remove('hidden');
    } catch (err) { errEl.textContent = err.message; errEl.classList.remove('hidden'); }
    finally { btn.disabled = false; }
  });
  document.getElementById('forgotEmailForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const msgEl = document.getElementById('fgtEmailMsg'), btn = document.getElementById('btnFgtEmailSubmit');
    msgEl.classList.add('hidden'); btn.disabled = true;
    try {
      await sendPasswordResetEmail(document.getElementById('fgtEmailInput').value);
      msgEl.style.color = 'var(--green-text)'; msgEl.textContent = 'Link reset terkirim! Cek email Anda.'; msgEl.classList.remove('hidden');
    } catch (err) {
      msgEl.style.color = 'var(--red-text)'; msgEl.textContent = err.message; msgEl.classList.remove('hidden');
    } finally { btn.disabled = false; }
  });
  document.getElementById('newPassForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('rpError');
    const p1 = document.getElementById('rpNewPassword').value, p2 = document.getElementById('rpConfirmPassword').value;
    if (p1 !== p2) { errEl.textContent = 'Konfirmasi password tidak cocok'; errEl.classList.remove('hidden'); return; }
    try { await updateOwnPassword(p1); showToast('Password baru tersimpan!', 'success'); location.hash = ''; location.reload(); }
    catch (err) { errEl.textContent = err.message; errEl.classList.remove('hidden'); }
  });
  document.getElementById('setPinForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pin = document.getElementById('accRecoveryPin').value.trim();
    if (pin.length < 6) { showToast('Recovery PIN minimal 6 karakter/angka', 'warn'); return; }
    try { await rpcSetRecoveryPin(pin); document.getElementById('accRecoveryPin').value = ''; await refreshRecoveryStatus(); showToast('Recovery PIN disimpan!', 'success'); }
    catch (err) { showToast(`Gagal simpan PIN: ${err.message}`, 'error'); }
  });
  document.getElementById('changePassForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pw = document.getElementById('accNewPass').value;
    if (pw.length < 6) { showToast('Password minimal 6 karakter', 'warn'); return; }
    try { await updateOwnPassword(pw); document.getElementById('accNewPass').value = ''; showToast('Password diubah!', 'success'); }
    catch (err) { showToast(`Gagal ubah password: ${err.message}`, 'error'); }
  });

  document.getElementById('themeSelect').addEventListener('change', (e) => {
    applyAppTheme(e.target.value);
  });
  document.querySelectorAll('.nav-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.nav-tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active'); appState.activeTab = tab.dataset.tab;
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
      document.getElementById(`tab-${tab.dataset.tab}`).classList.remove('hidden');
    });
  });
  document.getElementById('btnAccountMenu').addEventListener('click', () => document.querySelector('.nav-tab[data-tab="team"]').click());

  document.getElementById('btnCompetitive').addEventListener('click', () => {
    appState.competitiveMode = true; document.body.classList.add('competitive-active');
    document.getElementById('competitiveBar').classList.remove('hidden');
    document.querySelector('.nav-tab[data-tab="generator"]').click();
    applyFiltersAndSort(true); renderPatternPage();
  });
  document.getElementById('btnExitCompetitive').addEventListener('click', () => {
    appState.competitiveMode = false; document.body.classList.remove('competitive-active');
    document.getElementById('competitiveBar').classList.add('hidden');
    applyFiltersAndSort(false); renderPatternPage();
  });
  document.getElementById('compSearch').addEventListener('input', (e) => { appState.compFilters.search = e.target.value; applyFiltersAndSort(true); renderPatternPage(); });
  document.getElementById('compQuickFilter').addEventListener('change', (e) => { appState.compFilters.quick = e.target.value; applyFiltersAndSort(true); renderPatternPage(); });
  document.getElementById('compSort').addEventListener('change', (e) => { appState.compFilters.sort = e.target.value; applyFiltersAndSort(true); renderPatternPage(); });

  document.getElementById('toggleScanHeader').addEventListener('click', () => document.getElementById('scanBody').classList.toggle('collapsed'));
  document.getElementById('btnRunScan').addEventListener('click', executeScan);
  document.getElementById('btnToggleFilters').addEventListener('click', () => document.getElementById('filterDrawer').classList.toggle('collapsed'));

  const bindFlt = (id, key, isCheck = false) => {
    const el = document.getElementById(id);
    el.addEventListener(el.tagName === 'SELECT' || isCheck ? 'change' : 'input', () => {
      appState.filters[key] = isCheck ? el.checked : el.value; applyFiltersAndSort(true); renderPatternPage();
    });
  };
  bindFlt('fltSearch', 'search'); bindFlt('fltMinTrigger', 'minTrigger'); bindFlt('fltMinSolve', 'minSolve');
  bindFlt('fltMaxSolve', 'maxSolve'); bindFlt('fltMinLen', 'minLen'); bindFlt('fltMaxLen', 'maxLen');
  bindFlt('fltScanType', 'scanType'); bindFlt('fltValidation', 'validation'); bindFlt('fltComparison', 'comparison');
  bindFlt('fltActualStatus', 'actualStatus'); bindFlt('fltPriority', 'priority'); bindFlt('fltStrength', 'strength');
  bindFlt('fltSort', 'sort'); bindFlt('fltPinPriorityTop', 'pinPriorityTop', true);

  document.getElementById('btnResetFilters').addEventListener('click', () => {
    appState.filters = {
      search: '', minTrigger: '', minSolve: '', maxSolve: '', minLen: '', maxLen: '',
      scanType: 'both', validation: 'all', comparison: 'all', actualStatus: 'all',
      priority: 'all', strength: 'all', sort: 'trigger_desc', pinPriorityTop: true
    };
    ['fltSearch', 'fltMinTrigger', 'fltMinSolve', 'fltMaxSolve', 'fltMinLen', 'fltMaxLen'].forEach((id) => { document.getElementById(id).value = ''; });
    document.getElementById('fltScanType').value = 'both';
    ['fltValidation', 'fltComparison', 'fltActualStatus', 'fltPriority', 'fltStrength'].forEach((id) => { document.getElementById(id).value = 'all'; });
    document.getElementById('fltSort').value = 'trigger_desc'; document.getElementById('fltPinPriorityTop').checked = true;
    applyFiltersAndSort(true); renderPatternPage();
  });

  document.getElementById('statsGrid').addEventListener('click', (e) => {
    const chip = e.target.closest('.stat-chip');
    if (!chip) return;
    document.querySelectorAll('.stat-chip').forEach((c) => c.classList.remove('active'));
    chip.classList.add('active');
    const st = chip.dataset.stat;
    appState.filters.validation = 'all'; appState.filters.comparison = 'all';
    appState.filters.actualStatus = 'all'; appState.filters.priority = 'all';
    if (['valid', 'invalid', 'untested'].includes(st)) appState.filters.validation = st;
    if (['match', 'mismatch'].includes(st)) appState.filters.comparison = st;
    if (['entered', 'not_entered'].includes(st)) appState.filters.actualStatus = st;
    if (st === 'priority') appState.filters.priority = 'only';
    document.getElementById('fltValidation').value = appState.filters.validation;
    document.getElementById('fltComparison').value = appState.filters.comparison;
    document.getElementById('fltActualStatus').value = appState.filters.actualStatus;
    document.getElementById('fltPriority').value = appState.filters.priority;
    applyFiltersAndSort(true); renderPatternPage();
  });

  document.getElementById('pageSizeSelect').addEventListener('change', (e) => {
    appState.pagination.pageSize = Number(e.target.value); appState.pagination.page = 1; renderPatternPage();
  });
  document.getElementById('pagButtons').addEventListener('click', (e) => {
    const btn = e.target.closest('.pag-btn');
    if (!btn || btn.disabled) return;
    appState.pagination.page = Number(btn.dataset.page); renderPatternPage(); window.scrollTo({ top: 0, behavior: 'smooth' });
  });
  document.getElementById('jumpForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const totalPages = Math.max(1, Math.ceil(appState.filteredPatterns.length / appState.pagination.pageSize));
    const val = parseInt(document.getElementById('jumpInput').value, 10);
    if (!Number.isNaN(val) && val >= 1 && val <= totalPages) {
      appState.pagination.page = val; renderPatternPage(); window.scrollTo({ top: 0, behavior: 'smooth' });
    } else showToast(`Halaman harus 1 - ${totalPages}`, 'warn');
  });

  document.getElementById('multiCopySep').addEventListener('change', (e) => {
    appState.copySeparator = e.target.value; localStorage.setItem('lexigen_copy_sep', e.target.value);
  });
  document.getElementById('multiCopyChips').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove-sel]');
    if (!btn) return;
    togglePatternSelection(btn.dataset.removeSel); renderPatternPage(); renderMultiCopyBar();
  });
  document.getElementById('btnClearSelected').addEventListener('click', () => {
    clearSelectedPatterns(); renderPatternPage(); renderMultiCopyBar();
  });
  document.getElementById('btnCopySelected').addEventListener('click', async () => {
    if (!appState.selectedPatterns.length) return;
    const sep = appState.copySeparator === 'comma' ? ', ' : appState.copySeparator === 'space' ? ' ' : '\n';
    await copyTextSafe(appState.selectedPatterns.join(sep));
    showToast(`${appState.selectedPatterns.length} pattern disalin!`, 'success');
  });
  const patList = document.getElementById('patternList');
  patList.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]');
    if (btn) {
      const action = btn.dataset.action, box = btn.closest('.pattern-item'), pattern = btn.dataset.pattern || box?.dataset.pattern;
      if (!pattern) return;
      if (action === 'select-copy') {
        const res = togglePatternSelection(pattern);
        if (res.status === 'limit') showToast('Maksimal 5 pattern yang bisa dipilih!', 'warn');
        renderPatternPage(); renderMultiCopyBar(); return;
      }
      if (action === 'copy') {
        if (await copyTextSafe(pattern)) {
          const origHtml = btn.innerHTML;
          btn.textContent = '✓'; btn.classList.add('copied');
          setTimeout(() => { btn.innerHTML = origHtml; btn.classList.remove('copied'); }, 1100);
        }
        return;
      }
      if (action === 'valid') return handleValidationChange(pattern, 'valid');
      if (action === 'invalid') return handleValidationChange(pattern, 'invalid');
      if (action === 'pin') return handlePriorityToggle(pattern);
      if (action === 'expand') {
        appState.expandedPatterns.has(pattern) ? appState.expandedPatterns.delete(pattern) : appState.expandedPatterns.add(pattern);
        return renderPatternPage();
      }
      if (action === 'copy-trigger-words' || action === 'copy-solve-words') {
        const { triggerWords, solveWords } = findPatternWords(appState.words, pattern);
        const words = action === 'copy-trigger-words' ? triggerWords : solveWords;
        await copyTextSafe(words.join('\n'));
        return showToast(`${words.length.toLocaleString()} kata disalin.`, 'success');
      }
    }
    if (e.target.closest('input') || e.target.closest('button') || e.target.closest('.pattern-detail')) return;
    const pbox = e.target.closest('.pattern-box');
    if (pbox) {
      const pat = pbox.dataset.pattern, now = Date.now();
      if (lastTapInfo.pattern === pat && now - lastTapInfo.time < 320) {
        lastTapInfo = { pattern: null, time: 0 }; handleValidationChange(pat, 'neutral');
      } else lastTapInfo = { pattern: pat, time: now };
    }
  });

  patList.addEventListener('input', (e) => {
    const inp = e.target;
    if (!inp.dataset?.actField) return;
    const key = `${inp.dataset.pattern}::${inp.dataset.actField}`;
    if (actualTimers.has(key)) clearTimeout(actualTimers.get(key));
    actualTimers.set(key, setTimeout(() => { actualTimers.delete(key); handleActualChange(inp.dataset.pattern, inp.dataset.actField, inp.value); }, 550));
  });
  patList.addEventListener('change', (e) => {
    const inp = e.target;
    if (!inp.dataset?.actField) return;
    const key = `${inp.dataset.pattern}::${inp.dataset.actField}`;
    if (actualTimers.has(key)) { clearTimeout(actualTimers.get(key)); actualTimers.delete(key); }
    handleActualChange(inp.dataset.pattern, inp.dataset.actField, inp.value);
  });

  document.getElementById('dictFileInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      pendingParsedUpload = parseDictionaryFile(file.name, await file.text());
      document.getElementById('upFileName').textContent = file.name;
      document.getElementById('upPreviewStats').innerHTML = `
        <div>Kamus Lama: <b>${pendingParsedUpload.oldCount.toLocaleString()}</b></div>
        <div>Kamus Baru (Unik): <b>${pendingParsedUpload.newCount.toLocaleString()}</b></div>
        <div>Kata Baru Ditambah: <b>+${pendingParsedUpload.toAdd.toLocaleString()}</b></div>
        <div>Dihapus jika Replace: <b>${pendingParsedUpload.toRemoveIfReplace.toLocaleString()}</b></div>
        <div>Duplicate Diabaikan: <b>${pendingParsedUpload.duplicates.toLocaleString()}</b></div>
        <div>Baris Kosong: <b>${pendingParsedUpload.emptyCount.toLocaleString()}</b></div>`;
      document.getElementById('uploadPreviewBox').classList.remove('hidden');
    } catch (err) { showToast(`Gagal membaca file: ${err.message}`, 'error'); }
  });
  document.getElementById('btnCancelUpload').addEventListener('click', () => {
    pendingParsedUpload = null; document.getElementById('uploadPreviewBox').classList.add('hidden'); document.getElementById('dictFileInput').value = '';
  });
  document.getElementById('btnConfirmMerge').addEventListener('click', async () => {
    if (!pendingParsedUpload) return;
    const mergedSet = new Set(appState.words);
    for (const w of pendingParsedUpload.uniqueWords) mergedSet.add(w);
    await commitDictionaryUpload([...mergedSet], pendingParsedUpload.filename, 'merge');
  });
  document.getElementById('btnConfirmReplace').addEventListener('click', () => {
    if (!pendingParsedUpload) return;
    document.getElementById('replaceModalDetails').innerHTML = `
      <div>• Database lama: <b>${pendingParsedUpload.oldCount.toLocaleString()}</b></div>
      <div>• Database baru: <b>${pendingParsedUpload.newCount.toLocaleString()}</b></div>
      <div>• Ditambahkan: <b>${pendingParsedUpload.toAdd.toLocaleString()}</b></div>
      <div>• Dihapus: <b>${pendingParsedUpload.toRemoveIfReplace.toLocaleString()}</b></div>
      <div>• Duplicate: <b>${pendingParsedUpload.duplicates.toLocaleString()}</b></div>`;
    document.getElementById('chkConfirmReplace').checked = false;
    document.getElementById('btnFinalReplace').disabled = true;
    document.getElementById('replaceConfirmModal').classList.remove('hidden');
  });
  document.getElementById('chkConfirmReplace').addEventListener('change', (e) => { document.getElementById('btnFinalReplace').disabled = !e.target.checked; });
  document.getElementById('btnCloseReplaceModal').addEventListener('click', () => { document.getElementById('replaceConfirmModal').classList.add('hidden'); });
  document.getElementById('btnFinalReplace').addEventListener('click', async () => {
    document.getElementById('replaceConfirmModal').classList.add('hidden');
    if (pendingParsedUpload) await commitDictionaryUpload(pendingParsedUpload.uniqueWords, pendingParsedUpload.filename, 'replace');
  });

  document.getElementById('dictWordSearch').addEventListener('input', renderDictionaryWordSearch);
  document.getElementById('btnExportDictTxt').addEventListener('click', () => downloadFile('lexigen-dictionary.txt', appState.words.join('\n')));
  document.getElementById('btnExportDictJson').addEventListener('click', () => downloadFile('lexigen-dictionary.json', JSON.stringify(appState.words, null, 2), 'application/json'));
  document.getElementById('btnDeleteDict').addEventListener('click', async () => {
    if (prompt('Ketik HAPUS untuk mengosongkan database aktif:') === 'HAPUS') await commitDictionaryUpload([], 'cleared', 'clear');
  });
  document.getElementById('versionHistoryList').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-restore-version]');
    if (!btn || !confirm('Restore kamus ke versi ini untuk semua user?')) return;
    try {
      const ver = await activateDictionaryVersion(btn.dataset.restoreVersion);
      appState.activeDictVersion = ver; appState.dictVersions = await fetchDictionaryVersions();
      appState.words = await fetchDictionaryWords(ver.id);
      await idbSet('activeDictionary', { version: ver, words: appState.words });
      rebuildMergedPatterns(); renderAll(); showToast(`Berhasil rollback ke v${ver.version_number}!`, 'success');
    } catch (err) { showToast(`Gagal restore: ${err.message}`, 'error'); }
  });

  document.getElementById('expTrapCsv').addEventListener('click', () => {
    const hdr = 'pattern,db_trigger,db_solve,actual_trigger,actual_solve,trigger_status,solve_status,validation,priority,strength,ratio,updated_by\n';
    const rows = appState.filteredPatterns.map((p) => [`"${p.pattern.replace(/"/g, '""')}"`, p.db_trigger, p.db_solve, p.actual_trigger ?? '', p.actual_solve ?? '', p.trigCmp.state, p.solveCmp.state, p.validation_status, p.is_priority, p.strength, p.ratio.toFixed(2), `"${(p.updated_by_name || '').replace(/"/g, '""')}"`].join(',')).join('\n');
    downloadFile('lexigen-traps.csv', hdr + rows, 'text/csv;charset=utf-8');
  });
  document.getElementById('expTrapTxt').addEventListener('click', () => {
    downloadFile('lexigen-traps.txt', appState.filteredPatterns.map((p) => `${p.pattern}\tT:${p.db_trigger}(${p.actual_trigger ?? '-'})\tS:${p.db_solve}(${p.actual_solve ?? '-'})\t[${p.validation_status}]${p.is_priority ? ' ★' : ''}`).join('\n'));
  });
  document.getElementById('expValJson').addEventListener('click', () => downloadFile('lexigen-validations.json', JSON.stringify([...appState.annotationsMap.values()], null, 2), 'application/json'));
  document.getElementById('expFullDictTxt').addEventListener('click', () => downloadFile('lexigen-full-dictionary.txt', appState.words.join('\n')));

  document.getElementById('btnDownloadFullBackup').addEventListener('click', () => {
    downloadFile(`lexigen-full-backup-${Date.now()}.json`, JSON.stringify({
      backup_format: 'lexigen_full_backup_v1', exported_at: new Date().toISOString(),
      dictionary_version: appState.activeDictVersion, words: appState.words,
      scan_snapshot: appState.activeScanSnapshot, scan_items: appState.scanItems,
      annotations: [...appState.annotationsMap.values()], thresholds: appState.thresholds
    }), 'application/json');
  });

  document.getElementById('restoreBackupInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (parsed.backup_format !== 'lexigen_full_backup_v1' || !Array.isArray(parsed.words)) throw new Error('Format backup tidak valid.');
      pendingBackupData = parsed; document.getElementById('btnRunRestoreBackup').classList.remove('hidden');
      showToast(`Backup siap direstore: ${parsed.words.length.toLocaleString()} kata.`, 'info');
    } catch (err) { showToast(`Backup tidak valid: ${err.message}`, 'error'); }
  });

  document.getElementById('btnRunRestoreBackup').addEventListener('click', async () => {
    if (!pendingBackupData || !confirm('Restore Full Backup ke database shared?')) return;
    try {
      await commitDictionaryUpload(pendingBackupData.words, 'full-backup-restore.json', 'backup');
      if (Array.isArray(pendingBackupData.annotations) && pendingBackupData.annotations.length) await rpcRestoreAnnotations(pendingBackupData.annotations);
      if (Array.isArray(pendingBackupData.scan_items) && pendingBackupData.scan_items.length) {
        const m = pendingBackupData.scan_snapshot || {};
        await saveScanSnapshot({
          dictionaryVersionId: appState.activeDictVersion?.id || null, minLen: m.min_len || 2, maxLen: m.max_len || 7,
          scanMode: m.scan_mode || 'both', items: pendingBackupData.scan_items,
          createdByUserId: appState.user.id, createdByName: appState.profile?.display_name || 'Admin'
        });
      }
      if (pendingBackupData.thresholds) { appState.thresholds = pendingBackupData.thresholds; saveThresholds(appState.thresholds); }
      await loadSharedWorkspace(); showToast('Full Backup berhasil direstore!', 'success');
    } catch (err) { showToast(`Gagal restore backup: ${err.message}`, 'error'); }
  });

  document.getElementById('btnSaveThresholds').addEventListener('click', () => {
    appState.thresholds = {
      dead: Math.max(0, Number(document.getElementById('thrDead').value) || 0),
      near_dead: Math.max(0, Number(document.getElementById('thrNearDead').value) || 1),
      strong: Math.max(1, Number(document.getElementById('thrStrong').value) || 5),
      medium: Math.max(1, Number(document.getElementById('thrMedium').value) || 20)
    };
    saveThresholds(appState.thresholds); rebuildMergedPatterns(); renderPatternPage();
    showToast('Threshold diperbarui.', 'success');
  });

  document.getElementById('teamMembersList').addEventListener('click', async (e) => {
    const blkUserBtn = e.target.closest('[data-toggle-block]');
    if (blkUserBtn) {
      const nextBlock = blkUserBtn.dataset.nextBlock === '1', uname = blkUserBtn.dataset.username;
      let reason = '';
      if (nextBlock) {
        const r = prompt(`Alasan blokir @${uname} (boleh dikosongkan):`, 'Melanggar aturan');
        if (r === null) return;
        reason = r;
      }
      try {
        await rpcSetUserBlocked(blkUserBtn.dataset.toggleBlock, nextBlock, reason);
        appState.profiles = await fetchAllProfiles(); renderTeamAndLogs();
        showToast(nextBlock ? `@${uname} berhasil diblokir!` : `Blokir @${uname} dibuka!`, 'success');
      } catch (err) { showToast(`Gagal: ${err.message}`, 'error'); }
      return;
    }
    const blkIpBtn = e.target.closest('[data-toggle-ip-block]');
    if (blkIpBtn) {
      const ip = blkIpBtn.dataset.toggleIpBlock, isBlocked = blkIpBtn.dataset.ipBlocked === '1';
      try {
        if (isBlocked) { await rpcUnblockIp(ip); showToast(`IP ${ip} di-unblock!`, 'success'); }
        else {
          const r = prompt(`Alasan blokir IP ${ip} (boleh kosong):`, 'Penyalahgunaan');
          if (r === null) return;
          await rpcBlockIp(ip, r); showToast(`IP ${ip} diblokir!`, 'success');
        }
        appState.blockedIps = await fetchBlockedIps(); renderTeamAndLogs();
      } catch (err) { showToast(`Gagal: ${err.message}`, 'error'); }
      return;
    }
    const rstBtn = e.target.closest('[data-reset-pw]');
    if (rstBtn) {
      const uname = rstBtn.dataset.username;
      const newPw = prompt(`Masukkan password baru sementara untuk @${uname} (min 6 karakter):`);
      if (!newPw || newPw.length < 6) { if (newPw !== null) showToast('Password minimal 6 karakter', 'warn'); return; }
      try { await rpcAdminResetPassword(rstBtn.dataset.resetPw, newPw); showToast(`Password @${uname} direset!`, 'success'); }
      catch (err) { showToast(`Gagal reset password: ${err.message}`, 'error'); }
      return;
    }
    const btn = e.target.closest('[data-toggle-role]');
    if (!btn) return;
    try {
      await setUserRole(btn.dataset.toggleRole, btn.dataset.nextRole);
      appState.profiles = await fetchAllProfiles(); renderTeamAndLogs(); showToast('Role diperbarui.', 'success');
    } catch (err) { showToast(`Gagal ubah role: ${err.message}`, 'error'); }
  });

  document.getElementById('blockIpForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const ip = document.getElementById('inpBlockIp').value.trim(), reason = document.getElementById('inpBlockIpReason').value.trim();
    if (!ip) return;
    try {
      await rpcBlockIp(ip, reason); document.getElementById('blockIpForm').reset();
      appState.blockedIps = await fetchBlockedIps(); renderTeamAndLogs(); showToast(`IP ${ip} diblokir!`, 'success');
    } catch (err) { showToast(`Gagal blokir IP: ${err.message}`, 'error'); }
  });

  document.getElementById('blockedIpsList').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-unblock-ip]');
    if (!btn) return;
    try {
      await rpcUnblockIp(btn.dataset.unblockIp);
      appState.blockedIps = await fetchBlockedIps(); renderTeamAndLogs();
      showToast(`IP ${btn.dataset.unblockIp} di-unblock!`, 'success');
    } catch (err) { showToast(`Gagal unblock IP: ${err.message}`, 'error'); }
  });
}


function applyAppTheme(theme) {
  const valid = ['dark', 'light', 'retro-sage', 'zine-lilac', 'botanical-gold'];
  const chosen = valid.includes(theme) ? theme : 'dark';
  document.documentElement.setAttribute('data-theme', chosen);
  localStorage.setItem('lexigen_theme', chosen);
  const sel = document.getElementById('themeSelect');
  if (sel) sel.value = chosen;
  const metaColors = {
    'dark': '#0f1419',
    'light': '#f3f5f8',
    'retro-sage': '#111510',
    'botanical-gold': '#0e1b16',
    'zine-lilac': '#100f14'
  };
  const m = document.querySelector('meta[name="theme-color"]');
  if (m) m.setAttribute('content', metaColors[chosen] || '#0f1419');
}
