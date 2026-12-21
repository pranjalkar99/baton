import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Button, DatePicker, DynamicTable, Heading, Inline, Label, Link, LoadingButton, Lozenge, ProgressBar,
  SectionMessage, Select, Spinner, Stack, Tab, TabList, TabPanel, Tabs, Tag, Text, TextArea, xcss,
} from '@forge/react';
import { requestConfluence, requestJira, requestTeamworkGraph } from '@forge/bridge';
import { listUsers, sleep } from '../logic/sources.js';
import { scanPerson } from '../logic/scan.js';
import { plural, daysAhead } from '../logic/risk.js';
import { addHandoverNote, handOver } from '../logic/actions.js';
import { listProjects, seedDemo, DEMO_LABEL } from '../logic/demo.js';
import { addPageNote, DEMO_PAGES, listSpaces, seedDemoPages } from '../logic/confluence.js';
import { pickUrgent } from '../logic/urgent.js';

const cardStyle = xcss({ borderRadius: 'border.radius' });
const pickerStyle = xcss({ minWidth: '240px' });

const LEVEL = { high: ['removed', 'High'], medium: ['moved', 'Medium'], low: ['default', 'Low'] };

const RiskLozenge = ({ level }) => <Lozenge appearance={LEVEL[level][0]} isBold>{LEVEL[level][1]}</Lozenge>;

const Reasons = ({ risk }) => (
  <Inline space="space.050" shouldWrap>
    {risk.reasons.filter((r) => r.points > 0).slice(0, 3).map((r) => <Tag key={r.code} text={r.text} />)}
  </Inline>
);

const candidateLabel = (c, nameOf) => `${nameOf(c.accountId)} (${c.reasons.slice(0, 2).join(', ')})`;

const ItemTitle = ({ item }) => (
  <Stack space="space.0">
    <Link href={item.url} openNewTab>{item.key ? `${item.key}  ${item.title}` : item.title}</Link>
    {item.space ? <Text>{item.space}</Text> : null}
  </Stack>
);

/** Successor suggestions, plus a one-click handover for Jira items. */
function WhoCell({ item, candidates, nameOf, handover }) {
  const { handed, busy, choose, choice, give } = handover;
  if (!candidates?.length) return <Text>No one else is involved yet</Text>;
  if (handed[item.id]) return <Lozenge appearance="success">{`Handed to ${nameOf(handed[item.id])}`}</Lozenge>;
  if (item.source !== 'jira') return <Text>{candidates.slice(0, 2).map((c) => candidateLabel(c, nameOf)).join('  ·  ')}</Text>;
  const selected = choice[item.id] ?? candidates[0].accountId;
  const options = candidates.map((c) => ({ label: candidateLabel(c, nameOf), value: c.accountId }));
  return (
    <Stack space="space.050">
      <Select
        options={options}
        value={options.find((o) => o.value === selected)}
        onChange={(o) => choose(item.id, o.value)}
        spacing="compact"
      />
      <Inline>
        <LoadingButton spacing="compact" isLoading={busy[item.id]} onClick={() => give(item, selected)}>
          {`Hand to ${nameOf(selected)}`}
        </LoadingButton>
      </Inline>
    </Stack>
  );
}

function ItemsTable({ items, result, nameOf, emptyText, handover }) {
  if (!items.length) return <Text>{emptyText}</Text>;
  const head = { cells: ['Risk', 'Item', 'Why it matters', 'Who could take it'].map((content) => ({ key: content, content })) };
  const rows = items.map((item) => ({
    key: item.id,
    cells: [
      { key: 'risk', content: <RiskLozenge level={item.risk.level} /> },
      { key: 'item', content: <ItemTitle item={item} /> },
      { key: 'why', content: <Reasons risk={item.risk} /> },
      { key: 'who', content: <WhoCell item={item} candidates={result.successors[item.id]} nameOf={nameOf} handover={handover} /> },
    ],
  }));
  return <DynamicTable head={head} rows={rows} />;
}

const Stat = ({ value, label }) => (
  <Stack space="space.0"><Heading as="h2">{value}</Heading><Text>{label}</Text></Stack>
);

