// Write actions. All run as the signed-in user through requestJira, so Baton can only change what that user may change.
import { assertId } from './sources.js';

/** Text that marks a Jira comment as a Baton handover note. The scan looks for it to count answered questions. */
export const HANDOVER_MARKER = 'Baton handover note';

const KEY = /^[A-Z][A-Z0-9_]*-\d+$/;
const assertKey = (key) => {
  if (!KEY.test(key ?? '')) throw new Error('Unexpected issue key');
  return key;
};

async function send(jira, path, method, body) {
  const res = await jira(path, { method, headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) {
    let detail = '';
    try {
      const j = await res.json();
      detail = [...(j.errorMessages ?? []), ...Object.values(j.errors ?? {})].join(' ');
    } catch { /* no body */ }
    throw new Error(`Jira ${method} ${path.split('?')[0]} failed: ${res.status}${detail ? ` (${detail})` : ''}`);
  }
  return res.status === 204 ? null : res.json().catch(() => null);
}

const para = (...content) => ({ type: 'paragraph', content });
const text = (t, strong = false) => (strong ? { type: 'text', text: t, marks: [{ type: 'strong' }] } : { type: 'text', text: t });

/** Atlassian Document Format body for a handover note: marker, the question, then the answer as written. */
export function handoverNoteBody({ question, answer, personName }) {
  const lines = String(answer).trim().split(/\n+/).filter(Boolean);
  return {
    type: 'doc', version: 1,
    content: [
      para(text(`${HANDOVER_MARKER}${personName ? ` from ${personName}` : ''}`, true)),
      para(text('Q: ', true), text(question)),
      ...lines.map((l, i) => (i === 0 ? para(text('A: ', true), text(l)) : para(text(l)))),
    ],
  };
}

const escapeHtml = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Confluence storage-format equivalent of handoverNoteBody, for a footer comment on a page. All user text is escaped. */
export function handoverNoteStorage({ question, answer, personName }) {
  const lines = String(answer).trim().split(/\n+/).filter(Boolean).map(escapeHtml);
  return [
    `<p><strong>${escapeHtml(`${HANDOVER_MARKER}${personName ? ` from ${personName}` : ''}`)}</strong></p>`,
    `<p><strong>Q: </strong>${escapeHtml(question)}</p>`,
    ...lines.map((l, i) => (i === 0 ? `<p><strong>A: </strong>${l}</p>` : `<p>${l}</p>`)),
  ].join('');
}

/** Posts an interview answer as a comment on the issue it is about. */
export async function addHandoverNote(jira, issueKey, { question, answer, personName }) {
  if (!String(answer ?? '').trim()) throw new Error('Write an answer first');
  return send(jira, `/rest/api/3/issue/${assertKey(issueKey)}/comment`, 'POST', { body: handoverNoteBody({ question, answer, personName }) });
}

/**
 * Hands an issue to its successor: sets the assignee and keeps the leaver watching until they go, so questions reach them.
 * The watcher step is best effort: a failed watch must not undo a successful reassignment.
 */
export async function handOver(jira, issueKey, { toAccountId, fromAccountId }) {
  const key = assertKey(issueKey);
  await send(jira, `/rest/api/3/issue/${key}/assignee`, 'PUT', { accountId: assertId(toAccountId) });
  let watching = false;
  if (fromAccountId) {
    try {
      await send(jira, `/rest/api/3/issue/${key}/watchers`, 'POST', assertId(fromAccountId));
      watching = true;
    } catch { /* watching is a nicety */ }
  }
  return { key, toAccountId, watching };
}
