import test from 'node:test';
import assert from 'node:assert/strict';
import { scanPerson } from '../src/logic/scan.js';
import { seedDemoPages, DEMO_PAGES, searchContributedPages } from '../src/logic/confluence.js';

const ok = (body, status = 200) => ({ ok: true, status, json: async () => body });
const P = 'priya';
const jira = async (path) => (path.includes('/search/jql') ? ok({ issues: [] }) : ok({ count: 0 }));
const emptyGraph = async () => ({ data: { atlassianUserWorkQuery: { edges: [], pageInfo: {} } } });
const searchResult = ok({
  _links: { base: 'https://s.atlassian.net/wiki' },
  results: [
    { content: { id: '11', title: 'Payment retry runbook', status: 'current', _links: { webui: '/spaces/PAY/pages/11' } }, lastModified: new Date().toISOString(), resultGlobalContainer: { title: 'Payments' } },
    { content: { id: '12', title: 'Team notes', status: 'current', _links: { webui: '/spaces/PAY/pages/12' } }, lastModified: new Date().toISOString() },
  ],
});

test('graph has no pages: Confluence search fills in, with editors from page versions', async () => {
  const calls = [];
  const confluence = async (path) => {
    calls.push(path);
    if (path.startsWith('/wiki/rest/api/search')) return searchResult;
    if (path.includes('/pages/11/versions')) return ok({ results: [{ authorId: P }, { authorId: P }] });
    if (path.includes('/pages/12/versions')) return ok({ results: [{ authorId: P }, { authorId: 'ravi' }] });
    throw new Error(path);
  };
  const r = await scanPerson({ jira, graph: emptyGraph, confluence }, { accountId: P, name: 'Priya' }, { people: new Map([[P, 'Priya'], ['ravi', 'Ravi']]), pauseMs: 0 });
  assert.equal(r.stats.pagesSeen, 2);
  assert.equal(r.stats.soleEditorPages, 1);
  assert.equal(r.items[0].title, 'Payment retry runbook');
  assert.equal(r.items[0].risk.level, 'high');
  assert.equal(r.items[0].url, 'https://s.atlassian.net/wiki/spaces/PAY/pages/11');
  assert.ok(r.notes.some((n) => /Confluence search/.test(n)));
  assert.ok(decodeURIComponent(calls[0]).includes('contributor = "priya"'));
});

test('Confluence search failing is a note, not a failed scan', async () => {
  const confluence = async () => ({ ok: false, status: 403, json: async () => ({ message: 'scope' }) });
  const r = await scanPerson({ jira, graph: emptyGraph, confluence }, { accountId: P, name: 'Priya' }, { people: new Map(), pauseMs: 0 });
  assert.ok(r.notes.some((n) => /Confluence search unavailable: .*403/.test(n)));
});

test('search rejects odd account ids before building CQL', async () => {
  await assert.rejects(searchContributedPages(async () => searchResult, 'x" OR 1=1'), /Unexpected account id/);
});

test('seedDemoPages reuses a page from an earlier run instead of creating a (2) copy', async () => {
  const bodies = [];
  let first = true;
  const confluence = async (path, init) => {
    if (path.startsWith('/wiki/api/v2/spaces/99/pages?title=')) {
      return ok({ _links: { base: 'https://s/wiki' }, results: [{ id: '500', title: DEMO_PAGES[0].title, _links: { webui: '/p/500' } }] });
    }
    const body = JSON.parse(init.body);
    bodies.push(body);
    if (first) { first = false; return { ok: false, status: 400, json: async () => ({ errors: [{ title: 'A page with this title already exists' }] }) }; }
    return ok({ id: String(bodies.length), _links: { base: 'https://s/wiki', webui: `/p/${bodies.length}` } });
  };
  const r = await seedDemoPages(confluence, { spaceId: '99' });
  assert.equal(r.created.length, DEMO_PAGES.length);
  assert.deepEqual(r.created[0], { id: '500', title: DEMO_PAGES[0].title, url: 'https://s/wiki/p/500', reused: true });
  assert.ok(bodies.every((b) => b.spaceId === '99' && b.body.representation === 'storage'));
});

test('seedDemoPages falls back to a numbered title when the clashing page cannot be found', async () => {
  let first = true;
  const confluence = async (path, init) => {
    if (path.includes('/pages?title=')) return ok({ results: [] });
    if (first) { first = false; return { ok: false, status: 400, json: async () => ({ errors: [{ title: 'A page with this title already exists' }] }) }; }
    return ok({ id: '1', _links: {} });
  };
  const r = await seedDemoPages(confluence, { spaceId: '99' });
  assert.equal(r.created[0].title, `${DEMO_PAGES[0].title} (2)`);
});

test('bots found as page editors are never suggested as successors', async () => {
  const graph = async (q) => {
    if (q.includes('pageContributors')) return { data: { confluencePageContributors: { edges: [{ node: { accountId: P, name: 'Priya' } }, { node: { accountId: 'bot1', name: 'field-demo-bot' } }] } } };
    return { data: { atlassianUserWorkQuery: { edges: [{ node: { __typename: 'ConfluencePage', id: 'p1', title: 'Runbook', status: 'current', lastUpdatedAt: new Date().toISOString() } }], pageInfo: {} } } };
  };
  const people = new Map([[P, 'Priya']]);
  const r = await scanPerson({ jira, graph }, { accountId: P, name: 'Priya' }, { people, pauseMs: 0 });
  assert.ok(!people.has('bot1'));
  assert.equal(r.stats.soleEditorPages, 1);
  assert.ok(Object.values(r.successors).flat().every((c) => c.accountId !== 'bot1'));
});