/** The manager's view of progress: one bar and four numbers. */
function Readiness({ urgent, questions, saved, handed, leaveDate }) {
  const high = urgent;
  const answeredItems = new Set(questions.filter((q) => saved[q.id]).map((q) => q.itemId));
  const covered = high.filter((i) => handed[i.id] || answeredItems.has(i.id)).length;
  const answered = questions.filter((q) => saved[q.id]).length;
  const handedCount = Object.keys(handed).length;
  const total = high.length + questions.length;
  const ready = total ? (covered + answered) / total : 1;
  const left = leaveDate ? daysAhead(`${leaveDate}T23:59:59`, Date.now()) : null;
  return (
    <Box padding="space.200" backgroundColor="color.background.neutral.subtle" xcss={cardStyle}>
      <Stack space="space.150">
        <Inline spread="space-between" alignBlock="center">
          <Heading as="h3">{`Handover readiness: ${Math.round(ready * 100)}%`}</Heading>
          {left !== null ? <Lozenge appearance={left <= 3 ? 'removed' : 'inprogress'} isBold>{left >= 0 ? `${plural(left, 'day')} left` : 'Last day passed'}</Lozenge> : null}
        </Inline>
        <ProgressBar value={ready} appearance={ready >= 1 ? 'success' : 'default'} ariaLabel="Handover readiness" />
        <Inline space="space.400" shouldWrap>
          <Stat value={`${covered}/${high.length}`} label="items needing a conversation covered" />
          <Stat value={`${answered}/${questions.length}`} label="questions answered" />
          <Stat value={handedCount} label="items handed over" />
        </Inline>
      </Stack>
    </Box>
  );
}

function Interview({ person, questions, answers, setAnswer, saved, busy, save }) {
  if (!questions.length) return <Text>No risky items, so no questions.</Text>;
  return (
    <Stack space="space.300">
      <Text>{`Questions for ${person.name}, based on what Baton found. Answers on Jira issues and Confluence pages are saved as a comment there, so the next owner finds them where they work.`}</Text>
      {questions.map((q, i) => (
        <Stack key={q.id} space="space.100">
          <Inline space="space.100" alignBlock="center">
            <Text>{`${i + 1}. ${q.text}`}</Text>
            {saved[q.id] ? <Lozenge appearance="success">Answered</Lozenge> : null}
          </Inline>
          {saved[q.id] && !answers[q.id] ? (
            <Text>{q.issueKey ? `A handover note is already on ${q.issueKey}.` : 'Answered.'}</Text>
          ) : (
            <Stack space="space.050">
              <TextArea
                id={`answer-${i}`}
                placeholder="What should the next owner know?"
                // Uncontrolled on purpose: echoing value back through the bridge drops keystrokes when typing fast.
                defaultValue={answers[q.id] ?? ''}
                onChange={(e) => setAnswer(q.id, e.target.value)}
                minimumRows={2}
                isReadOnly={Boolean(saved[q.id])}
              />
              {!saved[q.id] ? (
                <Inline>
                  <LoadingButton isLoading={busy[q.id]} isDisabled={!answers[q.id]?.trim()} onClick={() => save(q)}>
                    {q.issueKey ? `Save as comment on ${q.issueKey}` : q.pageId ? 'Save as comment on the page' : 'Save answer'}
                  </LoadingButton>
                </Inline>
              ) : null}
            </Stack>
          )}
        </Stack>
      ))}
    </Stack>
  );
}

