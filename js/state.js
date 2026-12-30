import { computeSinglePatternCounts } from './scan-engine.js';

export const DEFAULT_THRESHOLDS = { dead: 0, near_dead: 1, strong: 5, medium: 20 };

export function loadThresholds() {
  try {
    const raw = localStorage.getItem('lexigen_thresholds');
    return raw ? { ...DEFAULT_THRESHOLDS, ...JSON.parse(raw) } : { ...DEFAULT_THRESHOLDS };
  } catch { return { ...DEFAULT_THRESHOLDS }; }
}

export function saveThresholds(thr) {
  localStorage.setItem('lexigen_thresholds', JSON.stringify(thr));
}

export const appState = {
  user: null, profile: null, profiles: [],
  activeTab: 'generator', competitiveMode: false,
  online: navigator.onLine, realtimeStatus: 'CONNECTING', pendingCount: 0,
  activeDictVersion: null, dictVersions: [], words: [],
  activeScanSnapshot: null, scanItems: [], annotationsMap: new Map(),
  mergedPatterns: [], filteredPatterns: [], expandedPatterns: new Set(), activityLogs: [],
  thresholds: loadThresholds(),
  filters: {
    search: '', minTrigger: '', minSolve: '', maxSolve: '', minLen: '', maxLen: '',
    scanType: 'both', validation: 'all', comparison: 'all', actualStatus: 'all',
    priority: 'all', strength: 'all', sort: 'trigger_desc', pinPriorityTop: true
  },
  compFilters: { search: '', quick: 'all', sort: 'trigger_desc' },
  pagination: { page: 1, pageSize: 50 }
};

export function getStrengthCategory(solve, thr = appState.thresholds) {
  if (solve <= thr.dead) return 'dead';
  if (solve <= thr.near_dead) return 'near_dead';
  if (solve <= thr.strong) return 'strong';
  if (solve <= thr.medium) return 'medium';
  return 'weak';
}

export function getStrengthLabel(cat) {
  return { dead: 'Dead Trap', near_dead: 'Near Dead', strong: 'Strong', medium: 'Medium' }[cat] || 'Weak';
}

export function compareCount(dbVal, actualVal) {
  if (actualVal === null || actualVal === undefined || actualVal === '') return { state: 'none', diff: 0 };
  const act = Number(actualVal);
  if (Number.isNaN(act)) return { state: 'none', diff: 0 };
  if (act === dbVal) return { state: 'match', diff: 0 };
  return { state: 'mismatch', diff: act - dbVal };
}

export function formatDiff(diff) { return diff > 0 ? `+${diff}` : `${diff}`; }

export function rebuildMergedPatterns() {
  const seen = new Set(), list = [], annMap = appState.annotationsMap;
  for (let i = 0; i < appState.scanItems.length; i++) {
    const [pat, trig, sol, mask] = appState.scanItems[i];
    seen.add(pat);
    list.push(createPatternModel(pat, trig, sol, mask, annMap.get(pat)));
  }
  for (const [pat, ann] of annMap.entries()) {
    if (seen.has(pat)) continue;
    let trig = ann.db_trigger || 0, sol = ann.db_solve || 0, mask = (trig > 0 ? 1 : 0) | (sol > 0 ? 2 : 0);
    if (appState.words.length > 0) {
      const live = computeSinglePatternCounts(appState.words, pat);
      trig = live.db_trigger; sol = live.db_solve; mask = live.mask || 3;
    }
    list.push(createPatternModel(pat, trig, sol, mask || 3, ann));
  }
  appState.mergedPatterns = list;
  applyFiltersAndSort(false);
}

