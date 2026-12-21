import test from 'node:test';
import assert from 'node:assert/strict';
import { pickUrgent } from '../src/logic/urgent.js';
import { confluencePageId, generateQuestions } from '../src/logic/questions.js';
import { handoverNoteStorage, HANDOVER_MARKER } from '../src/logic/actions.js';
import { addPageNote } from '../src/logic/confluence.js';
import { fillFromJiraSuccessors, scanPerson } from '../src/logic/scan.js';
import { isPerson } from '../src/logic/risk.js';

const it = (id, source, score) => ({ id, source, risk: { score, level: score >= 50 ? 'high' : score >= 30 ? 'medium' : 'low', reasons: [] } });

test('pickUrgent: at most 4 per source first, then fills with the next best, max 10', () => {
  const items = [
    ...Array.from({ length: 8 }, (_, i) => it(`goal:${i}`, 'goal', 90 - i)),
    it('jira:A-1', 'jira', 60), it('jira:A-2', 'jira', 40),
    it('page:1', 'confluence', 55),
    it('jira:A-3', 'jira', 10), // low risk never shown
  ];
  const r = pickUrgent(items);
  assert.equal(r.length, 10);
  assert.deepEqual(r.map((i) => i.id), ['goal:0', 'goal:1', 'goal:2', 'goal:3', 'goal:4', 'goal:5', 'goal:6', 'jira:A-1', 'page:1', 'jira:A-2']);
  // goals 4..6 only got in as fillers; goal:7 is left out because jira and pages took their reserved slots
  assert.ok(!r.some((i) => i.id === 'goal:7'));
  assert.ok(r.every((x, i) => i === 0 || r[i - 1].risk.score >= x.risk.score));
});

test('pickUrgent: balanced when every source has plenty', () => {
  const items = ['goal', 'jira', 'confluence'].flatMap((s) => Array.from({ length: 6 }, (_, i) => it(`${s}:${i}`, s, s === 'goal' ? 95 - i : 70 - i)));
  const r = pickUrgent(items);
  assert.equal(r.length, 10);
  const count = (s) => r.filter((i) => i.source === s).length;
  assert.equal(count('goal'), 4);
  assert.equal(count('jira') + count('confluence'), 6);
  assert.equal(pickUrgent([]).length, 0);
});

test('confluencePageId: numeric, ARI and non-numeric ids', () => {
  assert.equal(confluencePageId('page:12345'), '12345');
  assert.equal(confluencePageId('page:ari:cloud:confluence:abc-123:page/98765'), '98765');
  assert.equal(confluencePageId('page:page-1'), null);
  assert.equal(confluencePageId(undefined), null);
});

test('questions carry pageId for confluence items only', () => {
  const reasons = [{ code: 'sole-editor', points: 60, text: 'Only they edited it' }];
  const items = [
    { id: 'page:ari:cloud:confluence:x:page/42', source: 'confluence', title: 'Runbook', risk: { score: 60, level: 'high', reasons } },
    { id: 'goal:g', source: 'goal', title: 'Goal', risk: { score: 60, level: 'high', reasons: [{ code: 'goal-owner', points: 60 }] } },
  ];
  const [page, goal] = generateQuestions(items);
  assert.equal(page.pageId, '42');
  assert.equal(goal.pageId, undefined);
});

test('page note: storage-format marker/Q/A, user text escaped, posted as a footer comment', async () => {
  const html = handoverNoteStorage({ question: 'Is <it> accurate?', answer: 'Yes & no\n<script>x</script>', personName: 'Priya' });
  assert.ok(html.includes(`<strong>${HANDOVER_MARKER} from Priya</strong>`));
  assert.ok(html.includes('Is &lt;it&gt; accurate?'));
  assert.ok(html.includes('<p><strong>A: </strong>Yes &amp; no</p><p>&lt;script&gt;x&lt;/script&gt;</p>'));
  assert.ok(!html.includes('<script>'));

  const calls = [];
  const confluence = async (path, init) => { calls.push({ path, init }); return { ok: true, status: 200, json: async () => ({ id: 'c1' }) }; };
  await addPageNote(confluence, '42', { question: 'Q?', answer: 'A.', personName: 'Priya' });
  assert.equal(calls[0].path, '/wiki/api/v2/footer-comments');
  assert.equal(calls[0].init.method, 'POST');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.pageId, '42');
  assert.equal(body.body.representation, 'storage');
  assert.ok(body.body.value.includes(HANDOVER_MARKER));
  await assert.rejects(addPageNote(confluence, '42', { question: 'Q', answer: '  ' }), /answer/);
  await assert.rejects(addPageNote(confluence, 'x/1', { question: 'Q', answer: 'a' }), /page id/);
});