function Inventory({ person, leaveDate, result, nameOf, onBack }) {
  const { items, stats, notes, questions } = result;
  const [answers, setAnswers] = useState({});
  const [saved, setSaved] = useState(() => Object.fromEntries(
    questions.filter((q) => items.find((i) => i.id === q.itemId)?.hasHandoverNote).map((q) => [q.id, true]),
  ));
  const [handed, setHanded] = useState({});
  const [choice, setChoice] = useState({});
  const [busy, setBusy] = useState({});
  const [actionError, setActionError] = useState(null);

  const withBusy = async (id, fn) => {
    setBusy((b) => ({ ...b, [id]: true }));
    setActionError(null);
    try { await fn(); } catch (e) { setActionError(e.message); } finally { setBusy((b) => ({ ...b, [id]: false })); }
  };
  const save = (q) => withBusy(q.id, async () => {
    const note = { question: q.text, answer: answers[q.id], personName: person.name };
    if (q.issueKey) await addHandoverNote(requestJira, q.issueKey, note);
    else if (q.pageId) await addPageNote(requestConfluence, q.pageId, note);
    setSaved((s) => ({ ...s, [q.id]: true }));
  });
  const give = (item, toAccountId) => withBusy(item.id, async () => {
    await handOver(requestJira, item.key, { toAccountId, fromAccountId: person.accountId });
    setHanded((h) => ({ ...h, [item.id]: toAccountId }));
  });
  const handover = { handed, busy, choice, give, choose: (id, v) => setChoice((c) => ({ ...c, [id]: v })) };

  const bySource = (s) => items.filter((i) => i.source === s);
  // Riskiest items, at most 4 per source before topping up, so goals cannot crowd out Jira and pages.
  const high = items.filter((i) => i.risk.level === 'high');
  const urgent = pickUrgent(items);
  const sources = {
    rich: 'Jira work is read from Jira. Pages and goals come from the Teamwork Graph.',
    basic: 'Jira work is read from Jira. Pages and goals come from the Teamwork Graph (limited fields).',
    minimal: 'Jira work is read from Jira. Pages and goals come from the Teamwork Graph (limited fields).',
    none: stats.graphFailed
      ? 'Jira work is read from Jira. The Teamwork Graph could not be read, so pages and goals are missing.'
      : 'Jira work is read from Jira. The Teamwork Graph returned no pages or goals for this person.',
  }[stats.graphLevel];
  const tableProps = { result, nameOf, handover };

  return (
    <Stack space="space.300">
      <Inline spread="space-between" alignBlock="center">
        <Heading as="h2">{person.name}{leaveDate ? `, leaving ${leaveDate}` : ''}</Heading>
        <Button onClick={onBack}>Choose someone else</Button>
      </Inline>

      <Readiness urgent={urgent} questions={questions} saved={saved} handed={handed} leaveDate={leaveDate} />

      <Inline space="space.400" shouldWrap>
        <Stat value={stats.jiraOpen} label="open Jira issues" />
        <Stat value={stats.pagesSeen} label={`Confluence pages (${stats.soleEditorPages} only they edited)`} />
        <Stat value={stats.goals} label="goals and projects" />
        <Stat value={high.length} label="high-risk items" />
      </Inline>

      <Text>{`${sources} Everything shown is limited to what you can already see.`}</Text>
      {notes.map((n) => <SectionMessage key={n} appearance={/unavailable|partial/.test(n) ? 'warning' : 'information'}><Text>{n}</Text></SectionMessage>)}
      {actionError ? <SectionMessage appearance="error" title="That did not work"><Text>{actionError}</Text></SectionMessage> : null}

      <Heading as="h3">Needs a handover conversation</Heading>
      <ItemsTable items={urgent} {...tableProps} emptyText="Nothing here needs a handover conversation. Everything found scored as low risk." />

      <Tabs id="inventory">
        <TabList>
          <Tab>{`Interview (${questions.length})`}</Tab>
          <Tab>{`Jira (${bySource('jira').length})`}</Tab>
          <Tab>{`Confluence (${bySource('confluence').length})`}</Tab>
          <Tab>{`Goals (${bySource('goal').length})`}</Tab>
        </TabList>
        <TabPanel>
          <Interview person={person} questions={questions} answers={answers} saved={saved} busy={busy} save={save}
            setAnswer={(id, v) => setAnswers((a) => ({ ...a, [id]: v }))} />
        </TabPanel>
        <TabPanel><ItemsTable items={bySource('jira')} {...tableProps} emptyText="No open Jira issues assigned to this person." /></TabPanel>
        <TabPanel><ItemsTable items={bySource('confluence')} {...tableProps} emptyText={stats.graphFailed ? 'The Teamwork Graph could not be read. See the warning above.' : 'No Confluence pages found in the Teamwork Graph.'} /></TabPanel>
        <TabPanel><ItemsTable items={bySource('goal')} {...tableProps} emptyText="No goals or projects owned by this person." /></TabPanel>
      </Tabs>
    </Stack>
  );
}

