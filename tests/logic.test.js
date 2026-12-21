import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreIssue, scorePage, scoreGoal, compareRisk } from '../src/logic/risk.js';
import { rankSuccessors, topCandidateIds, loadPenalty } from '../src/logic/successors.js';
import { generateQuestions } from '../src/logic/questions.js';

const NOW = Date.parse('2026-12-12T00:00:00Z');
const P = 'person';
const iso = (days) => new Date(NOW + days * 86_400_000).toISOString();
const issue = (fields) => ({ key: 'PAY-1', fields: { assignee: { accountId: P }, ...fields } });
const comment = (id) => ({ author: { accountId: id } });

test('blocked, nobody else commented, high priority, due soon => high risk with reasons', () => {
  const r = scoreIssue(issue({
    labels: ['Blocked'], priority: { name: 'High' }, duedate: iso(5).slice(0, 10), updated: iso(-2),
    comment: { comments: [comment(P), comment(P)] },
  }), NOW);
  assert.equal(r.level, 'high');
  assert.deepEqual(r.reasons.map((x) => x.code).sort(), ['alone', 'blocked', 'due-soon', 'priority', 'recent']);
  assert.equal(r.score, 83); // 25 blocked + 25 alone + 15 due in 5 days + 12 High + 6 updated 2 days ago
});

test('blocked is detected from an "is blocked by" link and from the status name', () => {
  const link = scoreIssue(issue({ issuelinks: [{ type: { inward: 'is blocked by' }, inwardIssue: { key: 'X-1' } }] }), NOW);
  assert.ok(link.reasons.some((x) => x.code === 'blocked'));
  const outward = scoreIssue(issue({ issuelinks: [{ type: { outward: 'blocks' }, outwardIssue: { key: 'X-1' } }] }), NOW);
  assert.ok(!outward.reasons.some((x) => x.code === 'blocked'));
  const status = scoreIssue(issue({ status: { name: 'Blocked' } }), NOW);
  assert.ok(status.reasons.some((x) => x.code === 'blocked'));
});

test('shared issue that has been quiet scores low; score never leaves 0..100', () => {
  const r = scoreIssue(issue({ updated: iso(-90), comment: { comments: [comment('a'), comment('b')] } }), NOW);
  assert.equal(r.level, 'low');
  assert.equal(r.score, 0);
});

test('missing comment data adds no "alone" points (unknown is not risky)', () => {
  const r = scoreIssue(issue({}), NOW);
  assert.ok(!r.reasons.some((x) => x.code === 'alone'));
});

test('long overdue means abandoned: it must not outrank live work', () => {
  const recent = scoreIssue(issue({ duedate: iso(-3).slice(0, 10), priority: { name: 'High' } }), NOW);
  const year = scoreIssue(issue({ duedate: iso(-400).slice(0, 10), priority: { name: 'High' } }), NOW);
  const mid = scoreIssue(issue({ duedate: iso(-100).slice(0, 10) }), NOW);
  assert.ok(year.score < recent.score);
  assert.ok(year.reasons.some((x) => x.code === 'abandoned' && /probably abandoned/.test(x.text)));
  assert.equal(mid.reasons.find((x) => x.code === 'overdue').points, 10);
});

test('bots and deactivated users do not count as someone else', () => {
  const bot = { author: { accountId: 'bot', accountType: 'app' } };
  const gone = { author: { accountId: 'gone', accountType: 'atlassian', active: false } };
  const r = scoreIssue(issue({ comment: { comments: [bot, gone, comment(P)] } }), NOW);
  assert.ok(r.reasons.some((x) => x.code === 'alone'));
  const human = scoreIssue(issue({ comment: { comments: [{ author: { accountId: 'ravi', accountType: 'atlassian' } }, comment(P)] } }), NOW);
  assert.ok(!human.reasons.some((x) => x.code === 'alone'));
});

test('overdue issue', () => {
  const r = scoreIssue(issue({ duedate: iso(-3).slice(0, 10) }), NOW);
  assert.match(r.reasons.find((x) => x.code === 'overdue').text, /Overdue by 3 days/);
});

