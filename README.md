# Baton

**Hand over what someone knows, not just what they own.**

When someone resigns, goes on parental leave or moves team, reassigning their open tickets is the easy part. The
expensive part is what only they know: why a ticket is blocked, the runbook nobody else has touched, the rate limits
agreed on a call. Baton is a Forge app for Jira and Confluence. It uses the Teamwork Graph to find that knowledge while
the person is still here, explains why each item is at risk, interviews them with specific questions, saves the answers
where the next owner will look and hands the work to the right colleagues. Leaver-cleanup apps move ownership. Baton
moves understanding.

Built for Atlassian Codegeist 2026. MIT licensed.

[![Watch the Baton demo video on YouTube](docs/images/01-cover.jpg)](https://youtu.be/XIsrPn9zBrc)

*Watch the 2.5 minute demo on YouTube.*

![Baton overview: handover readiness and the knowledge footprint](docs/overview.jpg)

## Why Baton

When someone leaves, the team is under pressure: tickets need new owners, deadlines do not move and the business keeps
waiting. The new owner then starts from zero. They read old tickets, dig through pages and chase the person who left for
a knowledge-transfer session. One meeting cannot carry everything a person knows, and the same gap appears when someone
goes on long leave or takes time off, not only when they depart.

<table>
  <tr>
    <td><img src="docs/images/03-pressure.jpg" alt="When someone leaves, the team is under pressure"></td>
    <td><img src="docs/images/04-new-owner.jpg" alt="The new owner starts from zero"></td>
  </tr>
  <tr>
    <td><img src="docs/images/05-kt-not-enough.jpg" alt="One KT meeting cannot carry everything they know"></td>
    <td><img src="docs/images/06-gap.jpg" alt="Leaver tools move ownership, nobody captures understanding"></td>
  </tr>
  <tr>
    <td><img src="docs/images/07-solution.jpg" alt="Baton: scan, ask, hand over"></td>
    <td><img src="docs/images/08-how-it-works.jpg" alt="How Baton works, from scattered work to a clear handover"></td>
  </tr>
</table>

## What it does

Pick the person who is leaving, and optionally their last day. Baton scans what they hold and shows:

1. **Their knowledge across Jira, Confluence and Goals.** This covers open Jira issues, the Confluence pages they
   contributed to, and the goals and projects they own. Pages and goals come from the **Teamwork Graph**. Confluence
   search and page history fill in whatever the graph has not indexed yet.
2. **An explainable risk score for every item.** Every point comes with a reason you can read: *Blocked*,
   *Only they have edited it*, *2 comments from them, none from anyone else*, *Due in 2 days*, *Owns this project*.
   Items get scores; people never do.
3. **"Needs a handover conversation".** These are the ten riskiest items, at most four from each source, so one kind of
   work cannot crowd out the rest.
4. **Who could take it.** Colleagues already involved come first: commenters, reporters, co-editors. When nobody else
   has touched an issue, Baton suggests people who can be assigned in that project, least loaded first. It spreads
   these suggestions so a dozen issues do not all land on one person. Bots and integration accounts are never suggested.
5. **One-click handover.** "Hand to …" reassigns the Jira issue and keeps the leaver watching it until they go.
6. **A handover interview.** It asks specific questions generated from the data, for example *CLSD-6 is blocked. What
   is it waiting on, and who can unblock it?* Each answer is saved as a comment on the Jira issue, or as a footer
   comment on the Confluence page, headed **Baton handover note**.
7. **Handover readiness.** One progress bar for the manager: conversations covered, questions answered and items
   handed over.

![The riskiest items, why they matter, and who could take each one](docs/handover-list.jpg)

![The handover interview: specific questions, answers saved on the issue or page](docs/interview.jpg)

## Three-minute demo

1. **Set up (20 s).** Open **Apps → Baton** in Jira. Choose a Jira project and a Confluence space, then click
   **Load demo scenario**. This creates six realistic issues: blocked, overdue, due soon, quiet, and one discussed only
   by the leaver, plus the vendor ticket the blocked issue waits on. It also creates eight example pages: runbooks, agreed rate limits, vendor and key-account notes, a
   release checklist and an open incident review. Loading the demo again reuses the existing pages.
2. **Scan (30 s).** Choose **yourself** as the person leaving, set a last day and click **Scan what they know**.
   Baton reads Jira, the Teamwork Graph and Confluence as you.
3. **Read the risk (60 s).** Readiness starts at 0%. Point at the counts: 8 pages that only you edited, 19 high-risk
   items. Walk the "Needs a handover conversation" table. Every row says why it matters and who could take it.
4. **Hand over (30 s).** Click **Hand to …** on a blocked issue. The issue is reassigned and you keep watching it.
5. **Capture knowledge (40 s).** Open the **Interview** tab, answer the runbook question and click
   **Save as comment on the page**. Open the page: the handover note is there for the next owner. Readiness goes up.

<table>
  <tr>
    <td><img src="docs/images/10-live-results.jpg" alt="Baton running live in Jira after a scan"></td>
    <td><img src="docs/images/11-live-interview.jpg" alt="An answered handover interview question"></td>
  </tr>
  <tr>
    <td><img src="docs/images/12-live-handover-note.jpg" alt="The handover note on the Jira issue after reassignment"></td>
    <td><img src="docs/images/13-live-readiness.jpg" alt="Handover readiness after one answer and one hand over"></td>
  </tr>
</table>

To clean up, find the demo issues with the JQL `labels = baton-demo`. The demo pages are in the space you picked.

## Architecture

The app is a single UI Kit page (`jira:globalPage`). It has no backend functions, no storage and no egress. Every
request runs as the signed-in user through `requestJira`, `requestConfluence` and `requestTeamworkGraph`, so Baton only
ever shows or changes what that user can already see and change.

```
src/frontend/index.jsx   UI Kit page: person picker, inventory, interview, readiness, demo loader
src/logic/scan.js        builds one person's inventory and successor suggestions
src/logic/sources.js     Jira search and counts, Teamwork Graph queries with rich → basic → minimal fallbacks
src/logic/confluence.js  Confluence search fallback, page editors from version history, demo pages, page notes
src/logic/risk.js        deterministic, explainable scoring for issues, pages and goals
src/logic/successors.js  successor ranking from involvement and workload
src/logic/questions.js   interview questions from templates, at most two per template
src/logic/urgent.js      the balanced "needs a handover conversation" list
src/logic/actions.js     write actions: handover notes and reassignment
src/logic/demo.js        "Load demo scenario": the labelled demo issues and their vendor blocker
```

The logic in `src/logic` is plain JavaScript with no Forge imports. The tests run it against fake Jira, Confluence and
graph clients.

### Teamwork Graph usage

- `atlassianUserWorkQuery` gives the person's Confluence pages, Atlassian goals and Atlassian projects, with owners,
  status and last update. It is paged, and named `<company>_<operation>` as the graph requires.
- `confluencePageContributors` gives who else edited each page. This is how Baton finds knowledge held by one person.
- The graph is a preview API, so each query has simpler fallbacks. When the graph lags behind new pages or their
  contributors, Baton uses Confluence search and page version history instead. Each fallback is shown as a note in the
  app rather than failing silently.

### What is different

![What makes Baton different: explainable risk, questions from the gaps, Teamwork Graph plus REST, runs as you](docs/images/09-tech-depth.jpg)

## Permissions

| Scope | Why |
|---|---|
| `read:jira-user`, `read:jira-work` | people, open issues, workload counts, assignable users |
| `write:jira-work` | handover comments, reassignment and watcher, demo issues |
| `read:graph:*` (user, team, goal, project, issue, page, comment, video, pull request) | the person's work and page contributors from the Teamwork Graph |
| `read:page:confluence`, `read:space:confluence`, `search:confluence` | Confluence search fallback, page editors, demo space picker |
| `write:page:confluence` | demo pages |
| `write:comment:confluence` | handover notes on pages |

## Run the tests

```bash
npm install
npm test
```

## Deploy

You need the Forge CLI and Node 22 or later.

```bash
forge lint
forge deploy
forge install --site <your-site>.atlassian.net --product jira
forge install --site <your-site>.atlassian.net --product confluence
```

After a change of scopes, run `forge install --upgrade` for both products and accept the new scopes.

## Limits

- The scan covers the 100 most recently updated open issues and checks editors on the 30 most recently edited pages.
- Answers about goals stay in the app for now: Baton does not write to goals yet.
- The risk weights are deliberately simple and readable. They are in `src/logic/risk.js`, next to their tests.

## License

[MIT](LICENSE)
