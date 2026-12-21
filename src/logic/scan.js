// Builds one person's handover inventory from Jira and the Teamwork Graph.
import { compareRisk, isPerson, scoreIssue, scorePage, scoreGoal } from './risk.js';
import { rankSuccessors, topCandidateIds } from './successors.js';
import { generateQuestions } from './questions.js';
import { HANDOVER_MARKER } from './actions.js';
import { pageEditorIds, searchContributedPages } from './confluence.js';
import { countOpen, fetchContributors, fetchGraphWork, searchOpen, sleep } from './sources.js';

const MAX_PAGES_CHECKED = 30; // contributor lookups are one call per page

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
  const questions = generateQuestions(items);
  return { items, loads, successors, questions, stats, notes };
}
