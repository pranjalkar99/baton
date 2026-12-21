// Confluence REST, used in two places: a fallback page source when the Teamwork Graph returns no pages, and the
// demo scenario's example pages. `confluence` is requestConfluence from @forge/bridge (runs as the signed-in user).
import { assertId } from './sources.js';
import { handoverNoteStorage } from './actions.js';

async function cjson(confluence, path, init) {
  const res = await confluence(path, init);
  if (!res.ok) {
    let detail = '';
    try { const j = await res.json(); detail = j.message ?? j.errors?.map((e) => e.title ?? e.message).join(' ') ?? ''; } catch { /* none */ }
    const err = new Error(`Confluence ${path.split('?')[0]} failed: ${res.status}${detail ? ` (${detail})` : ''}`);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}
const post = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });

/** Current pages the person has contributed to, newest first: [{kind:'page', id, title, url, lastUpdatedAt, space, via:'rest'}]. */
export async function searchContributedPages(confluence, accountId, limit = 25) {
  const cql = `type = page AND contributor = "${assertId(accountId)}" ORDER BY lastmodified DESC`;
  const r = await cjson(confluence, `/wiki/rest/api/search?cql=${encodeURIComponent(cql)}&limit=${limit}`);
  const base = r?._links?.base ?? '';
  return (r?.results ?? [])
    .filter((x) => x.content?.id && (x.content.status ?? 'current').toLowerCase() === 'current')
    .map((x) => ({
      kind: 'page', via: 'rest', id: String(x.content.id), title: x.content.title ?? x.title ?? 'Untitled page',
      url: x.content._links?.webui ? `${base}${x.content._links.webui}` : (x.url ? `${base}${x.url}` : undefined),
      lastUpdatedAt: x.lastModified, space: x.resultGlobalContainer?.title,
    }));
}

/** Everyone who saved a version of the page, as account ids, or null when Confluence would not say. */
export async function pageEditorIds(confluence, pageId) {
  try {
    const r = await cjson(confluence, `/wiki/api/v2/pages/${encodeURIComponent(pageId)}/versions?limit=50`);
    const ids = [...new Set((r?.results ?? []).map((v) => v.authorId).filter(Boolean))];
    return ids.length ? ids : null;
  } catch {
    return null;
  }
}

export async function listSpaces(confluence) {
  const r = await cjson(confluence, '/wiki/api/v2/spaces?limit=50&type=global&status=current&sort=name');
  return (r?.results ?? []).map((s) => ({ id: s.id, key: s.key, name: s.name }));
}

const DAY_NOTE = 'Last checked by me. Nobody else has reviewed this yet.';
/** Example pages for the demo: the kind of knowledge that only lives with one person. Storage-format HTML. */
export const DEMO_PAGES = [
  {
    title: 'Payment retry runbook',
    body: `<p>How to recover when card payment retries pile up. ${DAY_NOTE}</p>
<h2>When to use this</h2><p>Retry queue above 500, or EU card failures with a 3DS challenge error.</p>
<h2>Steps</h2><ol><li>Pause the retry worker from the ops console.</li><li>Check the provider status page and our open vendor ticket.</li>
<li>Replay failed retries in batches of 50, oldest first.</li><li>Post the outcome in the payments channel.</li></ol>
<h2>Gotchas</h2><p>Never replay more than 50 at once: the provider rate-limits us and blocks the merchant account for an hour.</p>`,
  },
  {
    title: 'Partner API rate limits: what we agreed',
    body: `<p>Notes from the call with the partner's platform team. Not yet in the contract. ${DAY_NOTE}</p>
<table><tbody><tr><th>Endpoint</th><th>Sustained</th><th>Burst</th></tr>
<tr><td>/orders</td><td>20 rps</td><td>50 rps</td></tr><tr><td>/refunds</td><td>5 rps</td><td>10 rps</td></tr></tbody></table>
<p>They will raise /orders to 40 rps after launch if error rates stay under 0.5%.</p>`,
  },
  {
    title: 'Vendor contacts and escalation paths',
    body: `<p>Who to call when something breaks outside our code. ${DAY_NOTE}</p>
<ul><li>Payment provider: open a P1 ticket, then ask for the named technical account manager.</li>
<li>SMS gateway: shared support inbox, response within 4 hours on business days.</li>
<li>Card network certification: renewals are due every March. Start in January.</li></ul>`,
  },
  {
    title: 'Quarterly reconciliation: how the export works',
    body: `<p>Finance needs this every quarter. ${DAY_NOTE}</p>
<ol><li>Run the export script against the read replica, never production.</li><li>Fix the known rounding issue in refunds below 1.00.</li>
<li>Send the CSV to finance with the summary tab filled in.</li></ol>
<p>The script lives on my machine for now. Moving it to the repo is on the backlog.</p>`,
  },
];

/** Creates the example pages in a space. A title that already exists gets a numbered suffix rather than failing. */
export async function seedDemoPages(confluence, { spaceId, onProgress = () => {} }) {
  const created = [];
  const warnings = [];
  for (const [i, page] of DEMO_PAGES.entries()) {
    onProgress(`Creating example Confluence page ${i + 1} of ${DEMO_PAGES.length}…`);
    let title = page.title;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const r = await cjson(confluence, '/wiki/api/v2/pages', post({
          spaceId, status: 'current', title, body: { representation: 'storage', value: page.body },
        }));
        created.push({ id: r.id, title, url: r._links?.base && r._links?.webui ? `${r._links.base}${r._links.webui}` : undefined });
        break;
      } catch (e) {
        if (e.status === 400 && /title|exist/i.test(e.message) && attempt < 2) { title = `${page.title} (${attempt + 2})`; continue; }
        if (!created.length && i === 0) throw e;
        warnings.push(`"${page.title}": ${e.message}`);
        break;
      }
    }
  }
  return { created, warnings };
}

/** Posts an interview answer as a footer comment on the page it is about, in the same layout as Jira handover notes. */
export async function addPageNote(confluence, pageId, { question, answer, personName }) {
  if (!String(answer ?? '').trim()) throw new Error('Write an answer first');
  if (!/^\d+$/.test(String(pageId ?? ''))) throw new Error('Unexpected page id');
  return cjson(confluence, '/wiki/api/v2/footer-comments', post({
    pageId: String(pageId), body: { representation: 'storage', value: handoverNoteStorage({ question, answer, personName }) },
  }));
}
