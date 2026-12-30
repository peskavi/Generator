import { getSupabaseConfig } from './config.js';

let client = null;
let realtimeChannel = null;

export function initSupabase() {
  const { url, key } = getSupabaseConfig();
  if (!url || !key || !window.supabase) { client = null; return null; }
  client = window.supabase.createClient(url, key, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    realtime: { params: { eventsPerSecond: 15 } }
  });
  return client;
}

export function getClient() { return client; }

function normalizeEmailFromInput(usernameOrEmail) {
  const s = usernameOrEmail.trim();
  if (s.includes('@')) return s.toLowerCase();
  const clean = s.toLowerCase().replace(/[^a-z0-9._-]/g, '');
  return `${clean || 'user'}@lexigen.app`;
}

export async function signInUser(usernameOrEmail, password) {
  const email = normalizeEmailFromInput(usernameOrEmail);
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error) throw error;
  return data;
}

export async function signUpUser(usernameOrEmail, password, displayName) {
  const raw = usernameOrEmail.trim();
  const email = normalizeEmailFromInput(raw);
  const username = raw.includes('@') ? raw.split('@')[0] : raw;
  const { data, error } = await client.auth.signUp({
    email, password,
    options: { data: { username, display_name: (displayName || username).trim() } }
  });
  if (error) throw error;
  return data;
}

export async function signOutUser() { if (client) await client.auth.signOut(); }

export async function getSessionAndProfile() {
  const { data: { session } } = await client.auth.getSession();
  if (!session) return { session: null, profile: null };
  const { data: profile, error } = await client.from('user_profiles').select('*').eq('id', session.user.id).maybeSingle();
  if (error) throw error;
  return { session, profile };
}

export async function fetchAllProfiles() {
  const { data, error } = await client.from('user_profiles').select('*').order('created_at', { ascending: true });
  if (error) throw error;
  return data || [];
}

export async function setUserRole(userId, role) {
  const { data, error } = await client.rpc('rpc_set_user_role', { p_user_id: userId, p_role: role });
  if (error) throw error;
  return data;
}

export async function fetchActiveDictionaryVersion() {
  const { data, error } = await client.from('dictionary_versions').select('*').eq('is_active', true).order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  return data;
}

export async function fetchDictionaryVersions() {
  const { data, error } = await client.from('dictionary_versions').select('*').order('version_number', { ascending: false }).limit(30);
  if (error) throw error;
  return data || [];
}

export async function fetchDictionaryWords(versionId, onProgress) {
  const { data: chunksMeta, error: metaErr } = await client.from('dictionary_chunks').select('chunk_index').eq('version_id', versionId).order('chunk_index', { ascending: true });
  if (metaErr) throw metaErr;
  const totalChunks = (chunksMeta || []).length;
  const words = [];
  for (let i = 0; i < totalChunks; i++) {
    const idx = chunksMeta[i].chunk_index;
    const { data, error } = await client.from('dictionary_chunks').select('words').eq('version_id', versionId).eq('chunk_index', idx).single();
    if (error) throw error;
    if (Array.isArray(data?.words)) for (let j = 0; j < data.words.length; j++) words.push(data.words[j]);
    if (onProgress) onProgress(i + 1, totalChunks);
  }
  return words;
}

export async function uploadDictionaryVersion({ words, filename, actionType, previousVersionId, uploadedByUserId, uploadedByName, onProgress }) {
  const { data: maxVerData } = await client.from('dictionary_versions').select('version_number').order('version_number', { ascending: false }).limit(1).maybeSingle();
  const nextVersionNumber = (maxVerData?.version_number || 0) + 1;
  const { data: verRow, error: verErr } = await client.from('dictionary_versions').insert({
    version_number: nextVersionNumber, total_words: words.length, source_filename: filename || null,
    action_type: actionType, uploaded_by: uploadedByUserId, uploaded_by_name: uploadedByName,
    previous_version_id: previousVersionId || null, is_active: false
  }).select().single();
  if (verErr) throw verErr;

  const CHUNK_SIZE = 10000;
  const totalChunks = Math.max(1, Math.ceil(words.length / CHUNK_SIZE));
  for (let i = 0; i < totalChunks; i++) {
    const slice = words.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
    const { error: chErr } = await client.from('dictionary_chunks').insert({ version_id: verRow.id, chunk_index: i, words: slice });
    if (chErr) throw chErr;
    if (onProgress) onProgress(i + 1, totalChunks);
  }
  const { data: activeRow, error: actErr } = await client.rpc('activate_dictionary_version', { p_version_id: verRow.id });
  if (actErr) throw actErr;
  return activeRow;
}

