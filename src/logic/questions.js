// Handover interview: specific questions generated from what the data shows.
// Templates only, so it works without any AI. Each question says where its answer should be written back.
const PRECEDENCE = ['blocked', 'sole-editor', 'goal-owner', 'project-risk', 'overdue', 'due-soon', 'alone', 'one-other-editor', 'editors-unknown', 'priority'];

/**
 * The numeric Confluence page id behind an item id (`page:<id>`). Graph ids can be ARIs
 * (ari:cloud:confluence:<site>:page/123), REST ids are already numeric. Null when there is none.
 */
export function confluencePageId(itemId) {
  const m = /^(?:.*[/:])?(\d+)$/.exec(String(itemId ?? '').replace(/^page:/, ''));
  return m ? m[1] : null;
}

const lower = (text) => text.charAt(0).toLowerCase() + text.slice(1);

function build(item, code, reason) {
  const label = item.key ? `${item.key} "${item.title}"` : `"${item.title}"`;
  switch (code) {
    case 'blocked':
      return { text: `${label} is blocked. What is it waiting on, and who can unblock it?`, target: 'jira-comment' };
    case 'sole-editor':
      return { text: `You are the only person who has edited ${label}. Is it still accurate, and who should own it from now on?`, target: 'page-note' };
    case 'goal-owner':
      return { text: `You own ${label}. What is its real status, and who should post the next update?`, target: 'goal-note' };
    case 'project-risk':
      return { text: `${label} is ${lower(reason?.text ?? 'marked at risk')}. What is the cause, and what is the plan?`, target: 'goal-note' };
    case 'overdue':
      return { text: `${label} is ${lower(reason?.text ?? 'overdue')}. What is left to do, and is a new date realistic?`, target: 'jira-comment' };
    case 'due-soon':
      return { text: `${label} is ${lower(reason?.text ?? 'due soon')}. What is left, and what could still go wrong?`, target: 'jira-comment' };
    case 'alone':
      return { text: `Nobody else has commented on ${label}. What should the next owner know that is not written down?`, target: 'jira-comment' };
    case 'one-other-editor':
      return { text: `Only one other person has edited ${label}. What would they need to keep it up to date on their own?`, target: 'page-note' };
    case 'editors-unknown':
      return { text: `Is ${label} still accurate, and who else knows enough to keep it up to date?`, target: 'page-note' };
    case 'priority':
      return { text: `${label} is ${lower(reason?.text ?? 'high priority')}. Who depends on it, and what do they need from the next owner?`, target: 'jira-comment' };
    default:
      return { text: `What should the next owner of ${label} know?`, target: item.source === 'jira' ? 'jira-comment' : 'page-note' };
  }
}

/**
 * One question per risky item, highest risk first. At most `perType` questions share a template, so a person with
 * twenty overdue tickets is not asked the same thing eight times: later items use their next-best signal instead.
 */
export function generateQuestions(items, { limit = 8, perType = 2 } = {}) {
  const used = new Map();
  const questions = [];
  const risky = items.filter((item) => item.risk.level !== 'low').sort((a, b) => b.risk.score - a.risk.score);
  for (const item of risky) {
    if (questions.length >= limit) break;
    const reasons = new Map(item.risk.reasons.filter((r) => r.points > 0).map((r) => [r.code, r]));
    const code = PRECEDENCE.find((c) => reasons.has(c) && (used.get(c) ?? 0) < perType);
    if (!code) continue;
    used.set(code, (used.get(code) ?? 0) + 1);
    questions.push({
      id: `q:${item.id}`, itemId: item.id, code, issueKey: item.key, url: item.url,
      pageId: item.source === 'confluence' ? confluencePageId(item.id) ?? undefined : undefined,
      ...build(item, code, reasons.get(code)),
    });
  }
  return questions;
}