test('page: sole editor is high-ish, shared page is lower, unknown contributors adds nothing', () => {
  const page = { lastUpdatedAt: iso(-10), ownerId: P };
  const sole = scorePage(page, [P], P, NOW);
  assert.equal(sole.score, 75);
  assert.equal(sole.level, 'high');
  const shared = scorePage({ lastUpdatedAt: iso(-10) }, [P, 'b', 'c'], P, NOW);
  assert.equal(shared.level, 'low');
  const unknown = scorePage({ lastUpdatedAt: iso(-10) }, null, P, NOW);
  assert.ok(!unknown.reasons.some((x) => x.code === 'sole-editor'));
  const stale = scorePage({ lastUpdatedAt: iso(-400) }, [P], P, NOW);
  assert.ok(stale.score < sole.score);
});

test('goal: owned and recently updated is medium+, archived is zero', () => {
  const g = scoreGoal({ ownerId: P, updatedAt: iso(-3), dueAt: iso(10) }, P, NOW);
  assert.equal(g.score, 75);
  assert.equal(scoreGoal({ ownerId: P, archived: true, updatedAt: iso(-1) }, P, NOW).score, 0);
  assert.equal(scoreGoal({ ownerId: 'other', updatedAt: iso(-100) }, P, NOW).score, 0);
});

const items = [
  { id: 'j1', involved: [{ accountId: 'ravi', kind: 'commented', count: 3 }, { accountId: 'mia', kind: 'reported', count: 1 }] },
  { id: 'p1', involved: [{ accountId: 'ravi', kind: 'edited', count: 1 }] },
  { id: 'j2', involved: [] },
  { id: 'j3', involved: [{ accountId: P, kind: 'commented', count: 5 }] },
];

test('successors: strongest involvement first, never the leaver, fallback uses affinity', () => {
  const r = rankSuccessors(items, { personId: P });
  assert.equal(r.j1[0].accountId, 'ravi');
  assert.deepEqual(r.j1[0].reasons, ['commented 3 times']);
  assert.ok(r.j1.every((c) => c.accountId !== P));
  assert.equal(r.j2[0].accountId, 'ravi'); // involved in 2 other items
  assert.match(r.j2[0].reasons[0], /involved in 2 other items/);
  assert.ok(r.j3.every((c) => c.accountId !== P));
});

test('successors: heavy workload lowers rank but does not exclude', () => {
  const r = rankSuccessors(items, { personId: P, loads: { ravi: 500, mia: 2 } });
  assert.equal(loadPenalty(500), 10);
  assert.equal(r.j1[0].accountId, 'mia');
  assert.equal(r.j1[1].accountId, 'ravi');
  assert.ok(r.j1[1].reasons.includes('500 open issues'));
});

test('successors: people we cannot name are not suggested', () => {
  const r = rankSuccessors(items, { personId: P, eligible: (id) => id !== 'ravi' });
  assert.ok(Object.values(r).flat().every((c) => c.accountId !== 'ravi'));
  assert.equal(r.j1[0].accountId, 'mia');
});

test('topCandidateIds orders by total involvement', () => {
  assert.deepEqual(topCandidateIds(items, P, 5), ['ravi', 'mia']);
  assert.deepEqual(topCandidateIds(items, P, 1), ['ravi']);
});

test('questions: one specific question per risky item, highest risk first, none for low risk', () => {
  const scored = [
    { id: 'a', source: 'jira', key: 'PAY-1', title: 'Retry logic', risk: { score: 90, level: 'high', reasons: [{ code: 'alone', points: 25 }, { code: 'blocked', points: 25 }] } },
    { id: 'b', source: 'confluence', title: 'Runbook', risk: { score: 75, level: 'high', reasons: [{ code: 'sole-editor', points: 45 }] } },
    { id: 'c', source: 'jira', key: 'PAY-2', title: 'Minor', risk: { score: 5, level: 'low', reasons: [] } },
    { id: 'd', source: 'goal', title: 'Reduce churn', risk: { score: 60, level: 'high', reasons: [{ code: 'goal-owner', points: 40 }] } },
  ];
  const qs = generateQuestions(scored);
  assert.deepEqual(qs.map((q) => q.itemId), ['a', 'b', 'd']);
  assert.match(qs[0].text, /PAY-1 "Retry logic" is blocked/);
  assert.equal(qs[0].target, 'jira-comment');
  assert.equal(qs[1].target, 'page-note');
  assert.equal(qs[2].target, 'goal-note');
  assert.equal(generateQuestions(scored, { limit: 1 }).length, 1);
});

