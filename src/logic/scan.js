// Builds one person's handover inventory from Jira and the Teamwork Graph.
import { compareRisk, isPerson, scoreIssue, scorePage, scoreGoal } from './risk.js';
import { loadPenalty, rankSuccessors, topCandidateIds } from './successors.js';
import { confluencePageId, generateQuestions } from './questions.js';
import { HANDOVER_MARKER } from './actions.js';
import { pageEditorIds, searchContributedPages } from './confluence.js';
import { countOpen, fetchContributors, fetchGraphWork, searchOpen, sleep } from './sources.js';

const MAX_PAGES_CHECKED = 30; // contributor lookups are one call per page
const ASSIGNABLE_LOOKUPS = 5; // workload lookups per project for the fallback successors
const SPREAD_COST = 5; // open issues one suggested handover is treated as, when spreading suggestions

/**
 * Pages and goals only the leaver touched have nobody to suggest from involvement. Suggest the people who are first choice
 * for most of their Jira work, so the takeover stays with a few people instead of being scattered.
 */
export function fillFromJiraSuccessors(items, successors, loads = {}, limit = 2) {
  const tally = new Map();
  for (const item of items) {
    if (item.source !== 'jira') continue;
    const c = successors[item.id]?.[0];
    if (c) tally.set(c.accountId, (tally.get(c.accountId) ?? 0) + 1);
  }
  if (!tally.size) return;
  const jiraCount = items.filter((i) => i.source === 'jira').length;
  const top = [...tally].sort((a, b) => b[1] - a[1] || (loads[a[0]] ?? Infinity) - (loads[b[0]] ?? Infinity) || a[0].localeCompare(b[0])).slice(0, limit);
  for (const item of items) {
    if (item.source === 'jira' || successors[item.id]?.length) continue;
    successors[item.id] = top.map(([accountId, n]) => ({
      accountId, score: 0, load: loads[accountId],
      reasons: [`first choice for ${n} of their ${jiraCount} Jira ${jiraCount === 1 ? 'issue' : 'issues'}`],
    }));
  }
}

/**
 * Jira items nobody else touched get no successor from involvement. Fall back to people who can be assigned work in
 * that project, least loaded first. One assignable-users call per project key; loads are cached in `loads`.
 * Best effort: any failure leaves the item without candidates rather than breaking the scan.
 */
async function assignableSuccessors(jira, items, successors, { personId, loads, people, limit = 3 }) {
  const byProject = new Map();
  for (const item of items) {
    if (item.source !== 'jira' || successors[item.id]?.length) continue;
    const key = String(item.key ?? '').split('-')[0];
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) continue;
    byProject.set(key, [...(byProject.get(key) ?? []), item]);
  }
  for (const [key, projectItems] of byProject) {
    try {
      const res = await jira(`/rest/api/3/user/assignable/multiProjectSearch?projectKeys=${encodeURIComponent(key)}&maxResults=50`);
      if (!res.ok) continue;
      const users = ((await res.json()) ?? []).filter((u) => isPerson(u) && u.accountId !== personId);
      for (const u of users) if (u.displayName && !people.has(u.accountId)) people.set(u.accountId, u.displayName);
      const pool = users.slice(0, ASSIGNABLE_LOOKUPS);
      for (const u of pool) {
        if (loads[u.accountId] !== undefined) continue;
        try { loads[u.accountId] = await countOpen(jira, u.accountId); } catch { /* load unknown */ }
      }
      const cands = pool.map((u) => {
        const load = loads[u.accountId];
        return {
          accountId: u.accountId, score: 0 - loadPenalty(load), load,
          reasons: [`can take ${key} work`, ...(load == null ? [] : [`${load} open ${load === 1 ? 'issue' : 'issues'}`])],
        };
      });
      // Riskiest item first; each suggestion counts as SPREAD_COST extra issues for that person, so a dozen issues are
      // spread over the least loaded colleagues instead of all landing on one person.
      const planned = new Map();
      const effective = (c) => (c.load ?? 1000) + (planned.get(c.accountId) ?? 0) * SPREAD_COST;
      for (const item of projectItems) {
        const ranked = [...cands].sort((a, b) => effective(a) - effective(b) || a.accountId.localeCompare(b.accountId)).slice(0, limit);
        if (!ranked.length) break;
        successors[item.id] = ranked;
        planned.set(ranked[0].accountId, (planned.get(ranked[0].accountId) ?? 0) + 1);
      }
    } catch { /* no fallback for this project */ }
  }
}

