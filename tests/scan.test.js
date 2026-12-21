import test from 'node:test';
import assert from 'node:assert/strict';
import { scanPerson } from '../src/logic/scan.js';
import { normalizeNode, userAri } from '../src/logic/sources.js';

const NOW = Date.parse('2026-12-12T00:00:00Z');
const P = 'priya';
const ago = (d) => new Date(NOW - d * 86_400_000).toISOString();
const SELF = 'https://demo.atlassian.net/rest/api/3/issue/1';

const jiraIssues = [
  { key: 'PAY-142', self: SELF, fields: { summary: 'Retry logic', assignee: { accountId: P }, reporter: { accountId: P }, labels: ['blocked'], priority: { name: 'High' }, updated: ago(1), comment: { comments: [{ author: { accountId: P } }] } } },
  { key: 'PAY-7', self: SELF, fields: { summary: 'Docs', assignee: { accountId: P }, reporter: { accountId: 'ravi' }, updated: ago(80), comment: { comments: [{ author: { accountId: 'ravi' } }, { author: { accountId: 'mia' } }] } } },
];

function fakeJira({ failSearch = false } = {}) {
  return async (path, init) => {
    const ok = (body) => ({ ok: true, status: 200, json: async () => body });
    if (path.includes('/search/approximate-count')) {
      const jql = JSON.parse(init.body).jql;
      return ok({ count: jql.includes('"ravi"') ? 120 : jql.includes('"mia"') ? 4 : 2 });
    }
    if (path.includes('/search/jql')) return failSearch ? { ok: false, status: 500 } : ok({ issues: jiraIssues });
    throw new Error(`unexpected ${path}`);
  };
}

const goalsAndPages = [
  { __typename: 'ConfluencePage', id: 'page-1', title: 'Payment retry runbook', webUrl: 'https://w/1', lastUpdatedAt: ago(5), status: 'CURRENT', owner: { accountId: P }, space: { name: 'Payments' } },
  { __typename: 'ConfluencePage', id: 'page-2', title: 'Team notes', webUrl: 'https://w/2', lastUpdatedAt: ago(40), status: 'CURRENT', owner: { accountId: 'mia' }, space: { name: 'Payments' } },
  { __typename: 'ConfluencePage', id: 'page-3', title: 'Old draft', lastUpdatedAt: ago(3), status: 'DRAFT' },
  { __typename: 'AtlassianGoal', id: 'goal-1', name: 'Reduce churn 10%', url: 'https://g/1', updatedAt: ago(4), owner: { accountId: P } },
  { __typename: 'AtlassianGoal', id: 'goal-2', name: 'Someone else goal', url: 'https://g/2', updatedAt: ago(4), owner: { accountId: 'mia' } },
];

function fakeGraph({ rejectRich = false, noWork = false } = {}) {
  const seen = [];
  const fn = async (query, vars) => {
    seen.push(query);
    if (query.includes('baton_pageContributors')) {
      if (vars.id === 'page-1') return { data: { confluencePageContributors: { edges: [{ node: { __typename: 'AtlassianUser', accountId: P, name: 'Priya' } }] } } };
      if (vars.id === 'page-2') return { data: { confluencePageContributors: { edges: [null, { node: { accountId: P } }, { node: { accountId: 'ravi', name: 'Ravi' } }] } } };
      return { errors: [{ message: 'forbidden' }], data: null };
    }
    if (noWork) return { data: { atlassianUserWorkQuery: null }, errors: [{ message: 'nope' }] };
    if (rejectRich && query.includes('owner {')) return { errors: [{ message: 'Field owner is not valid' }] };
    // A real graph only returns the fields the query asked for.
    const shape = (node) => (query.includes('owner {') ? node : (({ owner, space, ...rest }) => rest)(node));
    return { data: { atlassianUserWorkQuery: { edges: [...goalsAndPages.map((node) => ({ node: shape(node) })), null], pageInfo: { hasNextPage: false } } } };
  };
  fn.seen = seen;
  return fn;
}

const person = { accountId: P, name: 'Priya' };
const run = (deps) => scanPerson(deps, person, { people: new Map([[P, 'Priya']]), now: NOW, pauseMs: 0 });