// ---- assignable successors -------------------------------------------------------------------------------------

const NOW = Date.parse('2026-12-12T00:00:00Z');
const P = 'priya';
const SELF = 'https://demo.atlassian.net/rest/api/3/issue/1';
const lonely = (key) => ({ key, self: SELF, fields: { summary: key, assignee: { accountId: P }, reporter: { accountId: P }, labels: ['blocked'], updated: new Date(NOW).toISOString(), comment: { comments: [] } } });

function fakeJira({ assignableFails = false } = {}) {
  const calls = [];
  const loads = { ana: 30, ben: 2, cy: 10, dee: 70, ed: 1, fay: 0 };
  const fn = async (path, init) => {
    calls.push(path);
    const ok = (body) => ({ ok: true, status: 200, json: async () => body });
    if (path.includes('/search/approximate-count')) {
      const id = /"([^"]+)"/.exec(JSON.parse(init.body).jql)[1];
      return ok({ count: loads[id] ?? 5 });
    }
    if (path.includes('/search/jql')) return ok({ issues: [lonely('PAY-1'), lonely('PAY-2'), lonely('OPS-9')] });
    if (path.includes('/user/assignable/multiProjectSearch')) {
      if (assignableFails) return { ok: false, status: 500 };
      return ok([
        { accountId: P, displayName: 'Priya', accountType: 'atlassian' },
        { accountId: 'bot1', displayName: 'Deploy bot', accountType: 'app' },
        ...['ana', 'ben', 'cy', 'dee', 'ed', 'fay'].map((id) => ({ accountId: id, displayName: id.toUpperCase(), accountType: 'atlassian', active: true })),
      ]);
    }
    throw new Error(`unexpected ${path}`);
  };
  fn.calls = calls;
  return fn;
}
const graph = async () => ({ data: { atlassianUserWorkQuery: { edges: [], pageInfo: { hasNextPage: false } } } });

test('jira items with nobody involved get assignable, least loaded successors (one lookup per project)', async () => {
  const jira = fakeJira();
  const people = new Map([[P, 'Priya']]);
  const r = await scanPerson({ jira, graph }, { accountId: P, name: 'Priya' }, { people, now: NOW, pauseMs: 0 });
  const c = r.successors['jira:PAY-1'];
  // only the first 5 people are looked up: ana, ben, cy, dee, ed (fay is never counted)
  assert.deepEqual(c.map((x) => x.accountId), ['ed', 'ben', 'cy']);
  assert.deepEqual(c[0].reasons, ['can take PAY work', '1 open issue']);
  assert.equal(c[0].score, 0);
  // the next issue in the same project goes to the next least loaded person, so work is spread
  assert.equal(r.successors['jira:PAY-2'][0].accountId, 'ben');
  assert.deepEqual(r.successors['jira:PAY-2'][0].reasons, ['can take PAY work', '2 open issues']);
  assert.deepEqual(r.successors['jira:OPS-9'][0].reasons, ['can take OPS work', '1 open issue']);
  assert.equal(jira.calls.filter((p) => p.includes('multiProjectSearch')).length, 2);
  assert.ok(jira.calls.some((p) => p.includes('projectKeys=PAY')));
  assert.equal(people.get('ed'), 'ED');
  assert.ok(!c.some((x) => x.accountId === P || x.accountId === 'bot1'));
  // loads cached: each person counted once even across two projects
  assert.equal(jira.calls.filter((p) => p.includes('approximate-count')).length, 1 + 5);
});

test('assignable lookup failing never breaks the scan', async () => {
  const r = await scanPerson({ jira: fakeJira({ assignableFails: true }), graph }, { accountId: P, name: 'Priya' }, { people: new Map([[P, 'Priya']]), now: NOW, pauseMs: 0 });
  assert.equal(r.items.length, 3);
  assert.deepEqual(r.successors['jira:PAY-1'], []);
});

test('integration accounts named after their tool are not people', () => {
  for (const name of ['OneAtlassian Bitbucket', 'OneAtlassian Bitbucket0', 'GitHub', 'Jenkins integration', 'config-fy26-bot']) {
    assert.equal(isPerson({ accountId: 'x', accountType: 'atlassian', displayName: name }), false, name);
  }
  for (const name of ['Ryan Lee', 'Max Taylor', 'Abbot Smith', 'Sam Slackman']) {
    assert.equal(isPerson({ accountId: 'x', accountType: 'atlassian', displayName: name }), true, name);
  }
});