test('overdue points are graded: 3 and 21 days late no longer tie', () => {
  const pts = (d) => scoreIssue(issue({ duedate: iso(-d).slice(0, 10) }), NOW).reasons.find((x) => x.code === 'overdue').points;
  assert.ok(pts(21) > pts(3));
  assert.ok(pts(30) <= 25);
  const scores = new Set([1, 3, 7, 14, 21, 30].map((d) => scoreIssue(issue({ duedate: iso(-d).slice(0, 10) }), NOW).score));
  assert.ok(scores.size >= 5);
});

test('ten realistic overdue tickets no longer collapse into two scores', () => {
  const tickets = Array.from({ length: 10 }, (_, i) => issue({
    duedate: iso(-(i * 3 + 1)).slice(0, 10),
    priority: { name: ['Highest', 'High', 'Medium'][i % 3] },
    updated: iso(-(i % 5)),
    comment: { comments: i % 2 ? [comment(P)] : [] },
  }));
  const scores = new Set(tickets.map((t) => scoreIssue(t, NOW).score));
  assert.ok(scores.size >= 7, `only ${scores.size} distinct scores`);
});

test('silence scores lower than someone only talking to themselves', () => {
  const silent = scoreIssue(issue({ comment: { comments: [] } }), NOW);
  const self = scoreIssue(issue({ comment: { comments: [comment(P)] } }), NOW);
  assert.ok(self.score > silent.score);
});

test('compareRisk breaks ties by signals, then due date, then id', () => {
  const mk = (id, score, n, dueDate) => ({ id, dueDate, risk: { score, reasons: Array.from({ length: n }, () => ({ points: 1 })) } });
  const sorted = [mk('c', 50, 2, '2026-12-20'), mk('b', 50, 2, '2026-12-14'), mk('a', 50, 3, null), mk('d', 60, 1, null)].sort(compareRisk);
  assert.deepEqual(sorted.map((x) => x.id), ['d', 'a', 'b', 'c']);
});

test('page with unknown editors stays visible instead of sinking', () => {
  const unknown = scorePage({ lastUpdatedAt: iso(-10) }, null, P, NOW);
  assert.ok(unknown.reasons.some((x) => x.code === 'editors-unknown'));
  assert.notEqual(unknown.level, 'low');
});

test('questions: at most two per template, later items use their next signal', () => {
  const overdue = (i, extra = []) => ({ id: `o${i}`, source: 'jira', key: `PAY-${i}`, title: `T${i}`,
    risk: { score: 80 - i, level: 'high', reasons: [{ code: 'overdue', points: 20, text: `Overdue by ${i + 2} days` }, ...extra] } });
  const items = [overdue(1), overdue(2), overdue(3, [{ code: 'alone', points: 15, text: 'x' }]), overdue(4)];
  const qs = generateQuestions(items);
  assert.deepEqual(qs.map((q) => q.code), ['overdue', 'overdue', 'alone']);
  assert.match(qs[0].text, /PAY-1 "T1" is overdue by 3 days/);
  assert.equal(qs[0].issueKey, 'PAY-1');
});

test('bots with ordinary atlassian accounts are not people', async () => {
  const { isPerson } = await import('../src/logic/risk.js');
  assert.equal(isPerson({ accountId: 'b', accountType: 'atlassian', displayName: 'field-demo-bot' }), false);
  assert.equal(isPerson({ accountId: 'a', accountType: 'atlassian', displayName: 'Automation for Jira' }), false);
  assert.equal(isPerson({ accountId: 'r', accountType: 'atlassian', displayName: 'Robert Botha' }), true);
});

test('listUsers pages past bot-filled pages and always includes the signed-in user', async () => {
  const { listUsers } = await import('../src/logic/sources.js');
  const bots = Array.from({ length: 2 }, (_, i) => ({ accountId: `app${i}`, accountType: 'app', displayName: `App ${i}` }));
  const pages = [bots, [{ accountId: 'z1', accountType: 'atlassian', displayName: 'Zoe' }]];
  const calls = [];
  const jira = async (path) => {
    calls.push(path);
    const start = Number(/startAt=(\d+)/.exec(path)[1]);
    return { ok: true, json: async () => pages[start / 2] ?? [] };
  };
  const list = await listUsers(jira, { me: { accountId: 'me1', name: 'Pranjal Kar' }, pageSize: 2 });
  assert.deepEqual(list.map((u) => u.name), ['Pranjal Kar', 'Zoe']);
  assert.equal(calls.length, 2);
});
