// Successor suggestions from who else is already involved in each item.
// Involvement: {accountId, kind: 'commented' | 'reported' | 'edited' | 'owner', count}
const WEIGHT = {
  commented: (n) => 3 + Math.min(n ?? 1, 5),
  reported: () => 3,
  edited: () => 4,
  owner: () => 4,
};
const weight = (p) => (WEIGHT[p.kind] ?? (() => 1))(p.count);

export const loadPenalty = (open) => (open == null || open <= 20 ? 0 : open <= 50 ? 3 : open <= 100 ? 6 : 10);

function reasonText(p) {
  if (p.kind === 'commented') return p.count > 1 ? `commented ${p.count} times` : 'commented here';
  if (p.kind === 'reported') return 'reported it';
  if (p.kind === 'edited') return 'edited this page';
  return 'involved';
}

/** Everyone involved across the inventory, strongest first. Used to decide whose workload to look up. */
export function topCandidateIds(items, personId, limit = 8) {
  const totals = new Map();
  for (const item of items) {
    for (const p of item.involved ?? []) {
      if (p.accountId !== personId) totals.set(p.accountId, (totals.get(p.accountId) ?? 0) + weight(p));
    }
  }
  return [...totals.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit).map(([id]) => id);
}

/**
 * Returns {[itemId]: [{accountId, score, load, reasons[]}]}, best first.
 * loads: {accountId: open assigned issues}; a busy person is ranked lower, not excluded.
 */
export function rankSuccessors(items, { personId, loads = {}, limit = 3, eligible = () => true }) {
  const affinity = new Map();
  for (const item of items) {
    for (const p of item.involved ?? []) {
      if (p.accountId === personId || !eligible(p.accountId)) continue;
      const a = affinity.get(p.accountId) ?? new Set();
      a.add(item.id);
      affinity.set(p.accountId, a);
    }
  }

  const result = {};
  for (const item of items) {
    const cands = new Map();
    for (const p of item.involved ?? []) {
      if (p.accountId === personId || !eligible(p.accountId)) continue;
      const c = cands.get(p.accountId) ?? { accountId: p.accountId, score: 0, reasons: [] };
      c.score += weight(p);
      c.reasons.push(reasonText(p));
      cands.set(p.accountId, c);
    }
    if (cands.size < limit) {
      // Nobody (or too few) involved here: fall back to people who work alongside them elsewhere.
      for (const [id, set] of affinity) {
        if (cands.has(id)) continue;
        cands.set(id, { accountId: id, score: Math.min(set.size, 5) * 0.5, reasons: [`involved in ${set.size} other ${set.size === 1 ? 'item' : 'items'}`] });
      }
    }
    result[item.id] = [...cands.values()]
      .map((c) => {
        const load = loads[c.accountId];
        const penalty = loadPenalty(load);
        return { ...c, load, score: c.score - penalty, reasons: penalty > 0 ? [...c.reasons, `${load} open issues`] : c.reasons };
      })
      .sort((a, b) => b.score - a.score || a.accountId.localeCompare(b.accountId))
      .slice(0, limit);
  }
  return result;
}