test('full scan: jira + pages + goals, ranked, with successors, loads and questions', async () => {
  const people = new Map([[P, 'Priya']]);
  const r = await scanPerson({ jira: fakeJira(), graph: fakeGraph() }, person, { people, now: NOW, pauseMs: 0 });
  assert.equal(r.stats.graphLevel, 'rich');
  assert.equal(r.stats.pagesSeen, 2); // draft skipped
  assert.equal(r.stats.soleEditorPages, 1);
  assert.equal(r.stats.goals, 1); // only the goal she owns
  assert.equal(r.items[0].risk.level, 'high');
  assert.ok(r.items.every((it, i) => i === 0 || r.items[i - 1].risk.score >= it.risk.score));
  const jira = r.items.find((i) => i.key === 'PAY-142');
  assert.equal(jira.url, 'https://demo.atlassian.net/browse/PAY-142');
  assert.ok(jira.risk.reasons.some((x) => x.code === 'blocked'));
  assert.equal(people.get('ravi'), 'Ravi'); // names learned from the graph
  assert.equal(r.loads.ravi, 120);
  assert.ok(r.questions.length >= 3);
  const runbook = r.items.find((i) => i.id === 'page:page-1');
  assert.equal(runbook.risk.level, 'high');
  assert.ok(r.successors['page:page-1'].length > 0);
});

test('graph rejects the rich fields: falls back to basic, notes that ownership is unavailable', async () => {
  const g = fakeGraph({ rejectRich: true });
  const r = await run({ jira: fakeJira(), graph: g });
  assert.equal(r.stats.graphLevel, 'basic');
  assert.ok(r.notes.some((n) => /owners were not available/.test(n)));
  assert.equal(r.stats.goals, 2); // owner unknown: shown, not guessed away
});

test('graph errors on every level: Jira-only inventory, and the note shows the real error', async () => {
  const r = await run({ jira: fakeJira(), graph: fakeGraph({ noWork: true }) });
  assert.equal(r.stats.graphLevel, 'none');
  assert.equal(r.stats.graphFailed, true);
  assert.equal(r.items.length, 2);
  assert.ok(r.notes.some((n) => /unavailable: nope/.test(n)));
});

test('graph genuinely empty: says it returned nothing, not that it failed', async () => {
  const graph = async () => ({ data: { atlassianUserWorkQuery: { edges: [], pageInfo: { hasNextPage: false } } } });
  const r = await run({ jira: fakeJira(), graph });
  assert.equal(r.stats.graphLevel, 'rich');
  assert.equal(r.stats.pagesSeen, 0);
  assert.ok(!r.notes.some((n) => /unavailable/.test(n)));
});

test('lower-case page status is still treated as current', () => {
  assert.equal(normalizeNode({ __typename: 'ConfluencePage', id: 'p', title: 'X', status: 'current' }).kind, 'page');
  assert.equal(normalizeNode({ __typename: 'ConfluencePage', id: 'p', title: 'X', status: 'draft' }), null);
});

test('rich query resolves only null nodes: falls back to basic instead of showing 0 pages', async () => {
  const graph = async (query) => {
    if (query.includes('owner {')) return { data: { atlassianUserWorkQuery: { edges: [{ node: null }, { node: null }], pageInfo: {} } }, errors: [{ message: 'owner: not permitted' }] };
    if (query.includes('baton_pageContributors')) return { data: null };
    return { data: { atlassianUserWorkQuery: { edges: [{ node: { __typename: 'ConfluencePage', id: 'p1', title: 'Runbook', status: 'current', lastUpdatedAt: ago(2) } }], pageInfo: {} } } };
  };
  const r = await run({ jira: fakeJira(), graph });
  assert.equal(r.stats.graphLevel, 'basic');
  assert.equal(r.stats.pagesSeen, 1);
});

test('a thrown rich query still tries the simpler ones', async () => {
  const graph = async (query) => {
    if (query.includes('owner {')) throw new Error('400 Bad Request');
    if (query.includes('baton_pageContributors')) return { data: null };
    return { data: { atlassianUserWorkQuery: { edges: [{ node: { __typename: 'ConfluencePage', id: 'p1', title: 'Runbook', status: 'CURRENT', lastUpdatedAt: ago(2) } }], pageInfo: {} } } };
  };
  const r = await run({ jira: fakeJira(), graph });
  assert.equal(r.stats.graphLevel, 'basic');
  assert.equal(r.stats.pagesSeen, 1);
});