function createPatternModel(pattern, dbTrigger, dbSolve, mask, ann) {
  const validation_status = ann?.validation_status || 'neutral';
  const actual_trigger = ann?.actual_trigger ?? null;
  const actual_solve = ann?.actual_solve ?? null;
  return {
    pattern, len: pattern.length, db_trigger: dbTrigger, db_solve: dbSolve, mask: mask || 3,
    validation_status, actual_trigger, actual_solve, is_priority: Boolean(ann?.is_priority),
    ratio: dbTrigger / Math.max(1, dbSolve), strength: getStrengthCategory(dbSolve),
    trigCmp: compareCount(dbTrigger, actual_trigger), solveCmp: compareCount(dbSolve, actual_solve),
    updated_by_name: ann?.updated_by_name || null, updated_at: ann?.updated_at || null, version: ann?.version ?? null
  };
}

export function updateSinglePatternInMemory(annRow) {
  appState.annotationsMap.set(annRow.pattern, annRow);
  const idx = appState.mergedPatterns.findIndex((x) => x.pattern === annRow.pattern);
  if (idx >= 0) {
    const old = appState.mergedPatterns[idx];
    appState.mergedPatterns[idx] = createPatternModel(old.pattern, old.db_trigger, old.db_solve, old.mask, annRow);
  } else {
    appState.mergedPatterns.push(createPatternModel(annRow.pattern, annRow.db_trigger || 0, annRow.db_solve || 0, 3, annRow));
  }
  applyFiltersAndSort(false);
}

export function computeSharedStats() {
  const arr = appState.mergedPatterns;
  const stats = { total: arr.length, valid: 0, invalid: 0, untested: 0, match: 0, mismatch: 0, actualEntered: 0, actualNotEntered: 0, priority: 0 };
  for (let i = 0; i < arr.length; i++) {
    const p = arr[i];
    if (p.validation_status === 'valid') stats.valid++;
    else if (p.validation_status === 'invalid') stats.invalid++;
    else stats.untested++;
    if (p.is_priority) stats.priority++;
    if (p.actual_trigger !== null || p.actual_solve !== null) {
      stats.actualEntered++;
      if (p.trigCmp.state === 'mismatch' || p.solveCmp.state === 'mismatch') stats.mismatch++;
      else stats.match++;
    } else stats.actualNotEntered++;
  }
  return stats;
}
export function applyFiltersAndSort(resetPage = true) {
  const arr = appState.mergedPatterns, res = [];
  if (appState.competitiveMode) {
    const q = appState.compFilters.search.trim().toUpperCase(), qf = appState.compFilters.quick;
    for (let i = 0; i < arr.length; i++) {
      const p = arr[i];
      if (q && !p.pattern.includes(q)) continue;
      if (qf === 'priority' && !p.is_priority) continue;
      if (qf === 'valid' && p.validation_status !== 'valid') continue;
      if (qf === 'dead' && p.db_solve > appState.thresholds.near_dead) continue;
      res.push(p);
    }
    sortPatternList(res, appState.compFilters.sort, true);
  } else {
    const f = appState.filters, q = f.search.trim().toUpperCase();
    const minTrig = f.minTrigger === '' ? null : Number(f.minTrigger);
    const minSol = f.minSolve === '' ? null : Number(f.minSolve);
    const maxSol = f.maxSolve === '' ? null : Number(f.maxSolve);
    const minLen = f.minLen === '' ? null : Number(f.minLen);
    const maxLen = f.maxLen === '' ? null : Number(f.maxLen);

    for (let i = 0; i < arr.length; i++) {
      const p = arr[i];
      if (q && !p.pattern.includes(q)) continue;
      if (minTrig !== null && p.db_trigger < minTrig) continue;
      if (minSol !== null && p.db_solve < minSol) continue;
      if (maxSol !== null && p.db_solve > maxSol) continue;
      if (minLen !== null && p.len < minLen) continue;
      if (maxLen !== null && p.len > maxLen) continue;
      if (f.scanType === 'suffix' && (p.mask & 1) === 0) continue;
      if (f.scanType === 'prefix' && (p.mask & 2) === 0) continue;
      if (f.validation === 'valid' && p.validation_status !== 'valid') continue;
      if (f.validation === 'invalid' && p.validation_status !== 'invalid') continue;
      if (f.validation === 'untested' && p.validation_status !== 'neutral') continue;
      if (f.priority === 'only' && !p.is_priority) continue;
      if (f.priority === 'non' && p.is_priority) continue;
      if (f.strength !== 'all' && p.strength !== f.strength) continue;
      const hasAct = p.actual_trigger !== null || p.actual_solve !== null;
      if (f.actualStatus === 'entered' && !hasAct) continue;
      if (f.actualStatus === 'not_entered' && hasAct) continue;
      if (f.comparison !== 'all') {
        const isMismatch = p.trigCmp.state === 'mismatch' || p.solveCmp.state === 'mismatch';
        if (f.comparison === 'match' && !(hasAct && !isMismatch)) continue;
        if (f.comparison === 'mismatch' && !isMismatch) continue;
        if (f.comparison === 'trigger_match' && p.trigCmp.state !== 'match') continue;
        if (f.comparison === 'trigger_mismatch' && p.trigCmp.state !== 'mismatch') continue;
        if (f.comparison === 'solve_match' && p.solveCmp.state !== 'match') continue;
        if (f.comparison === 'solve_mismatch' && p.solveCmp.state !== 'mismatch') continue;
      }
      res.push(p);
    }
    sortPatternList(res, f.sort, f.pinPriorityTop);
  }

  appState.filteredPatterns = res;
  const totalPages = Math.max(1, Math.ceil(res.length / appState.pagination.pageSize));
  if (resetPage) appState.pagination.page = 1;
  else if (appState.pagination.page > totalPages) appState.pagination.page = totalPages;
}