test('pages and goals nobody else touched get the people suggested for most Jira work', () => {
  const items = [
    { id: 'jira:A-1', source: 'jira' }, { id: 'jira:A-2', source: 'jira' }, { id: 'jira:A-3', source: 'jira' },
    { id: 'page:1', source: 'confluence' }, { id: 'goal:g', source: 'goal' }, { id: 'page:2', source: 'confluence' },
  ];
  const c = (accountId) => ({ accountId, score: 0, reasons: [] });
  const successors = {
    'jira:A-1': [c('ana'), c('ben')], 'jira:A-2': [c('ana'), c('cy')], 'jira:A-3': [c('ben'), c('ana')],
    'page:2': [c('dee')],
  };
  fillFromJiraSuccessors(items, successors, { ana: 3 });
  assert.deepEqual(successors['page:1'].map((x) => x.accountId), ['ana', 'ben']);
  assert.deepEqual(successors['page:1'][0].reasons, ['first choice for 2 of their 3 Jira issues']);
  assert.equal(successors['page:1'][0].load, 3);
  assert.deepEqual(successors['goal:g'].map((x) => x.accountId), ['ana', 'ben']);
  assert.deepEqual(successors['page:2'].map((x) => x.accountId), ['dee']); // real involvement wins
  const none = { 'page:1': [] };
  fillFromJiraSuccessors([{ id: 'page:1', source: 'confluence' }], none);
  assert.deepEqual(none['page:1'], []);
});

test('pages the graph has not indexed yet are added from Confluence search', async () => {
  const jira = async (path) => (path.includes('/search/jql') ? { ok: true, status: 200, json: async () => ({ issues: [] }) } : { ok: true, status: 200, json: async () => ({ count: 0 }) });
  const graph = async (q) => {
    if (q.includes('pageContributors')) return { data: { confluencePageContributors: { edges: [{ node: { accountId: P, name: 'Priya' } }] } } };
    return { data: { atlassianUserWorkQuery: { edges: [{ node: { __typename: 'ConfluencePage', id: 'ari:cloud:confluence:s:page/11', title: 'Old runbook', status: 'current', lastUpdatedAt: new Date(NOW).toISOString() } }], pageInfo: {} } } };
  };
  const confluence = async (path) => {
    if (path.startsWith('/wiki/rest/api/search')) {
      return { ok: true, status: 200, json: async () => ({ results: [
        { content: { id: '11', title: 'Old runbook', status: 'current' }, lastModified: new Date(NOW).toISOString() },
        { content: { id: '12', title: 'New checklist', status: 'current' }, lastModified: new Date(NOW).toISOString() },
      ] }) };
    }
    if (path.includes('/versions')) return { ok: true, status: 200, json: async () => ({ results: [{ authorId: P }] }) };
    throw new Error(path);
  };
  const r = await scanPerson({ jira, graph, confluence }, { accountId: P, name: 'Priya' }, { people: new Map([[P, 'Priya']]), now: NOW, pauseMs: 0 });
  assert.equal(r.stats.pagesSeen, 2);
  assert.deepEqual(r.items.filter((i) => i.source === 'confluence').map((i) => i.title).sort(), ['New checklist', 'Old runbook']);
  assert.ok(r.notes.some((n) => /Added 1 recent page/.test(n)));
});

test('graph pages with no contributors fall back to the page version history', async () => {
  const jira = async (path) => ({ ok: true, status: 200, json: async () => (path.includes('/search/jql') ? { issues: [] } : { count: 0 }) });
  const graph = async (q) => {
    if (q.includes('pageContributors')) return { data: { confluencePageContributors: { edges: [] } } };
    return { data: { atlassianUserWorkQuery: { edges: [{ node: { __typename: 'ConfluencePage', id: 'ari:cloud:confluence:s:page/77', title: 'Runbook', status: 'current', lastUpdatedAt: new Date(NOW).toISOString() } }], pageInfo: {} } } };
  };
  const confluence = async (path) => {
    if (path.startsWith('/wiki/rest/api/search')) return { ok: true, status: 200, json: async () => ({ results: [] }) };
    if (path.includes('/pages/77/versions')) return { ok: true, status: 200, json: async () => ({ results: [{ authorId: P }, { authorId: P }] }) };
    throw new Error(path);
  };
  const r = await scanPerson({ jira, graph, confluence }, { accountId: P, name: 'Priya' }, { people: new Map([[P, 'Priya']]), now: NOW, pauseMs: 0 });
  assert.equal(r.stats.soleEditorPages, 1);
});