test('issues that already have a Baton handover note are marked', async () => {
  const issues = [{ key: 'A-1', self: SELF, fields: { summary: 'x', assignee: { accountId: P }, comment: { comments: [{ author: { accountId: P }, body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Baton handover note from Priya' }] }] } }] } } }];
  const jira = async (path) => (path.includes('/search/jql') ? { ok: true, json: async () => ({ issues }) } : { ok: true, json: async () => ({ count: 1 }) });
  const r = await run({ jira, graph: fakeGraph({ noWork: true }) });
  assert.equal(r.items[0].hasHandoverNote, true);
});

test('graph throws: scan still completes', async () => {
  const graph = async () => { throw new Error('boom'); };
  const r = await run({ jira: fakeJira(), graph });
  assert.equal(r.items.length, 2);
  assert.ok(r.notes.some((n) => /unavailable: boom/.test(n)));
});

test('contributor lookup failure leaves the page unscored for sole-editor, not wrongly flagged', async () => {
  const g = fakeGraph();
  const r = await run({ jira: fakeJira(), graph: g });
  const unknown = r.items.find((i) => i.id === 'page:page-3');
  assert.equal(unknown, undefined); // draft never listed
  const page2 = r.items.find((i) => i.id === 'page:page-2');
  assert.ok(!page2.risk.reasons.some((x) => x.code === 'sole-editor'));
});

test('names come from the issue payload; bots are ignored as colleagues', async () => {
  const issues = [{ key: 'A-1', self: SELF, fields: { summary: 'x', assignee: { accountId: P }, reporter: { accountId: 'bot', accountType: 'app', displayName: 'field-demo-bot' }, comment: { comments: [{ author: { accountId: 'mia', accountType: 'atlassian', displayName: 'Mia Chen' } }, { author: { accountId: 'bot', accountType: 'app', displayName: 'field-demo-bot' } }] } } }];
  const jira = async (path, init) => (path.includes('/search/jql') ? { ok: true, json: async () => ({ issues }) } : { ok: true, json: async () => ({ count: 1 }) });
  const people = new Map([[P, 'Priya']]);
  const r = await scanPerson({ jira, graph: fakeGraph({ noWork: true }) }, person, { people, now: NOW, pauseMs: 0 });
  assert.equal(people.get('mia'), 'Mia Chen');
  assert.ok(!people.has('bot'));
  assert.deepEqual(r.items[0].involved.map((x) => x.accountId), ['mia']);
});

test('jira failure is fatal and explicit', async () => {
  await assert.rejects(run({ jira: fakeJira({ failSearch: true }), graph: fakeGraph() }), /Jira .* failed: 500/);
});

test('account ids are validated before use in JQL or ARIs', () => {
  assert.throws(() => userAri('x" OR 1=1'), /Unexpected account id/);
  assert.equal(userAri('712020:abc-def'), 'ari:cloud:identity::user/712020:abc-def');
});

test('normalizeNode ignores unknown types and null', () => {
  assert.equal(normalizeNode(null), null);
  assert.equal(normalizeNode({ __typename: 'ConfluenceComment' }), null);
  assert.equal(normalizeNode({ __typename: 'AtlassianProject', id: 'p', name: 'X', state: 'DONE' }).archived, true);
});

test('graph operations are named <company>_<operation>, as the Teamwork Graph requires', async () => {
  const g = fakeGraph();
  await run({ jira: fakeJira(), graph: g });
  const names = g.seen.map((q) => q.match(/query (\w+)/)[1]);
  assert.ok(names.length > 0);
  assert.ok(names.every((n) => /^[A-Za-z]{3,}_[A-Za-z]{4,}$/.test(n)), names.join(','));
  assert.ok(g.seen[0].includes('... on AtlassianUser { accountId }'));
});

test('graph nodes returned once per relationship are shown once, and demo pages the index missed are added', async () => {
  const { scanPerson } = await import('../src/logic/scan.js');
  const page = { __typename: 'ConfluencePage', id: 'p1', title: 'Runbook', status: 'current', lastUpdatedAt: '2026-12-01T00:00:00Z', owner: { accountId: 'me1' } };
  const graph = async (query) => (/contributors|baton_pageContributors/.test(query)
    ? { data: null }
    : { data: { atlassianUserWorkQuery: { edges: [{ node: page }, { node: page }, { node: page }], pageInfo: { hasNextPage: false } } } });
  const jira = async () => ({ ok: true, status: 200, json: async () => ({ issues: [], count: 0 }) });
  const confluence = async () => ({ ok: true, status: 200, json: async () => ({ results: [{ authorId: 'me1' }] }) });
  const r = await scanPerson({ jira, graph, confluence }, { accountId: 'me1', name: 'Me' }, {
    people: new Map(), pauseMs: 0, knownPages: [{ id: 'p1', title: 'Runbook' }, { id: 'p2', title: 'Rate limits' }],
  });
  const pages = r.items.filter((i) => i.source === 'confluence').map((i) => i.title).sort();
  assert.deepEqual(pages, ['Rate limits', 'Runbook']);
});
