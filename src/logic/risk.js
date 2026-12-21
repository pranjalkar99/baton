// Knowledge-risk scoring. Deterministic and explainable: every point comes with a reason.
// Scores are per ITEM, never per person.
const DAY = 86_400_000;
const clamp = (n) => Math.max(0, Math.min(100, n));

export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const daysAgo = (iso, now) => (iso ? Math.floor((now - Date.parse(iso)) / DAY) : null);
export const daysAhead = (iso, now) => (iso ? Math.ceil((Date.parse(iso) - now) / DAY) : null);
export const levelOf = (score) => (score >= 50 ? 'high' : score >= 30 ? 'medium' : 'low');

/** Humans only: apps and bots (accountType other than 'atlassian') and deactivated accounts are not colleagues. */
// Some demo-site bots are plain 'atlassian' accounts, so the name is checked too.
// Integration accounts (OneAtlassian Bitbucket0, GitHub for Jira…) are named after the tool they connect.
const BOT_NAME = /(^|[\s_-])bot($|[\s_-])|automation for jira|^(oneatlassian\s+)?(bitbucket|github|gitlab|jenkins|slack|opsgenie|statuspage)\d*(\s|$)|integration|service account/i;
export const isPerson = (u) => Boolean(u?.accountId) && (!u.accountType || u.accountType === 'atlassian') && u.active !== false
  && !BOT_NAME.test(u.displayName ?? u.name ?? '');

/** Sort order for items: score, then number of risk signals, then earliest due date, then id (stable across runs). */
export function compareRisk(a, b) {
  const signals = (i) => i.risk.reasons.filter((r) => r.points > 0).length;
  const due = (i) => (i.dueDate ? Date.parse(i.dueDate) : Infinity);
  return b.risk.score - a.risk.score || signals(b) - signals(a) || due(a) - due(b) || String(a.id).localeCompare(String(b.id));
}

function finish(reasons) {
  const score = clamp(reasons.reduce((sum, r) => sum + r.points, 0));
  reasons.sort((a, b) => b.points - a.points);
  return { score, level: levelOf(score), reasons };
}

/** issue: a Jira issue from the search API (fields: assignee, status, priority, duedate, updated, labels, issuelinks, comment). */
export function scoreIssue(issue, now = Date.now()) {
  const f = issue.fields ?? {};
  const personId = f.assignee?.accountId;
  const reasons = [];
  const add = (code, points, text) => reasons.push({ code, points, text });

  const labels = (f.labels ?? []).map((l) => l.toLowerCase());
  const blockedByLink = (f.issuelinks ?? []).some((l) => l.inwardIssue && /is blocked by/i.test(l.type?.inward ?? ''));
  if (labels.includes('blocked') || /block/i.test(f.status?.name ?? '') || blockedByLink) {
    add('blocked', 25, 'Blocked');
  }

  if (f.comment) {
    const comments = f.comment.comments ?? [];
    const others = new Set(comments.filter((c) => isPerson(c.author)).map((c) => c.author.accountId).filter((id) => id !== personId));
    const own = comments.filter((c) => c.author?.accountId === personId).length;
    if (others.size === 0) {
      // Talking to themselves is a stronger signal than silence: the context exists, but only in their head.
      if (own > 0) add('alone', 25, `${plural(own, 'comment')} from them, none from anyone else`);
      else add('alone', 15, 'No discussion on the issue at all');
    } else if (others.size === 1) {
      add('few-others', 10, 'Only one other person has commented');
    }
  }

  const due = daysAhead(f.duedate, now);
  if (due !== null) {
    if (due < 0) {
      // A date missed by a year is an abandoned ticket, not an urgent one: don't let it outrank live work.
      // Graded so that 3 and 21 days late do not tie.
      const late = -due;
      if (late <= 30) add('overdue', Math.min(25, 10 + Math.round(late / 2)), `Overdue by ${plural(late, 'day')}`);
      else if (late <= 180) add('overdue', 10, `Overdue by ${plural(late, 'day')}`);
      else add('abandoned', -5, `Overdue by ${plural(late, 'day')}, probably abandoned`);
    } else if (due <= 14) {
      const points = due <= 3 ? 18 : due <= 7 ? 15 : 10;
      add('due-soon', points, due === 0 ? 'Due today' : `Due in ${plural(due, 'day')}`);
    }
  }

  const priority = f.priority?.name ?? '';
  if (/highest|critical|blocker/i.test(priority)) add('priority', 18, `${priority} priority`);
  else if (/high/i.test(priority)) add('priority', 12, `${priority} priority`);

  // The scan reads the most recently updated issues, so "recent" is nearly universal: keep it small.
  const touched = daysAgo(f.updated, now);
  if (touched !== null) {
    if (touched <= 3) add('recent', 6, touched === 0 ? 'Updated today' : `Updated ${plural(touched, 'day')} ago`);
    else if (touched <= 14) add('recent', 3, `Updated ${plural(touched, 'day')} ago`);
    else if (touched > 60) add('quiet', -10, `Quiet for ${touched} days`);
  }
  return finish(reasons);
}

/**
 * page: {lastUpdatedAt, ownerId?}; contributorIds: everyone who edited it, or null when unknown.
 */
export function scorePage(page, contributorIds, personId, now = Date.now()) {
  const reasons = [];
  const add = (code, points, text) => reasons.push({ code, points, text });

  if (contributorIds) {
    const others = contributorIds.filter((id) => id !== personId);
    if (contributorIds.includes(personId) && others.length === 0) add('sole-editor', 45, 'Only they have edited it');
    else if (others.length === 1) add('one-other-editor', 15, 'Only one other editor');
  } else {
    // Unknown is not safe either: keep the page in view instead of letting it sink below every Jira item.
    add('editors-unknown', 15, 'Other editors could not be checked');
  }
  if (page.ownerId && page.ownerId === personId) add('owner', 15, 'Listed owner');

  const touched = daysAgo(page.lastUpdatedAt, now);
  if (touched !== null) {
    if (touched <= 90) add('recent', 15, `Edited ${plural(touched, 'day')} ago`);
    else if (touched > 365) add('stale-page', -15, 'Untouched for over a year');
  }
  return finish(reasons);
}

/** goal or project from the Teamwork Graph. */
export function scoreGoal(goal, personId, now = Date.now()) {
  const reasons = [];
  const add = (code, points, text) => reasons.push({ code, points, text });
  if (goal.archived) return finish(reasons);

  if (goal.ownerId && goal.ownerId === personId) add('goal-owner', 40, goal.isProject ? 'Owns this project' : 'Owns this goal');
  const touched = daysAgo(goal.updatedAt, now);
  if (touched !== null && touched <= 30) add('goal-recent', 20, `Updated ${plural(touched, 'day')} ago`);
  const end = daysAhead(goal.dueAt, now);
  if (end !== null && end >= 0 && end <= 30) add('goal-due', 15, `Ends in ${plural(end, 'day')}`);
  if (goal.state === 'AT_RISK' || goal.state === 'OFF_TRACK') add('project-risk', 20, `Marked ${goal.state.replace('_', ' ').toLowerCase()}`);
  return finish(reasons);
}