function sortPatternList(list, sortKey, pinPriorityTop) {
  list.sort((a, b) => {
    if (pinPriorityTop && a.is_priority !== b.is_priority) return a.is_priority ? -1 : 1;
    switch (sortKey) {
      case 'solve_asc': return (a.db_solve - b.db_solve) || (b.db_trigger - a.db_trigger);
      case 'actual_trigger_desc': return ((b.actual_trigger ?? -1) - (a.actual_trigger ?? -1)) || (b.db_trigger - a.db_trigger);
      case 'actual_solve_asc': return ((a.actual_solve ?? 9999999) - (b.actual_solve ?? 9999999)) || (a.db_solve - b.db_solve);
      case 'ratio_desc': return (b.ratio - a.ratio) || (b.db_trigger - a.db_trigger);
      case 'alpha_asc': return a.pattern < b.pattern ? -1 : a.pattern > b.pattern ? 1 : 0;
      case 'priority': return (a.is_priority !== b.is_priority ? (a.is_priority ? -1 : 1) : b.db_trigger - a.db_trigger);
      case 'valid_first': { const r = { valid: 0, neutral: 1, invalid: 2 }; return (r[a.validation_status] - r[b.validation_status]) || (b.db_trigger - a.db_trigger); }
      case 'invalid_first': { const r = { invalid: 0, neutral: 1, valid: 2 }; return (r[a.validation_status] - r[b.validation_status]) || (b.db_trigger - a.db_trigger); }
      case 'untested_first': { const r = { neutral: 0, valid: 1, invalid: 2 }; return (r[a.validation_status] - r[b.validation_status]) || (b.db_trigger - a.db_trigger); }
      default: return (b.db_trigger - a.db_trigger) || (a.db_solve - b.db_solve);
    }
  });
}

appState.selectedPatterns = [];
appState.copySeparator = localStorage.getItem('lexigen_copy_sep') || 'newline';

export function togglePatternSelection(pattern) {
  const idx = appState.selectedPatterns.indexOf(pattern);
  if (idx >= 0) {
    appState.selectedPatterns.splice(idx, 1);
    return { status: 'removed', count: appState.selectedPatterns.length };
  }
  if (appState.selectedPatterns.length >= 5) {
    return { status: 'limit', count: 5 };
  }
  appState.selectedPatterns.push(pattern);
  return { status: 'added', count: appState.selectedPatterns.length };
}

export function clearSelectedPatterns() {
  appState.selectedPatterns = [];
}

appState.blockedIps = [];
