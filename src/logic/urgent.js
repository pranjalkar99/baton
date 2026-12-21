// The "Needs a handover conversation" list: the riskiest items, balanced across sources so one kind of work
// (often goals, which all score high for their owner) cannot crowd out the rest.
import { compareRisk } from './risk.js';

/**
 * Up to `limit` items that are not low risk, in risk order, taking at most `perSource` from each source first,
 * then filling any remaining slots with the next-best items of any source.
 */
export function pickUrgent(items, { limit = 10, perSource = 4 } = {}) {
  const pool = items.filter((i) => i.risk?.level !== 'low').sort(compareRisk);
  const picked = new Set();
  const counts = new Map();
  for (const item of pool) {
    if (picked.size >= limit) break;
    const n = counts.get(item.source) ?? 0;
    if (n >= perSource) continue;
    counts.set(item.source, n + 1);
    picked.add(item);
  }
  for (const item of pool) {
    if (picked.size >= limit) break;
    picked.add(item);
  }
  return pool.filter((i) => picked.has(i));
}