/** "Load demo scenario": seeds a few realistic issues for the chosen person so an empty site still has a story. */
function DemoLoader({ person, me, onSeeded }) {
  const [projects, setProjects] = useState(null);
  const [projectKey, setProjectKey] = useState(null);
  const [spaces, setSpaces] = useState(null);
  const [spaceId, setSpaceId] = useState(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [outcome, setOutcome] = useState(null);

  useEffect(() => {
    listProjects(requestJira)
      .then((list) => { setProjects(list); if (list.length) setProjectKey(list[0].key); })
      .catch((e) => setOutcome({ error: e.message }));
    listSpaces(requestConfluence)
      .then((list) => { setSpaces(list); if (list.length) setSpaceId(list[0].id); })
      .catch(() => setSpaces([]));
  }, []);

  const load = async () => {
    setBusy(true);
    setOutcome(null);
    try {
      const r = await seedDemo(requestJira, { projectKey, personId: person.accountId, onProgress: setProgress });
      if (spaceId) {
        try {
          const pages = await seedDemoPages(requestConfluence, { spaceId, onProgress: setProgress });
          r.pages = pages.created;
          r.warnings.push(...pages.warnings);
        } catch (e) {
          r.warnings.push(`Example pages: ${e.message}`);
        }
      }
      if (r.pages?.length && me && me.accountId !== person.accountId) {
        r.warnings.push(`The example pages are written by you, so they appear when you scan yourself (${me.name}), not ${person.name}.`);
      }
      onSeeded(r); // the app switches to the scan, so this component is gone after this line
    } catch (e) {
      setOutcome({ error: e.message });
      setBusy(false);
      setProgress('');
    }
  };

  const options = (projects ?? []).map((p) => ({ label: `${p.name} (${p.key})`, value: p.key }));
  const spaceOptions = (spaces ?? []).map((sp) => ({ label: `${sp.name} (${sp.key})`, value: sp.id }));
  return (
    <Stack space="space.100">
      <Heading as="h3">Trying Baton on a quiet site?</Heading>
      <Text>{`Load demo scenario creates ${person ? `6 issues assigned to ${person.name}` : '6 issues for the person you choose'} (blocked, overdue, due soon and quiet work, labelled ${DEMO_LABEL}) and ${DEMO_PAGES.length} example Confluence pages written by you: runbooks, agreed rate limits, vendor and key-account notes, a release checklist and an open incident review.`}</Text>
      {me ? <Text>{`For the full story, choose yourself (${me.name}) as the person leaving: the example pages then count as knowledge only you hold.`}</Text> : null}
      {projects && !projects.length ? <Text>You cannot create issues in any project, so the demo scenario is not available.</Text> : null}
      {projects?.length ? (
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Box xcss={pickerStyle}>
            <Select inputId="demo-project" options={options} value={options.find((o) => o.value === projectKey)} onChange={(o) => setProjectKey(o.value)} />
          </Box>
          {spaceOptions.length ? (
            <Box xcss={pickerStyle}>
              <Select inputId="demo-space" options={spaceOptions} value={spaceOptions.find((o) => o.value === spaceId)} onChange={(o) => setSpaceId(o.value)} />
            </Box>
          ) : null}
          <LoadingButton isLoading={busy} isDisabled={!person || !projectKey} onClick={load}>Load demo scenario</LoadingButton>
        </Inline>
      ) : null}
      {spaces && !spaces.length ? <Text>No Confluence space is available to you, so only Jira issues will be created.</Text> : null}
      {busy && progress ? <Text>{progress}</Text> : null}
      {outcome?.error ? <SectionMessage appearance="error" title="Could not load the demo scenario"><Text>{outcome.error}</Text></SectionMessage> : null}
    </Stack>
  );
}

const App = () => {
  const [users, setUsers] = useState(null);
  const [error, setError] = useState(null);
  const [personId, setPersonId] = useState(null);
  const [leaveDate, setLeaveDate] = useState('');
  const [phase, setPhase] = useState('pick');
  const [progress, setProgress] = useState('');
  const [result, setResult] = useState(null);
  const [people, setPeople] = useState(new Map());
  const [demo, setDemo] = useState(null);
  const [me, setMe] = useState(null);

  useEffect(() => {
    requestJira('/rest/api/3/myself').then((r) => (r.ok ? r.json() : null))
      .then((u) => (u ? { accountId: u.accountId, name: u.displayName } : null))
      .catch(() => null)
      .then((self) => {
        setMe(self);
        return listUsers(requestJira, { me: self });
      })
      .then((list) => { setUsers(list); setPeople(new Map(list.map((u) => [u.accountId, u.name]))); })
      .catch((e) => setError(e.message));
  }, []);

  const person = users?.find((u) => u.accountId === personId);
  const userOptions = (users ?? []).map((u) => ({ label: u.name, value: u.accountId }));
  const nameOf = (id) => people.get(id) ?? 'Someone';

  const start = async ({ waitMs = 0, knownPages = [] } = {}) => {
    setPhase('scanning');
    setError(null);
    try {
      if (waitMs) { setProgress('Waiting for Jira to index the new issues…'); await sleep(waitMs); }
      const known = new Map(people);
      const r = await scanPerson({ jira: requestJira, graph: requestTeamworkGraph, confluence: requestConfluence }, person, { people: known, onProgress: setProgress, knownPages });
      setPeople(known);
      setResult(r);
      setPhase('done');
    } catch (e) {
      setError(e.message);
      setPhase('pick');
    }
  };

  if (!users && !error) return <Spinner label="Loading people" />;

  return (
    <Stack space="space.300">
      <Text>Hand over what someone knows, not just what they own.</Text>
      {error ? <SectionMessage appearance="error" title="Something went wrong"><Text>{error}</Text></SectionMessage> : null}

      {phase === 'pick' && users ? (
        <Stack space="space.400">
          <Box>
            <Stack space="space.200">
              <Label labelFor="person">Who is leaving or going on leave?</Label>
              <Select inputId="person" placeholder="Choose a person" options={userOptions} value={userOptions.find((o) => o.value === personId) ?? null} onChange={(o) => setPersonId(o?.value ?? null)} />
              <Label labelFor="leave">Last day (optional)</Label>
              <DatePicker id="leave" placeholder="Pick their last day" onChange={setLeaveDate} />
              <Inline><Button appearance="primary" isDisabled={!person} onClick={() => { setDemo(null); start(); }}>Scan what they know</Button></Inline>
            </Stack>
          </Box>
          <DemoLoader person={person} me={me} onSeeded={(r) => { setDemo(r); start({ waitMs: 2000, knownPages: me?.accountId === person?.accountId ? r.pages ?? [] : [] }); }} />
        </Stack>
      ) : null}

      {demo && phase !== 'pick' ? (
        <SectionMessage appearance="success" title={`Demo scenario: created ${plural(demo.created.length, 'issue')} for ${person?.name}`}>
          <Text>{`${demo.created.map((c) => c.key).join(', ')}. Find them later with the JQL labels = ${DEMO_LABEL}.`}</Text>
          {demo.pages?.length ? <Text>{`Example pages: ${demo.pages.map((p) => p.title).join(', ')}.`}</Text> : null}
          {demo.warnings.map((w) => <Text key={w}>{w}</Text>)}
        </SectionMessage>
      ) : null}
      {phase === 'scanning' ? <Spinner label={progress || 'Scanning'} /> : null}
      {phase === 'scanning' ? <Text>{progress}</Text> : null}

      {phase === 'done' && result ? (
        <Inventory person={person} leaveDate={leaveDate} result={result} nameOf={nameOf} onBack={() => { setPhase('pick'); setResult(null); setDemo(null); }} />
      ) : null}
    </Stack>
  );
};

ForgeReconciler.render(<App />);
