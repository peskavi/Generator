const WORKER_SOURCE = `
self.onmessage = function(e) {
  const { words, minLen, maxLen, scanMode } = e.data;
  const t0 = performance.now();
  const suffixCounts = new Map();
  const prefixCounts = new Map();
  const total = words.length;

  for (let i = 0; i < total; i++) {
    const raw = words[i];
    if (!raw) continue;
    const u = raw.toUpperCase();
    const L = u.length;
    if (L < minLen) continue;
    const maxK = L < maxLen ? L : maxLen;

    for (let k = minLen; k <= maxK; k++) {
      const suf = u.slice(L - k);
      suffixCounts.set(suf, (suffixCounts.get(suf) || 0) + 1);
      const pre = u.slice(0, k);
      prefixCounts.set(pre, (prefixCounts.get(pre) || 0) + 1);
    }

    if ((i & 8191) === 8191) {
      self.postMessage({ type: 'progress', processed: i + 1, total, patternsFound: suffixCounts.size + prefixCounts.size });
    }
  }

  self.postMessage({ type: 'progress', processed: total, total, patternsFound: suffixCounts.size + prefixCounts.size, phase: 'dedup' });

  const items = [];
  if (scanMode === 'suffix') {
    for (const [pat, trig] of suffixCounts.entries()) {
      const sol = prefixCounts.get(pat) || 0;
      items.push([pat, trig, sol, sol > 0 ? 3 : 1]);
    }
  } else if (scanMode === 'prefix') {
    for (const [pat, sol] of prefixCounts.entries()) {
      const trig = suffixCounts.get(pat) || 0;
      items.push([pat, trig, sol, trig > 0 ? 3 : 2]);
    }
  } else {
    for (const [pat, trig] of suffixCounts.entries()) {
      const sol = prefixCounts.get(pat) || 0;
      items.push([pat, trig, sol, sol > 0 ? 3 : 1]);
    }
    for (const [pat, sol] of prefixCounts.entries()) {
      if (!suffixCounts.has(pat)) items.push([pat, 0, sol, 2]);
    }
  }

  items.sort((a, b) => (b[1] - a[1]) || (a[2] - b[2]) || (a[0] < b[0] ? -1 : 1));
  self.postMessage({ type: 'done', items, elapsedMs: Math.round(performance.now() - t0) });
};
`;

export function runTrapScanWorker({ words, minLen, maxLen, scanMode, onProgress }) {
  return new Promise((resolve, reject) => {
    const blob = new Blob([WORKER_SOURCE], { type: 'application/javascript' });
    const url = URL.createObjectURL(blob);
    const worker = new Worker(url);
    worker.onmessage = (e) => {
      const msg = e.data;
      if (msg.type === 'progress') onProgress?.(msg);
      else if (msg.type === 'done') {
        worker.terminate();
        URL.revokeObjectURL(url);
        resolve({ items: msg.items, elapsedMs: msg.elapsedMs });
      }
    };
    worker.onerror = (err) => {
      worker.terminate();
      URL.revokeObjectURL(url);
      reject(err);
    };
    worker.postMessage({ words, minLen, maxLen, scanMode });
  });
}

export function computeSinglePatternCounts(words, pattern) {
  const pat = pattern.toUpperCase();
  let trigger = 0, solve = 0;
  for (let i = 0; i < words.length; i++) {
    const u = words[i].toUpperCase();
    if (u.endsWith(pat)) trigger++;
    if (u.startsWith(pat)) solve++;
  }
  return { db_trigger: trigger, db_solve: solve, mask: (trigger > 0 ? 1 : 0) | (solve > 0 ? 2 : 0) };
}

export function findPatternWords(words, pattern) {
  const pat = pattern.toUpperCase();
  const triggerWords = [], solveWords = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i], u = w.toUpperCase();
    if (u.endsWith(pat)) triggerWords.push(w);
    if (u.startsWith(pat)) solveWords.push(w);
  }
  return { triggerWords, solveWords };
}