export async function activateDictionaryVersion(versionId) {
  const { data, error } = await client.rpc('activate_dictionary_version', { p_version_id: versionId });
  if (error) throw error;
  return data;
}
export async function fetchActiveScanSnapshot() {
  const { data, error } = await client.from('scan_snapshots').select('*').eq('is_active', true).order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  return data;
}

export async function fetchScanItems(snapshotId, onProgress) {
  const { data: meta, error: metaErr } = await client.from('scan_chunks').select('chunk_index').eq('snapshot_id', snapshotId).order('chunk_index', { ascending: true });
  if (metaErr) throw metaErr;
  const total = (meta || []).length;
  const items = [];
  for (let i = 0; i < total; i++) {
    const idx = meta[i].chunk_index;
    const { data, error } = await client.from('scan_chunks').select('items').eq('snapshot_id', snapshotId).eq('chunk_index', idx).single();
    if (error) throw error;
    if (Array.isArray(data?.items)) for (let j = 0; j < data.items.length; j++) items.push(data.items[j]);
    if (onProgress) onProgress(i + 1, total);
  }
  return items;
}

export async function saveScanSnapshot({ dictionaryVersionId, minLen, maxLen, scanMode, items, createdByUserId, createdByName, onProgress }) {
  const { data: snap, error: snapErr } = await client.from('scan_snapshots').insert({
    dictionary_version_id: dictionaryVersionId || null, min_len: minLen, max_len: maxLen,
    scan_mode: scanMode, total_patterns: items.length, created_by: createdByUserId,
    created_by_name: createdByName, is_active: false
  }).select().single();
  if (snapErr) throw snapErr;

  const CHUNK_SIZE = 8000;
  const totalChunks = Math.max(1, Math.ceil(items.length / CHUNK_SIZE));
  for (let i = 0; i < totalChunks; i++) {
    const slice = items.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
    const { error: chErr } = await client.from('scan_chunks').insert({ snapshot_id: snap.id, chunk_index: i, items: slice });
    if (chErr) throw chErr;
    if (onProgress) onProgress(i + 1, totalChunks);
  }
  const { data: activeSnap, error: actErr } = await client.rpc('activate_scan_snapshot', { p_snapshot_id: snap.id });
  if (actErr) throw actErr;
  return activeSnap;
}

export async function fetchAllAnnotations() {
  const all = [], PAGE = 1000;
  let from = 0;
  while (true) {
    const { data, error } = await client.from('trap_annotations').select('*').order('pattern', { ascending: true }).range(from, from + PAGE - 1);
    if (error) throw error;
    if (!data || data.length === 0) break;
    for (let i = 0; i < data.length; i++) all.push(data[i]);
    if (data.length < PAGE) break;
    from += PAGE;
  }
  return all;
}

export async function rpcUpdateValidation(pattern, status, dbTrigger, dbSolve, expectedVersion) {
  const { data, error } = await client.rpc('rpc_update_validation', {
    p_pattern: pattern, p_status: status, p_db_trigger: dbTrigger, p_db_solve: dbSolve, p_expected_version: expectedVersion ?? null
  });
  if (error) throw error;
  return data;
}

export async function rpcUpdateActual(pattern, field, value, dbTrigger, dbSolve, expectedVersion) {
  const { data, error } = await client.rpc('rpc_update_actual', {
    p_pattern: pattern, p_field: field,
    p_value: value === '' || value === null || value === undefined ? null : Number(value),
    p_db_trigger: dbTrigger, p_db_solve: dbSolve, p_expected_version: expectedVersion ?? null
  });
  if (error) throw error;
  return data;
}

export async function rpcUpdatePriority(pattern, isPriority, dbTrigger, dbSolve) {
  const { data, error } = await client.rpc('rpc_update_priority', {
    p_pattern: pattern, p_is_priority: Boolean(isPriority), p_db_trigger: dbTrigger, p_db_solve: dbSolve
  });
  if (error) throw error;
  return data;
}