function issueItem(issue, personId, now, origin, people) {
  const f = issue.fields ?? {};
  const counts = new Map();
  const learn = (u) => { if (isPerson(u) && u.displayName && !people.has(u.accountId)) people.set(u.accountId, u.displayName); };
  for (const c of f.comment?.comments ?? []) {
    learn(c.author);
    const id = c.author?.accountId;
    if (isPerson(c.author) && id !== personId) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  learn(f.reporter);
  const involved = [...counts].map(([accountId, count]) => ({ accountId, kind: 'commented', count }));
  if (isPerson(f.reporter) && f.reporter.accountId !== personId) {
    involved.push({ accountId: f.reporter.accountId, kind: 'reported', count: 1 });
  }
  return {
    id: `jira:${issue.key}`, source: 'jira', key: issue.key, title: f.summary ?? issue.key,
    url: `${origin}/browse/${issue.key}`, status: f.status?.name, dueDate: f.duedate,
    involved, risk: scoreIssue(issue, now),
    hasHandoverNote: (f.comment?.comments ?? []).some((c) => JSON.stringify(c.body ?? '').includes(HANDOVER_MARKER)),
  };
}

/**
 * deps: {jira, graph, confluence?}. confluence is used when the graph returns no pages, and for knownPages (pages the demo just created). people: Map accountId -> name (extended in place with names the graph reveals).
 * Returns {items, loads, successors, questions, stats, notes}. Never throws for graph problems:
 * a Jira-only inventory is still useful, and the notes say what was missing.
 */
export async function scanPerson({ jira, graph, confluence }, person, { people, now = Date.now(), onProgress = () => {}, pauseMs = 300, knownPages = [] } = {}) {
  const notes = [];
  const items = [];
  const stats = { jiraOpen: 0, jiraShown: 0, pagesSeen: 0, pagesChecked: 0, soleEditorPages: 0, goals: 0, graphLevel: 'none' };

  onProgress('Reading open Jira work…');
  const [issues, open] = await Promise.all([searchOpen(jira, person.accountId, 100), countOpen(jira, person.accountId).catch(() => null)]);
  const origin = new URL(issues[0]?.self ?? 'https://example.invalid').origin;
  for (const issue of issues) items.push(issueItem(issue, person.accountId, now, origin, people));
  stats.jiraOpen = open ?? issues.length;
  stats.jiraShown = issues.length;
  if (stats.jiraOpen > stats.jiraShown) notes.push(`Showing the ${stats.jiraShown} most recently updated of ${stats.jiraOpen} open Jira issues.`);

  onProgress('Reading pages, goals and projects from the Teamwork Graph…');
  let work = { level: 'none', nodes: [], errors: [] };
  try {
    work = await fetchGraphWork(graph, person.accountId, { pauseMs });
  } catch (e) {
    notes.push(`Teamwork Graph unavailable: ${String(e.message ?? e).slice(0, 120)}`);
  }
  stats.graphLevel = work.level;
  const graphErrors = [...new Set(work.errors ?? [])].slice(0, 2).map((e) => String(e).slice(0, 120));
  stats.graphFailed = work.level === 'none' && graphErrors.length > 0;
  if (stats.graphFailed) notes.push(`Teamwork Graph unavailable: ${graphErrors.join('; ')}. Only Jira work is shown.`);
  else if (work.level === 'none') notes.push('The Teamwork Graph returned nothing for this person; only Jira work is shown.');
  else if (graphErrors.length) notes.push(`The Teamwork Graph returned partial data (${graphErrors.join('; ')}). Some pages or goals may be missing.`);
  if (work.level === 'basic' || work.level === 'minimal') notes.push('Page and goal owners were not available from the graph, so ownership is not scored.');

  let pages = work.nodes.filter((n) => n.kind === 'page');
  if (pages.length && confluence) {
    // The graph indexes new pages with a delay: add recent pages Confluence search already knows about.
    try {
      const seen = new Set(pages.map((p) => confluencePageId(`page:${p.id}`) ?? String(p.id)));
      const fresh = (await searchContributedPages(confluence, person.accountId, MAX_PAGES_CHECKED)).filter((p) => !seen.has(String(p.id)));
      pages.push(...fresh);
      if (fresh.length) notes.push(`Added ${fresh.length} recent ${fresh.length === 1 ? 'page' : 'pages'} from Confluence search that the Teamwork Graph has not indexed yet.`);
    } catch { /* the graph's pages are enough */ }
  }
  if (!pages.length && confluence) {
    // The graph can lag behind new pages or reject our query; Confluence search still knows who contributed.
    onProgress('Reading pages from Confluence search…');
    try {
      pages = await searchContributedPages(confluence, person.accountId, MAX_PAGES_CHECKED);
      if (pages.length) { stats.pagesVia = 'confluence'; notes.push(`Pages come from Confluence search, because the Teamwork Graph returned none for ${person.name}.`); }
    } catch (e) {
      notes.push(`Confluence search unavailable: ${String(e.message ?? e).slice(0, 120)}`);
    }
  }
  // Pages just created by the demo: search and the graph can take a minute to index them, so add any they missed.
  const pageIds = new Set(pages.map((p) => String(p.id)));
  for (const p of knownPages) {
    if (p?.id && !pageIds.has(String(p.id))) {
      pageIds.add(String(p.id));
      pages.push({ kind: 'page', via: 'rest', id: String(p.id), title: p.title, url: p.url, lastUpdatedAt: p.lastUpdatedAt ?? new Date(now).toISOString(), space: p.space });
    }
  }
  pages = pages.sort((a, b) => Date.parse(b.lastUpdatedAt ?? 0) - Date.parse(a.lastUpdatedAt ?? 0));
  stats.pagesSeen = pages.length;
  const checked = pages.slice(0, MAX_PAGES_CHECKED);
  for (const [i, page] of checked.entries()) {
    onProgress(`Checking who else edited pages (${i + 1} of ${checked.length})…`);
    if (i > 0) await sleep(pauseMs);
    let contributors = null;
    if (page.via === 'rest') {
      const editorIds = await pageEditorIds(confluence, page.id);
      contributors = editorIds?.map((accountId) => ({ accountId })) ?? null;
    } else {
      try { contributors = await fetchContributors(graph, page.id); } catch { /* unknown stays unknown */ }
      // The graph can lag on contributors of new pages; the page's version history in Confluence knows them.
      const numericId = confluencePageId(`page:${page.id}`);
      if (!contributors?.length && confluence && numericId) {
        const editorIds = await pageEditorIds(confluence, numericId);
        if (editorIds) contributors = editorIds.map((accountId) => ({ accountId }));
      }
    }
    // Bots edit pages too (the demo site's field-demo-bot does): they are not colleagues who could take over.
    contributors = contributors?.filter((c) => !c.name || isPerson({ accountId: c.accountId, displayName: c.name })) ?? null;
    for (const c of contributors ?? []) if (c.name && !people.has(c.accountId)) people.set(c.accountId, c.name);
    const ids = contributors?.map((c) => c.accountId) ?? null;
    const risk = scorePage(page, ids, person.accountId, now);
    if (risk.reasons.some((r) => r.code === 'sole-editor')) stats.soleEditorPages++;
    items.push({
      id: `page:${page.id}`, source: 'confluence', title: page.title, url: page.url, space: page.space,
      involved: (ids ?? []).filter((id) => id !== person.accountId).map((accountId) => ({ accountId, kind: 'edited', count: 1 })),
      risk,
    });
  }
  stats.pagesChecked = checked.length;
  if (pages.length > checked.length) notes.push(`Checked editors on the ${checked.length} most recently edited of ${pages.length} pages.`);

  const mine = work.nodes.filter((n) => n.kind === 'goal' && (n.ownerId ? n.ownerId === person.accountId : work.level !== 'rich'));
  for (const g of mine) {
    items.push({ id: `goal:${g.id}`, source: 'goal', title: g.title, url: g.url, involved: [], risk: scoreGoal(g, person.accountId, now), isProject: g.isProject });
  }
  stats.goals = mine.length;

  items.sort(compareRisk);

  onProgress('Finding who could take over…');
  const loads = {};
  for (const id of topCandidateIds(items, person.accountId, 8)) {
    try { loads[id] = await countOpen(jira, id); } catch { /* load unknown */ }
  }
  const successors = rankSuccessors(items, { personId: person.accountId, loads, eligible: (id) => people.has(id) });
  await assignableSuccessors(jira, items, successors, { personId: person.accountId, loads, people });
  fillFromJiraSuccessors(items, successors, loads);
  const questions = generateQuestions(items);
  return { items, loads, successors, questions, stats, notes };
}
