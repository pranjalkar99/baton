// "Load demo scenario": creates a small, realistic set of Jira issues for one person so a judge's empty site still
// shows every signal Baton scores. Everything is created as the signed-in user and labelled `baton-demo`,
// so it can be found (and deleted) with JQL: labels = baton-demo
import { assertId } from './sources.js';

export const DEMO_LABEL = 'baton-demo';
const DAY = 86_400_000;
const isoDate = (now, days) => new Date(now + days * DAY).toISOString().slice(0, 10);
const adf = (t) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] });

/**
 * The scenario. `due` is days from today (negative = overdue), `priority` is 'top' (Highest-like) or 'high'.
 * `comments` are posted by the person running the demo, so they show up as an involved colleague.
 */
export const SCENARIO = [
  { ref: 'blocked', summary: 'Payment retries fail for EU cards after 3DS change', priority: 'high', due: 4, labels: ['blocked'],
    description: 'Retries fail with a 3DS challenge error since the provider change. Waiting on the vendor ticket.', blockedBy: 'vendor' },
  { ref: 'late-short', summary: 'Rotate webhook signing secrets before the audit', priority: 'top', due: -3,
    description: 'Secrets for the partner webhooks were last rotated 14 months ago.' },
  { ref: 'late-long', summary: 'Quarterly reconciliation report for finance', priority: 'high', due: -21,
    description: 'Finance needs the Q4 reconciliation export. The script lives on my machine for now.' },
  { ref: 'due-soon', summary: 'Rate limits for the partner API launch', priority: 'high', due: 2,
    description: 'Limits agreed on a call with the partner. Numbers are not written down anywhere yet.',
    comments: ['Partner asked for 50 rps burst. Is that what we agreed?', 'Following up on this before launch.'] },
  { ref: 'shared', summary: 'Fix flaky checkout integration test', due: 12,
    description: 'Fails about 1 in 20 runs on CI.', comments: ['Saw this fail again on main today.'] },
  { ref: 'quiet', summary: 'Refund edge cases for partial captures',
    description: 'Known gaps: partial capture then full refund; refund after chargeback.' },
];
const VENDOR = { summary: 'Vendor: open support ticket for 3DS retry errors', description: 'Tracking the vendor side of the EU retry failures.' };

async function json(jira, path, init) {
  const res = await jira(path, init);
  if (!res.ok) {
    let detail = '';
    try { const j = await res.json(); detail = [...(j.errorMessages ?? []), ...Object.values(j.errors ?? {})].join(' '); } catch { /* none */ }
    throw new Error(`Jira ${path.split('?')[0]} failed: ${res.status}${detail ? ` (${detail})` : ''}`);
  }
  return res.status === 204 ? null : res.json().catch(() => null);
}
const post = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** Projects the signed-in user can create issues in. */
export async function listProjects(jira) {
  const r = await json(jira, '/rest/api/3/project/search?maxResults=50&action=create&orderBy=name');
  return (r?.values ?? []).map((p) => ({ key: p.key, name: p.name, id: p.id }));
}

/** Picks a plain issue type (Task, else Story, else the first non-subtask) and which fields its create screen has. */
export async function createMeta(jira, projectKey) {
  const types = await json(jira, `/rest/api/3/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes?maxResults=50`);
  const list = (types?.issueTypes ?? types?.values ?? []).filter((t) => !t.subtask);
  const type = list.find((t) => /^task$/i.test(t.name)) ?? list.find((t) => /^story$/i.test(t.name)) ?? list[0];
  if (!type) throw new Error(`No issue type you can create in ${projectKey}`);
  const meta = await json(jira, `/rest/api/3/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes/${type.id}?maxResults=100`);
  const fields = new Map((meta?.fields ?? meta?.values ?? []).map((f) => [f.fieldId ?? f.key, f]));
  return { issueTypeId: type.id, fields };
}

function pickPriority(field, want) {
  const names = (field?.allowedValues ?? []).map((v) => v.name).filter(Boolean);
  const order = want === 'top' ? [/^highest$/i, /^critical$/i, /^blocker$/i, /^high$/i] : [/^high$/i, /^major$/i, /^highest$/i];
  for (const re of order) {
    const hit = names.find((n) => re.test(n));
    if (hit) return { name: hit };
  }
  return null;
}

/** Builds the create payload, including only fields the project's create screen accepts. */
export function issueFields(spec, { projectKey, meta, assigneeId, now }) {
  const has = (id) => meta.fields.has(id);
  const fields = { project: { key: projectKey }, issuetype: { id: meta.issueTypeId }, summary: spec.summary };
  if (has('description') && spec.description) fields.description = adf(spec.description);
  if (has('labels')) fields.labels = [DEMO_LABEL, ...(spec.labels ?? [])];
  if (has('duedate') && spec.due != null) fields.duedate = isoDate(now, spec.due);
  if (has('priority') && spec.priority) {
    const p = pickPriority(meta.fields.get('priority'), spec.priority);
    if (p) fields.priority = p;
  }
  if (assigneeId && has('assignee')) fields.assignee = { accountId: assertId(assigneeId) };
  return fields;
}

/**
 * Creates the scenario for `personId` in `projectKey`. Returns {created: [{ref, key}], warnings: [string]}.
 * Only the first issue failing is fatal; later failures become warnings so a partial scenario is still usable.
 */
export async function seedDemo(jira, { projectKey, personId, now = Date.now(), onProgress = () => {} }) {
  const meta = await createMeta(jira, projectKey);
  const warnings = [];
  if (!meta.fields.has('duedate')) warnings.push(`${projectKey} has no Due date field on its create screen, so nothing will show as overdue.`);
  if (!meta.fields.has('labels')) warnings.push(`${projectKey} has no Labels field, so the demo issues are not labelled ${DEMO_LABEL}.`);

  const created = [];
  const createOne = async (spec, assigneeId) => {
    const fields = issueFields(spec, { projectKey, meta, assigneeId, now });
    const r = await json(jira, '/rest/api/3/issue', post({ fields }));
    if (assigneeId && !fields.assignee) {
      await json(jira, `/rest/api/3/issue/${r.key}/assignee`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accountId: assigneeId }) });
    }
    return r.key;
  };

  // The vendor ticket stays unassigned, so it never appears in the person's own inventory.
  let vendorKey = null;
  for (const [i, spec] of SCENARIO.entries()) {
    onProgress(`Creating demo issue ${i + 1} of ${SCENARIO.length}…`);
    try {
      const key = await createOne(spec, personId);
      created.push({ ref: spec.ref, key });
      for (const c of spec.comments ?? []) {
        try { await json(jira, `/rest/api/3/issue/${key}/comment`, post({ body: adf(c) })); } catch (e) { warnings.push(`Comment on ${key}: ${e.message}`); }
      }
      if (spec.blockedBy === 'vendor') {
        try {
          vendorKey ??= await createOne(VENDOR, null);
          // Jira's "Blocks" link: outwardIssue blocks inwardIssue, so the demo issue reads "is blocked by" the vendor ticket.
          await json(jira, '/rest/api/3/issueLink', post({ type: { name: 'Blocks' }, outwardIssue: { key: vendorKey }, inwardIssue: { key } }));
        } catch (e) { warnings.push(`Blocked-by link: ${e.message}`); }
      }
    } catch (e) {
      if (!created.length) throw e;
      warnings.push(`"${spec.summary}": ${e.message}`);
    }
  }
  return { created, vendorKey, warnings };
}
