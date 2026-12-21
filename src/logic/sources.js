// Data access for the scan. `jira` is requestJira, `graph` is requestTeamworkGraph (both from @forge/bridge,
// both run as the signed-in user, so the app can only ever show what that user may already see).
const ID = /^[\w:.-]+$/;
export const assertId = (id) => {
  if (!ID.test(id ?? '')) throw new Error('Unexpected account id');
  return id;
};
import { isPerson } from './risk.js';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const userAri = (accountId) => `ari:cloud:identity::user/${assertId(accountId)}`;

async function jiraJson(jira, path, init) {
  const res = await jira(path, init);
  if (!res.ok) throw new Error(`Jira ${path.split('?')[0]} failed: ${res.status}`);
  return res.json();
}
const post = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/**
 * Everyone who could be leaving, sorted by name. Pages through users/search (app and bot accounts can fill the first
 * page on a busy site) and always includes `me`, the signed-in user, so they can run the demo on themselves.
 */
export async function listUsers(jira, { me = null, pageSize = 100, maxPages = 10 } = {}) {
  const found = new Map();
  for (let page = 0; page < maxPages; page++) {
    const users = await jiraJson(jira, `/rest/api/3/users/search?startAt=${page * pageSize}&maxResults=${pageSize}`);
    for (const u of users ?? []) if (isPerson(u)) found.set(u.accountId, { accountId: u.accountId, name: u.displayName });
    if (!users?.length || users.length < pageSize) break;
  }
  if (me?.accountId && !found.has(me.accountId)) found.set(me.accountId, { accountId: me.accountId, name: me.name });
  return [...found.values()].sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));
}

const openJql = (id) => `assignee = "${assertId(id)}" AND statusCategory != Done`;

export async function countOpen(jira, accountId) {
  const r = await jiraJson(jira, '/rest/api/3/search/approximate-count', post({ jql: openJql(accountId) }));
  return r.count;
}

const ISSUE_FIELDS = ['summary', 'status', 'priority', 'duedate', 'updated', 'labels', 'issuelinks', 'reporter', 'assignee', 'comment', 'issuetype'];

export async function searchOpen(jira, accountId, max = 100) {
  const r = await jiraJson(jira, '/rest/api/3/search/jql', post({ jql: `${openJql(accountId)} ORDER BY updated DESC`, fields: ISSUE_FIELDS, maxResults: max }));
  return r.issues ?? [];
}

// ---- Teamwork Graph -------------------------------------------------------------------------------------------

// Field availability on a Preview API can differ, so each query has fallbacks from rich to minimal.
const WORK_FIELDS = {
  // owner is the User interface, so accountId has to be read through the AtlassianUser fragment.
  rich: `... on ConfluencePage { id title webUrl lastUpdatedAt status owner { ... on AtlassianUser { accountId } } space { name } }
         ... on AtlassianGoal { id name url updatedAt archived owner { ... on AtlassianUser { accountId } } }
         ... on AtlassianProject { id name url lastUpdatedAt state owner { ... on AtlassianUser { accountId } } }`,
  basic: `... on ConfluencePage { id title webUrl lastUpdatedAt status }
          ... on AtlassianGoal { id name url updatedAt archived }
          ... on AtlassianProject { id name url lastUpdatedAt state }`,
  minimal: `... on ConfluencePage { id title }
            ... on AtlassianGoal { id name }
            ... on AtlassianProject { id name }`,
};
// Teamwork Graph rejects operations not named `<company>_<operation>` (3+ and 4+ characters).
const workQuery = (fields) => `query baton_userWork($userId: ID!, $after: String) {
  atlassianUserWorkQuery(userId: $userId, first: 25, after: $after) {
    edges { node { __typename ${fields} } }
    pageInfo { hasNextPage endCursor }
  }
}`;

const hasData = (res) => res?.data && Object.values(res.data).some((v) => v != null);

/** Normalises one graph node into {kind, id, title, url, ...} or null for types we do not show. */
export function normalizeNode(node) {
  if (!node) return null;
  if (node.__typename === 'ConfluencePage') {
    if (node.status && String(node.status).toUpperCase() !== 'CURRENT') return null; // skip drafts, trash, archived (any case)
    return { kind: 'page', id: node.id, title: node.title ?? 'Untitled page', url: node.webUrl, lastUpdatedAt: node.lastUpdatedAt, ownerId: node.owner?.accountId, space: node.space?.name };
  }
  if (node.__typename === 'AtlassianGoal' || node.__typename === 'AtlassianProject') {
    const isProject = node.__typename === 'AtlassianProject';
    return { kind: 'goal', id: node.id, isProject, title: node.name ?? 'Untitled', url: node.url, updatedAt: isProject ? node.lastUpdatedAt : node.updatedAt, archived: node.archived || node.state === 'ARCHIVED' || node.state === 'DONE' || node.state === 'CANCELLED', state: node.state, ownerId: node.owner?.accountId };
  }
  return null;
}

/** Pages, goals and projects a person has touched. Returns {level, nodes, errors}. */
export async function fetchGraphWork(graph, accountId, { maxPages = 4, pauseMs = 300 } = {}) {
  const userId = userAri(accountId);
  let lastErrors = [];
  for (const level of ['rich', 'basic', 'minimal']) {
    const nodes = [];
    const seen = new Set();
    const errors = [];
    let after = null;
    let ok = true;
    let rawNodes = 0;
    let nullNodes = 0;
    for (let page = 0; page < maxPages; page++) {
      if (page > 0) await sleep(pauseMs);
      let res;
      try {
        res = await graph(workQuery(WORK_FIELDS[level]), { userId, after });
      } catch (e) {
        // A thrown call (network, 4xx from the bridge) must not skip the simpler queries.
        errors.push(String(e?.message ?? e));
        ok = false;
        break;
      }
      if (res?.errors?.length) errors.push(...res.errors.map((e) => e?.message ?? String(e)));
      const conn = res?.data?.atlassianUserWorkQuery;
      if (!conn) { ok = false; break; } // schema rejected this field set: try the next level
      for (const edge of conn.edges ?? []) {
        if (!edge) continue;
        rawNodes++;
        if (!edge.node) { nullNodes++; continue; }
        const n = normalizeNode(edge.node);
        // The graph returns a node once per relationship (owner, contributor, viewer...): keep one.
        if (n && !seen.has(`${n.kind}:${n.id}`)) { seen.add(`${n.kind}:${n.id}`); nodes.push(n); }
      }
      if (!conn.pageInfo?.hasNextPage) break;
      after = conn.pageInfo.endCursor;
    }
    // Partial data: every node failed to resolve with these fields. That is a field problem, not an empty person.
    if (ok && rawNodes > 0 && nullNodes === rawNodes && level !== 'minimal') ok = false;
    if (ok) return { level, nodes, errors };
    lastErrors.push(...errors);
  }
  return { level: 'none', nodes: [], errors: [...new Set(lastErrors)] };
}

const CONTRIB = `query baton_pageContributors($id: ID!) {
  confluencePageContributors(id: $id, first: 25) {
    edges { node { __typename ... on AtlassianUser { accountId name } } }
  }
}`;

/** Everyone who edited a page: [{accountId, name}] or null when the graph could not say. */
export async function fetchContributors(graph, pageId) {
  const res = await graph(CONTRIB, { id: pageId });
  const conn = res?.data?.confluencePageContributors;
  if (!conn) return null;
  return (conn.edges ?? []).map((e) => e?.node).filter((n) => n?.accountId).map((n) => ({ accountId: n.accountId, name: n.name }));
}

export { hasData };
