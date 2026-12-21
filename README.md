# Baton

**Hand over what someone knows, not just what they own.**

When someone resigns, goes on parental leave or moves team, the open tickets are the easy part. The expensive part is
what only they know: why a ticket is blocked, the runbook nobody else has touched, the rate limits agreed on a call.
Baton is a Forge app for Jira and Confluence that finds that knowledge while the person is still here. It ranks the
risk, asks them the right questions and hands the work to the right colleagues.

> Leaver-cleanup apps move ownership. Baton moves understanding.

Built for Atlassian Codegeist 2026.

## What it does

Pick the person who is leaving, and optionally their last day. Baton scans what they hold and shows:

1. **A knowledge footprint across Jira, Confluence and Goals.** It covers open Jira issues, the Confluence pages they
   contributed to, and the goals and projects they own. Pages and goals come from the **Teamwork Graph**. Confluence
   search fills in pages the graph has not indexed yet.
2. **An explainable risk score for every item.** Every point comes with a reason you can read: *Blocked*,
   *Only they have edited it*, *2 comments from them, none from anyone else*, *Due in 2 days*, *Owns this project*.
   No black box, and no score for the person, only for their work.
3. **"Needs a handover conversation".** These are the ten riskiest items, balanced across sources so one kind of work
   cannot crowd out the rest.
4. **Who could take it.** Colleagues already involved come first: commenters, reporters, co-editors. When nobody else
   has touched an issue, Baton suggests people who can be assigned in that project, least loaded first, and spreads the
   suggestions so a dozen issues do not all land on one person. Bots and integration accounts are never suggested.
5. **One-click handover.** "Hand to …" reassigns the Jira issue and keeps the leaver watching it until they go.
6. **A handover interview.** It asks specific questions generated from what the data shows, for example *CLSD-6 is
   blocked. What is it waiting on, and who can unblock it?* or *You are the only person who has edited "Payment retry
   runbook". Who should own it from now on?* Each answer is saved where the next owner will look: as a comment on the
   Jira issue, or as a footer comment on the Confluence page. Both are marked **Baton handover note**.
7. **Handover readiness.** One progress bar for the manager: conversations covered, questions answered and items
   handed over.

Everything runs as the signed-in user through `requestJira`, `requestConfluence` and `requestTeamworkGraph`, so Baton
only ever shows or changes what that user can already see. It has no backend, no storage and no egress.

## Try it

1. Open **Apps → Baton** in Jira.
2. On a quiet site, click **Load demo scenario**. It creates 6 realistic issues for the chosen person (blocked, overdue,
   due soon, quiet), all labelled `baton-demo`. It also creates 8 example Confluence pages written by you: runbooks,
   agreed rate limits, vendor and key-account notes, a release checklist and an open incident review. If you load the
   demo again, the existing pages are reused rather than duplicated.
3. Choose **yourself** as the person leaving and click **Scan what they know**.

To clean up, find the demo issues with the JQL `labels = baton-demo`. The demo pages are in the space you picked.

## How it works

```
src/frontend/index.jsx   UI Kit page: person picker, inventory, interview, readiness, demo loader
src/logic/scan.js        builds one person's inventory and successor suggestions
src/logic/sources.js     Jira search and counts, Teamwork Graph queries (rich → basic → minimal fallbacks)
src/logic/confluence.js  Confluence search fallback, page editors from version history, demo pages, page notes
src/logic/risk.js        deterministic, explainable scoring for issues, pages and goals
src/logic/successors.js  successor ranking from involvement and workload
src/logic/questions.js   interview questions from templates, never the same question more than twice
src/logic/urgent.js      the balanced "needs a handover conversation" list
src/logic/actions.js     write actions: handover notes, reassignment
```

All logic is plain JavaScript with no Forge imports, so it runs under `node --test` with fake Jira, Confluence and
graph clients.

### Teamwork Graph usage

Baton reads a person's work with `atlassianUserWorkQuery` (Confluence pages, Atlassian goals and projects, with owners),
and page contributors with `confluencePageContributors`. The graph is a preview API, so every query has simpler
fallbacks. When the graph lags behind new pages or their contributors, Baton falls back to Confluence search and page
version history. Each fallback is shown as a note on the page instead of failing silently.

## Develop

Requires the Forge CLI and Node 22 or later.

```bash
npm install
node --test tests/*.test.js
forge lint
forge deploy
forge install --upgrade --site <your-site>.atlassian.net --product jira
forge install --upgrade --site <your-site>.atlassian.net --product confluence
```

Accept the new scopes when the upgrade asks.

### Permissions

| Scope | Why |
|---|---|
| `read:jira-user`, `read:jira-work` | people, open issues, workload counts, assignable users |
| `write:jira-work` | handover comments, reassignment, watcher, demo issues |
| `read:graph:*` | pages, goals, projects and contributors from the Teamwork Graph |
| `read:page:confluence`, `read:space:confluence`, `search:confluence` | Confluence search fallback and page editors |
| `write:page:confluence` | demo pages |
| `write:comment:confluence` | handover notes on pages |

## Limits

- The scan covers the 100 most recently updated open issues and checks editors on the 30 most recently edited pages.
- Answers about goals stay in the app for now: Baton does not write to goals yet.
- The risk weights are deliberately simple and readable. They are in `src/logic/risk.js`, next to their tests.
