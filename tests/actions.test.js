import test from 'node:test';
import assert from 'node:assert/strict';
import { addHandoverNote, handOver, handoverNoteBody, HANDOVER_MARKER } from '../src/logic/actions.js';
import { seedDemo, issueFields, SCENARIO, DEMO_LABEL } from '../src/logic/demo.js';
import { scoreIssue } from '../src/logic/risk.js';

const ok = (body, status = 200) => ({ ok: true, status, json: async () => body });
function recorder(handler = () => ok({})) {
  const calls = [];
  const fn = async (path, init = {}) => {
    const call = { path, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    return handler(call);
  };
  fn.calls = calls;
  return fn;
}

test('handover note: marker, question and answer land as one ADF comment', async () => {
  const jira = recorder(() => ok({ id: '1' }, 201));
  await addHandoverNote(jira, 'PAY-142', { question: 'What is it waiting on?', answer: 'Stripe ticket 8812.\nContact: Ana', personName: 'Priya' });
  const [c] = jira.calls;
  assert.equal(c.method, 'POST');
  assert.equal(c.path, '/rest/api/3/issue/PAY-142/comment');
  const flat = JSON.stringify(c.body.body);
  assert.ok(flat.includes(`${HANDOVER_MARKER} from Priya`));
  assert.ok(flat.includes('Stripe ticket 8812.') && flat.includes('Contact: Ana'));
});

test('handover note: refuses empty answers and odd keys', async () => {
  const jira = recorder();
  await assert.rejects(addHandoverNote(jira, 'PAY-1', { question: 'q', answer: '  ' }), /Write an answer/);
  await assert.rejects(addHandoverNote(jira, '../x', { question: 'q', answer: 'a' }), /Unexpected issue key/);
  assert.equal(jira.calls.length, 0);
  assert.equal(handoverNoteBody({ question: 'q', answer: 'a' }).type, 'doc');
});

test('handOver: reassigns, then adds the leaver as watcher; a failed watch is not fatal', async () => {
  const jira = recorder((c) => (c.path.endsWith('/watchers') ? { ok: false, status: 403, json: async () => ({}) } : ok(null, 204)));
  const r = await handOver(jira, 'PAY-7', { toAccountId: 'ravi', fromAccountId: 'priya' });
  assert.deepEqual(jira.calls[0], { path: '/rest/api/3/issue/PAY-7/assignee', method: 'PUT', body: { accountId: 'ravi' } });
  assert.equal(jira.calls[1].body, 'priya');
  assert.equal(r.watching, false);
});

test('handOver: a failed reassignment is reported with Jira\'s reason', async () => {
  const jira = recorder(() => ({ ok: false, status: 400, json: async () => ({ errorMessages: ['User cannot be assigned'] }) }));
  await assert.rejects(handOver(jira, 'PAY-7', { toAccountId: 'ravi' }), /400 \(User cannot be assigned\)/);
});

const NOW = Date.parse('2026-12-21T00:00:00Z');
const metaFields = [
  { fieldId: 'summary' }, { fieldId: 'description' }, { fieldId: 'labels' }, { fieldId: 'duedate' }, { fieldId: 'assignee' },
  { fieldId: 'priority', allowedValues: [{ name: 'Highest' }, { name: 'High' }, { name: 'Medium' }] },
];

function fakeSite({ fields = metaFields } = {}) {
  let n = 0;
  return recorder((c) => {
    if (c.path.includes('/issuetypes?')) return ok({ issueTypes: [{ id: '5', name: 'Sub-task', subtask: true }, { id: '10', name: 'Task' }] });
    if (c.path.includes('/issuetypes/10')) return ok({ fields });
    if (c.path === '/rest/api/3/issue') return ok({ key: `DEMO-${++n}` }, 201);
    return ok({}, 201);
  });
}

test('seedDemo: creates the scenario for the person, labelled, with comments and a blocked-by link', async () => {
  const jira = fakeSite();
  const r = await seedDemo(jira, { projectKey: 'DEMO', personId: 'priya', now: NOW });
  assert.equal(r.created.length, SCENARIO.length);
  assert.deepEqual(r.warnings, []);
  const creates = jira.calls.filter((c) => c.path === '/rest/api/3/issue');
  assert.equal(creates.length, SCENARIO.length + 1); // + the vendor ticket
  const vendor = creates.find((c) => c.body.fields.summary.startsWith('Vendor'));
  assert.equal(vendor.body.fields.assignee, undefined);
  const mine = creates.filter((c) => c !== vendor);
  assert.ok(mine.every((c) => c.body.fields.assignee.accountId === 'priya' && c.body.fields.labels.includes(DEMO_LABEL)));
  assert.equal(mine.find((c) => /Rotate webhook/.test(c.body.fields.summary)).body.fields.priority.name, 'Highest');
  assert.equal(jira.calls.filter((c) => c.path.endsWith('/comment')).length, 3);
  assert.equal(jira.calls.filter((c) => c.path.endsWith('/issueLink')).length, 1);
});

test('seedDemo: skips fields the create screen lacks and says what that costs', async () => {
  const jira = fakeSite({ fields: metaFields.filter((f) => f.fieldId !== 'duedate' && f.fieldId !== 'priority') });
  const r = await seedDemo(jira, { projectKey: 'DEMO', personId: 'priya', now: NOW });
  const creates = jira.calls.filter((c) => c.path === '/rest/api/3/issue');
  assert.ok(creates.every((c) => !('duedate' in c.body.fields) && !('priority' in c.body.fields)));
  assert.ok(r.warnings.some((w) => /Due date/.test(w)));
});

test('the scenario produces a spread of risk levels when scanned', () => {
  const meta = { issueTypeId: '10', fields: new Map(metaFields.map((f) => [f.fieldId, f])) };
  const levels = SCENARIO.map((spec) => {
    const fields = issueFields(spec, { projectKey: 'DEMO', meta, assigneeId: 'priya', now: NOW });
    const comments = (spec.comments ?? []).map(() => ({ author: { accountId: 'manager' } }));
    return scoreIssue({ fields: { ...fields, updated: new Date(NOW).toISOString(), comment: { comments } } }, NOW).level;
  });
  assert.ok(levels.filter((l) => l === 'high').length >= 3, levels.join(','));
  assert.ok(levels.includes('low'));
});