export async function rpcSyncAnnotationCounts(updates) {
  for (let i = 0; i < updates.length; i += 1000) {
    const { error } = await client.rpc('rpc_sync_annotation_counts', { p_updates: updates.slice(i, i + 1000) });
    if (error) throw error;
  }
}

export async function rpcRestoreAnnotations(rows) {
  for (let i = 0; i < rows.length; i += 1000) {
    const { error } = await client.rpc('rpc_restore_annotations', { p_rows: rows.slice(i, i + 1000) });
    if (error) throw error;
  }
}

export async function fetchActivityLogs(limit = 40) {
  const { data, error } = await client.from('activity_logs').select('*').order('created_at', { ascending: false }).limit(limit);
  if (error) throw error;
  return data || [];
}

export function subscribeRealtime(handlers) {
  if (realtimeChannel) { client.removeChannel(realtimeChannel); realtimeChannel = null; }
  realtimeChannel = client
    .channel('lexigen-shared-sync')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'trap_annotations' }, (p) => handlers.onAnnotationChange?.(p))
    .on('postgres_changes', { event: '*', schema: 'public', table: 'dictionary_versions' }, (p) => handlers.onDictionaryVersionChange?.(p))
    .on('postgres_changes', { event: '*', schema: 'public', table: 'scan_snapshots' }, (p) => handlers.onScanSnapshotChange?.(p))
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'activity_logs' }, (p) => handlers.onActivityLog?.(p.new))
    .on('postgres_changes', { event: '*', schema: 'public', table: 'user_profiles' }, () => handlers.onProfilesChange?.())
    .subscribe((status) => handlers.onStatusChange?.(status));
  return realtimeChannel;
}

export function unsubscribeRealtime() {
  if (client && realtimeChannel) { client.removeChannel(realtimeChannel); realtimeChannel = null; }
}

export function onAuthEvent(callback) {
  if (!client) return null;
  return client.auth.onAuthStateChange((event, session) => callback(event, session));
}

export async function updateOwnPassword(newPassword) {
  const { data, error } = await client.auth.updateUser({ password: newPassword });
  if (error) throw error;
  return data;
}

export async function sendPasswordResetEmail(email) {
  const { data, error } = await client.auth.resetPasswordForEmail(email.trim().toLowerCase(), {
    redirectTo: window.location.origin + window.location.pathname
  });
  if (error) throw error;
  return data;
}

export async function rpcSetRecoveryPin(pin) {
  const { data, error } = await client.rpc('rpc_set_recovery_pin', { p_pin: pin });
  if (error) throw error;
  return data;
}

export async function rpcHasRecoveryPin() {
  const { data, error } = await client.rpc('rpc_has_recovery_pin');
  if (error) throw error;
  return Boolean(data);
}

export async function rpcRecoverPasswordWithPin(usernameOrEmail, pin, newPassword) {
  const { data, error } = await client.rpc('rpc_recover_password_with_pin', {
    p_username_or_email: usernameOrEmail,
    p_pin: pin,
    p_new_password: newPassword
  });
  if (error) throw error;
  return data;
}

export async function rpcAdminResetPassword(userId, newPassword) {
  const { data, error } = await client.rpc('rpc_admin_reset_password', {
    p_user_id: userId,
    p_new_password: newPassword
  });
  if (error) throw error;
  return data;
}

export async function rpcCheckAndTouchAccess() {
  const { data, error } = await client.rpc('rpc_check_and_touch_access');
  if (error) throw error;
  return data;
}

export async function fetchBlockedIps() {
  const { data, error } = await client.from('blocked_ips').select('*').order('created_at', { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function rpcSetUserBlocked(userId, blocked, reason = '') {
  const { data, error } = await client.rpc('rpc_set_user_blocked', {
    p_user_id: userId, p_blocked: Boolean(blocked), p_reason: reason || null
  });
  if (error) throw error;
  return data;
}

export async function rpcBlockIp(ip, reason = '') {
  const { data, error } = await client.rpc('rpc_block_ip', { p_ip: ip, p_reason: reason || null });
  if (error) throw error;
  return data;
}

export async function rpcUnblockIp(ip) {
  const { data, error } = await client.rpc('rpc_unblock_ip', { p_ip: ip });
  if (error) throw error;
  return data;
}
