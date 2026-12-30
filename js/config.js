export const DEFAULT_CONFIG = {
  SUPABASE_URL: 'https://ibfpctwrbdfnofgsgstu.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_WIqgW8HMwI6XZNm7ZxU1Ew_CHuVOyAH'
};

export function getSupabaseConfig() {
  const url = localStorage.getItem('lexigen_sb_url') || DEFAULT_CONFIG.SUPABASE_URL;
  const key = localStorage.getItem('lexigen_sb_key') || DEFAULT_CONFIG.SUPABASE_ANON_KEY;
  return { url: url.trim(), key: key.trim() };
}

export function saveSupabaseConfig(url, key) {
  localStorage.setItem('lexigen_sb_url', (url || '').trim());
  localStorage.setItem('lexigen_sb_key', (key || '').trim());
}
