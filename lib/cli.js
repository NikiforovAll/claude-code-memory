'use strict';

const path = require('node:path');
const { ANALYSIS_MODELS, createAnalysisStore, encodeProjectPath, USER_SCOPE } = require('./analysis-store');
const { resolveClaudeDir } = require('./claude-dir');
const { healthScore, sevCounts } = require('./findings');
const { createMarker, currentFindings, resolveFindings } = require('./resolve');
const { SERVER_API, readServerFile } = require('./server-file');

const BIN = 'claude-code-memory-explorer';
const SEVERITIES = ['high', 'med', 'low'];
const EXIT = { ok: 0, failed: 1, noServer: 2, timeout: 3 };

// #region DATA

function entryName(entry) {
  return entry.user ? 'user scope' : entry.project || entry.encoded;
}

function resolveEntry(entries, raw, cwd) {
  const projects = entries.filter((e) => !e.user);
  const target = raw ?? cwd;
  const encoded = encodeProjectPath(path.resolve(target));
  const byPath = projects.find((e) => e.encoded.toLowerCase() === encoded.toLowerCase());
  if (byPath) return byPath;
  if (raw === undefined) throw usageError(`No analysis results for ${cwd}. See: ${BIN} projects`);
  const norm = (s) => s.toLowerCase().replace(/\\/g, '/');
  const lower = norm(raw);
  const nameOf = (e) => (e.project ? path.basename(e.project) : e.encoded).toLowerCase();
  const named = projects.filter((e) => e.encoded.toLowerCase() === lower || nameOf(e) === lower);
  const hits = named.length ? named : projects.filter((e) => norm(entryName(e)).includes(lower));
  if (hits.length === 1) return hits[0];
  if (!hits.length) throw usageError(`No project with analysis results matches "${raw}". See: ${BIN} projects`);
  throw usageError(`"${raw}" matches ${hits.length} projects; pass the path:\n${hits.map((e) => `  ${entryName(e)}`).join('\n')}`);
}

// #endregion

// #region FORMAT

function ago(ts) {
  const min = Math.max(0, Math.round((Date.now() - ts) / 60_000));
  if (min < 60) return `${min}m ago`;
  if (min < 48 * 60) return `${Math.round(min / 60)}h ago`;
  return `${Math.round(min / 1440)}d ago`;
}

const plural = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;

function countsText(c) {
  return `${c.high} high · ${c.med} med · ${c.low} low`;
}

function runLine(view) {
  const parts = [ago(Date.parse(view.ts)), view.ts];
  if (view.model) parts.push(view.model);
  if (typeof view.costUsd === 'number') parts.push(`$${view.costUsd.toFixed(2)}`);
  if (view.scope) parts.push(`scope: ${view.scope}`);
  return parts.join(' · ');
}

const projectKey = (entry) => (entry.user ? USER_SCOPE : entry.project);

// A file saved before the path was stored has no project to look up, so it shows its latest run.
function findingsOf(store, entry) {
  if (projectKey(entry)) return currentFindings(store, projectKey(entry));
  return runFindings(store, entry, entry.state.runs[0]);
}

function runFindings(store, entry, run) {
  const mark = createMarker(store, projectKey(entry), entry.state);
  return (run?.result?.findings || []).map((f) => mark({ run, f }));
}

const isOpen = (t) => !t.dismissed && t.state.status === 'open';

function projectsView(store, entries) {
  return entries.map((e) => {
    const run = e.state.runs[0];
    const findings = findingsOf(store, e).filter(isOpen).map((t) => t.f);
    return {
      project: e.project,
      user: e.user,
      encoded: e.encoded,
      runs: e.state.runs.length,
      running: e.state.pending.some((p) => !p.stalled),
      latest: run ? new Date(run.ts).toISOString() : null,
      health: run ? healthScore(findings) : null,
      counts: sevCounts(findings),
    };
  });
}

function formatProjects(rows) {
  if (!rows.length) return [`No analysis results. Start a run: ${BIN} analyze`];
  const lines = [];
  for (const r of rows) {
    lines.push(r.user ? 'user scope (--user)' : r.project || `${r.encoded} (encoded dir)`);
    const state = r.latest ? `health ${r.health}/100 · ${countsText(r.counts)} · ${plural(r.runs, 'run')} · latest ${ago(Date.parse(r.latest))}, ${r.latest}` : 'no finished run';
    lines.push(`  ${state}${r.running ? ' · a run is in progress' : ''}`);
  }
  lines.push('', 'Findings: the analysis command with <project>, where <project> is a name above or a part of one.');
  return lines;
}

function analysisView(store, entry, flags) {
  const runs = entry.state.runs;
  const n = flags.run === undefined ? null : Number.parseInt(flags.run, 10);
  if (n !== null && (!Number.isInteger(n) || n < 1)) throw usageError('--run takes a number from 1, the latest run');
  if (!runs.length) throw usageError(`${entryName(entry)} has no finished run`);
  if (n > runs.length) throw usageError(`--run ${n}: ${entryName(entry)} has ${plural(runs.length, 'run')}`);
  if (flags.severity !== undefined && !SEVERITIES.includes(flags.severity)) throw usageError(`--severity takes ${SEVERITIES.join(', ')}`);
  const number = n ?? 1;
  const run = runs[number - 1];
  const merged = n === null && runs.length > 1;
  const all = n === null ? findingsOf(store, entry) : runFindings(store, entry, run);
  const open = all.filter(isOpen);
  const resolved = all.filter((t) => !t.dismissed && t.state.status === 'resolved');
  const shown = all.filter((t) => isOpen(t) || (flags.dismissed && t.dismissed) || (flags.resolved && !t.dismissed));
  const findings = shown.filter(({ f }) => (!flags.severity || f.severity === flags.severity) && (!flags.kind || f.kind === flags.kind));
  const audited = merged ? runs.flatMap((r) => r.audited || []) : run.audited || [];
  return {
    project: entry.project,
    user: entry.user,
    encoded: entry.encoded,
    run: merged ? null : number,
    runs: runs.map((r) => ({ id: r.id || null, ts: new Date(r.ts).toISOString(), model: r.result?.model || null, scope: r.result?.scopeDesc || null, findings: (r.result?.findings || []).length })),
    running: entry.state.pending.filter((p) => !p.stalled).map((p) => ({ id: p.id, scope: p.scopeDesc })),
    ts: new Date(run.ts).toISOString(),
    model: run.result?.model || null,
    costUsd: run.result?.costUsd ?? null,
    scope: run.result?.scopeDesc || null,
    summary: (!merged && run.result?.summary) || null,
    health: healthScore(open.map((t) => t.f)),
    counts: sevCounts(open.map((t) => t.f)),
    dismissed: all.filter((t) => t.dismissed).length,
    resolved: resolved.length,
    rechecked: resolved.filter((t) => t.state.by === 'recheck').length,
    changed: open.filter((t) => t.state.changed?.length).length,
    changedUnknown: open.filter((t) => t.state.changed === null).length,
    audited: [...new Map(audited.map((s) => [s.id, s.name])).values()],
    findings: findings.map(({ f, state, dismissed }) => ({ ...f, ...state, status: dismissed ? 'dismissed' : state.status })),
  };
}

function stateLines(f) {
  const lines = [];
  if (f.claim) lines.push(`  marked fixed ${ago(f.claim.ts)}${f.claim.note ? `: ${f.claim.note}` : ''}`);
  if (f.check) lines.push(`  recheck ${ago(f.check.ts)}: ${{ fixed: 'fixed', open: 'still open', unsure: 'unsure' }[f.check.verdict]}. ${f.check.reason}`);
  if (f.changed?.length) lines.push(`  changed since, not rechecked: ${f.changed.join(', ')}`);
  return lines;
}

function formatAnalysis(view) {
  const which = view.run === null ? `${view.runs.length} runs merged, the newest verdict for each file` : `run ${view.run} of ${view.runs.length}`;
  const lines = [`${entryName(view)} — ${which}`, `${view.run === null ? 'latest: ' : ''}${runLine(view)}`];
  const hidden = [];
  if (view.dismissed) hidden.push(`${view.dismissed} dismissed, not checked (--dismissed shows them)`);
  if (view.resolved) hidden.push(`${view.resolved} resolved, ${view.rechecked || 'none'} of them confirmed by a recheck (--resolved shows them)`);
  lines.push([`Health ${view.health}/100`, countsText(view.counts), ...hidden].join(' · '));
  if (view.audited.length) lines.push(`Audited ${view.audited.length} files`);
  for (const p of view.running) lines.push(`In progress: ${p.scope || 'a run'} (${p.id})`);
  if (view.changed) lines.push(`${plural(view.changed, 'open finding')} with a file that changed since. Check: ${BIN} recheck`);
  if (view.changedUnknown) lines.push(`${plural(view.changedUnknown, 'open finding')} with file changes unknown: no saved file hash to compare`);
  if (view.summary) lines.push('', `Summary at the time of the run: ${view.summary}`);
  if (!view.findings.length) lines.push('', 'No findings match.');
  for (const f of view.findings) {
    lines.push('', `${f.id} [${f.severity}] ${f.kind}: ${f.title}${f.status === 'open' ? '' : ` (${f.status})`}`);
    if (f.files?.length) lines.push(`  files: ${f.files.join(', ')}`);
    lines.push(`  ${f.detail}`);
    if (f.evidence) lines.push(`  evidence: ${f.evidence}`);
    lines.push(`  fix: ${f.suggestion}`, ...stateLines(f));
  }
  return lines;
}

// #endregion

// #region COMMANDS

const FOLDER = '<project> is a path, a folder name or a part of one; left out, it is the current folder.';
const RUN_FLAGS = {
  '--wait': 'Wait for the end and print the result',
  '--timeout <seconds>': 'Stop waiting after this time; the run goes on (exit code 3)',
  '--dry-run': 'Show what would be sent and what the last one cost; spend nothing',
};

const COMMON_FLAGS = {
  '--dir <config dir>': 'Claude config dir (else CLAUDE_CONFIG_DIR, else ~/.claude)',
  '--json': 'Print JSON',
};

const COMMANDS = {
  projects: {
    summary: 'List the projects that have analysis results',
    usage: `${BIN} projects [flags]`,
    flags: COMMON_FLAGS,
    examples: [`${BIN} projects`, `${BIN} projects --json`],
  },
  analysis: {
    summary: 'Show the analysis findings of a project',
    usage: `${BIN} analysis [<project>] [flags]`,
    flags: {
      '--user': 'The user scope: what every session loads',
      '--run <n>': 'One run by number; 1 is the latest. The default merges the runs',
      '--severity <level>': `Only ${SEVERITIES.join(', ')}`,
      '--kind <kind>': 'Only one kind, such as stale or contradiction',
      '--resolved': 'Include findings that are resolved',
      '--dismissed': 'Include findings that are dismissed',
      ...COMMON_FLAGS,
    },
    notes: `${FOLDER}\nEach finding starts with its id. The id comes from the kind and the title, so a new run that words the problem differently gives a new id.`,
    examples: [`${BIN} analysis`, `${BIN} analysis phoenix --severity high`, `${BIN} analysis C:/dev/app --run 2 --json`, `${BIN} analysis --user`],
  },
  analyze: {
    summary: 'Start an analysis with Claude Code. Costs tokens',
    usage: `${BIN} analyze [<project path>] [flags]`,
    flags: {
      '--user': 'The user scope: what every session loads',
      '--include <list>': 'Add claude-md, skills, agents (comma separated) to the auto memory files',
      '--model <model>': `${ANALYSIS_MODELS.join(', ')} (default sonnet)`,
      '--force': 'Run again, and pay again, when no file changed',
      ...RUN_FLAGS,
      ...COMMON_FLAGS,
    },
    notes: 'Needs a running Memory Diagnoser. A run takes some minutes. Without --wait it prints the run id and returns.',
    examples: [`${BIN} analyze --dry-run`, `${BIN} analyze C:/dev/app --include claude-md --wait --timeout 100`],
  },
  recheck: {
    summary: 'Ask Claude if findings are fixed now. Costs tokens, less than analyze',
    usage: `${BIN} recheck [<project>] [flags]`,
    flags: {
      '--user': 'The user scope',
      '--finding <ids>': 'These findings, also when no file changed (comma separated)',
      '--all': 'Every finding that no recheck found fixed, except the dismissed ones',
      '--model <model>': `${ANALYSIS_MODELS.join(', ')} (default sonnet)`,
      ...RUN_FLAGS,
      ...COMMON_FLAGS,
    },
    notes: `${FOLDER}\nThe default is each finding whose files changed since they were last looked at. Finds no new problems: analyze does.\nNeeds a running Memory Diagnoser.`,
    examples: [`${BIN} recheck --dry-run`, `${BIN} recheck --wait`, `${BIN} recheck --finding 1a2b3c4 --wait`],
  },
  resolve: {
    summary: 'Mark findings as fixed, without a check',
    usage: `${BIN} resolve [<project>] --finding <ids> [flags]`,
    flags: {
      '--finding <ids>': 'The findings, comma separated',
      '--note <text>': 'What was fixed and where, for example in another file',
      '--undo': 'Open them again, also when they were dismissed',
      '--user': 'The user scope',
      ...COMMON_FLAGS,
    },
    notes: `${FOLDER}\nFor a fix in a file that the finding does not name. A later run that reports the finding opens it again. A dismissed finding (dashboard) is "not a problem" and stays hidden in later runs; to resolve one turns the dismissal into a resolution, which recheck can check.`,
    examples: [`${BIN} resolve --finding 1a2b3c4 --note "fixed in the plugin source"`],
  },
};

const specOf = (flags) => new Map(Object.keys(flags).map((k) => [k.split(' ')[0], k.includes(' ')]));
const HELP = new Set(['help', '--help', '-h']);

// Strict, because some commands cost money: a flag that is mistyped or has no value must not start
// a wider run than the one asked for.
function parseArgs(args, name) {
  const spec = specOf(COMMANDS[name].flags);
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-')) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const flag = eq === -1 ? a : a.slice(0, eq);
    const key = flag.replace(/^-+/, '');
    if (flag === '--help' || flag === '-h') {
      flags.help = true;
      continue;
    }
    if (!spec.has(flag)) throw usageError(`Unknown flag ${flag}. See: ${BIN} help ${name}`);
    if (!spec.get(flag)) {
      if (eq !== -1) throw usageError(`${flag} takes no value`);
      flags[key] = true;
      continue;
    }
    const value = eq === -1 ? args[++i] : a.slice(eq + 1);
    if (!value?.trim() || value.startsWith('--')) throw usageError(`${flag} needs a value`);
    flags[key] = value;
  }
  return { flags, positional };
}

function usageError(message) {
  const err = new Error(message);
  err.usage = true;
  return err;
}

function topHelp() {
  const names = Object.keys(COMMANDS);
  const w = Math.max(...names.map((n) => n.length));
  return [
    `${BIN} — Memory Diagnoser from the command line`,
    '',
    `Usage: ${BIN} <command> [flags]`,
    `       ${BIN} [--port <n>] [--dir <config dir>] [--project <path>] [--open]   start the dashboard`,
    '',
    'Commands:',
    ...names.map((n) => `  ${n.padEnd(w)}  ${COMMANDS[n].summary}`),
    '',
    'Usual order: analyze --wait, fix the files, recheck --wait, analysis.',
    'analyze and recheck need a running Memory Diagnoser; the others read and write',
    'the saved runs in <config dir>/memory-analysis/.',
    'Exit codes: 0 done or nothing to do, 1 failed, 2 no running Memory Diagnoser, or one that is too old,',
    '3 --timeout reached.',
    `Details: ${BIN} help <command>`,
  ].join('\n');
}

function leafHelp(name) {
  const c = COMMANDS[name];
  const lines = [c.summary, '', `Usage: ${c.usage}`];
  const flags = Object.entries(c.flags || {});
  if (flags.length) {
    const w = Math.max(...flags.map(([f]) => f.length));
    lines.push('', 'Flags:', ...flags.map(([f, d]) => `  ${f.padEnd(w)}  ${d}`));
  }
  if (c.notes) lines.push('', c.notes);
  if (c.examples?.length) lines.push('', 'Examples:', ...c.examples.map((e) => `  ${e}`));
  return lines.join('\n');
}

const listFlag = (raw) => (raw === undefined ? null : String(raw).split(',').map((v) => v.trim()).filter(Boolean));

function exitError(message, code) {
  return Object.assign(usageError(message), { code });
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

function findServer(claudeDir) {
  const info = readServerFile(claudeDir);
  if (!info || !alive(info.pid)) throw exitError(`No Memory Diagnoser runs for ${claudeDir}. Start it: ${BIN}, or open its tab in Claude Code Hub`, EXIT.noServer);
  if (!(info.api >= SERVER_API)) throw exitError('The running Memory Diagnoser is too old for this command. Update and restart it', EXIT.noServer);
  return info;
}

async function post(server, route, body) {
  let res;
  try {
    res = await fetch(`http://localhost:${server.port}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch (e) {
    throw exitError(`The Memory Diagnoser does not answer on port ${server.port}: ${e.cause?.code || e.message}`, EXIT.noServer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw usageError(data.error || `The Memory Diagnoser answered ${res.status}`);
  return data;
}

async function waitForRun(store, project, run, server, timeoutMs) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const st = store.get(project);
    if (!st.pending.some((p) => p.id === run)) {
      if (st.errorRun === run) throw usageError(`The run failed: ${st.error}`);
      return;
    }
    if (!alive(server.pid)) throw usageError(`The Memory Diagnoser stopped, and run ${run} with it`);
    if (Date.now() >= until) throw exitError(`Run ${run} goes on. See the result later: ${BIN} analysis`, EXIT.timeout);
    await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(50, until - Date.now()))));
  }
}

const listed = (names) => names.map((n) => `  ${n}`);

function costText(d, model) {
  const now = `This one uses ${model}.`;
  if (typeof d.lastCostUsd !== 'number') return `No earlier cost is known. ${now}`;
  return `The last one cost $${d.lastCostUsd.toFixed(2)}${d.lastModel ? ` on ${d.lastModel}` : ''}. ${now}`;
}

function formatDryRun(name, d, model) {
  if (name === 'analyze') {
    const lines = [`Would analyze ${d.scope} of ${d.project || 'the user scope'}:`, ...listed(d.files), costText(d, model)];
    if (d.unchanged) lines.push('No file changed since the last run: only --force starts a new one.');
    return lines;
  }
  if (!d.findings.length) return formatNothing(d);
  return [
    `Would recheck ${plural(d.findings.length, 'finding')}:`,
    ...listed(d.findings.map((f) => `${f.id} ${f.title}`)),
    `With the text of ${plural(d.files.length, 'file')}:`,
    ...listed(d.files),
    costText(d, model),
  ];
}

function formatNothing(d) {
  const lines = ['Nothing to recheck: no file of a finding changed since it was last looked at, as far as known.'];
  if (d.unknownHash) lines.push(`${plural(d.unknownHash, 'finding')} with file changes unknown: no saved file hash to compare. Check with --all or --finding <ids>.`);
  return lines;
}

function recheckResult(store, project, d) {
  const done = store.resolutions(project).rechecks.find((r) => r.id === d.run);
  const ids = new Set(d.findings.map((f) => f.id));
  const checked = currentFindings(store, project).filter((t) => ids.has(t.state.id)).map(({ f, state }) => ({ ...state, title: f.title }));
  const parts = [`${done?.fixed ?? 0} fixed`, `${done?.open ?? 0} still open`, `${done?.unsure ?? 0} unsure`];
  if (done?.missing) parts.push(`${done.missing} without a verdict`);
  if (typeof done?.costUsd === 'number') parts.push(`$${done.costUsd.toFixed(2)}`);
  const lines = [parts.join(' · ')];
  for (const t of checked) lines.push('', `${t.id} ${t.title}`, ...stateLines(t));
  return [{ ...done, findings: checked }, lines];
}

// A run on only the user CLAUDE.md is saved for all projects.
function analyzeResult(store, project, d) {
  const has = (e) => e.state.runs.some((r) => r.id === d.run);
  const entries = store.list();
  const view = analysisView(store, entries.find((e) => e.project === project && has(e)) || entries.find((e) => e.user && has(e)), {});
  return [view, formatAnalysis(view)];
}

async function startRun(name, flags, positional, { store, entries, claudeDir, cwd, print, err }) {
  if (flags.model !== undefined && !ANALYSIS_MODELS.includes(flags.model)) throw usageError(`--model takes ${ANALYSIS_MODELS.join(', ')}`);
  const seconds = flags.timeout === undefined ? Infinity : Number(flags.timeout);
  if (!(seconds > 0)) throw usageError('--timeout takes a number of seconds');
  if (flags.timeout !== undefined && !flags.wait) throw usageError('--timeout needs --wait');
  if (flags.finding !== undefined && flags.all) throw usageError('Use --finding or --all, not both');
  const body = { model: flags.model ?? 'sonnet', force: flags.force, dryRun: flags['dry-run'] };
  if (flags.user) body.user = true;
  else if (name === 'analyze') body.project = path.resolve(cwd, positional[0] ?? '.');
  else {
    body.project = resolveEntry(entries, positional[0], cwd).project;
    if (!body.project) throw usageError('This run is too old to recheck. Start a new one with analyze');
  }
  if (name === 'analyze') body.include = listFlag(flags.include) ?? undefined;
  else Object.assign(body, { findings: listFlag(flags.finding) ?? undefined, all: flags.all });
  const server = findServer(claudeDir);
  const d = await post(server, `/api/memory/${name}`, body);
  if (d.dryRun) return print({ ...d, model: body.model }, formatDryRun(name, d, body.model));
  if (d.nothing) return print(d, formatNothing(d));
  if (d.cached) return print(d, [`No file changed since the last run, ${ago(d.ts)}, so no run was started. See it: ${BIN} analysis. --force runs again and pays again.`]);
  if (!flags.wait) return print(d, [`${d.running ? 'The same run is already in progress' : 'Started'}: ${d.run}`, `See the result later: ${BIN} analysis`]);
  err(`${d.running ? 'Waiting for the run in progress' : 'Started'}: ${d.run}`);
  const project = flags.user ? USER_SCOPE : body.project;
  await waitForRun(store, project, d.run, server, seconds * 1000);
  return print(...(name === 'recheck' ? recheckResult : analyzeResult)(store, project, d));
}

function resolveCommand(store, entry, flags, print) {
  const ids = listFlag(flags.finding);
  if (!ids?.length) throw usageError(`--finding takes the ids that ${BIN} analysis prints`);
  const project = projectKey(entry);
  if (!project) throw usageError('This run is too old. Start a new one with analyze');
  const { done, unknown } = resolveFindings(store, project, ids, { note: flags.note ?? null, undo: !!flags.undo });
  if (unknown.length) throw usageError(`No finding ${unknown.join(', ')} in ${entryName(entry)}; nothing was changed`);
  const items = done.map((t) => ({ id: t.state.id, title: t.f.title }));
  return print({ resolved: !flags.undo, findings: items }, [flags.undo ? 'Open again:' : 'Marked as fixed, not checked:', ...items.map((t) => `  ${t.id} ${t.title}`)]);
}

// Any word counts, so a mistyped command fails in `main` and does not start the server.
function isCommand(arg) {
  return HELP.has(arg) || (!!arg && !arg.startsWith('-'));
}

/** @returns {number|Promise<number>} the exit code; a promise for the commands that call the server */
function main(args, { out = (s) => process.stdout.write(`${s}\n`), err = (s) => process.stderr.write(`${s}\n`), env = process.env, cwd = process.cwd() } = {}) {
  const [name, ...rest] = args;
  const command = HELP.has(name) ? rest[0] : name;
  if (command && !Object.hasOwn(COMMANDS, command)) {
    err(`No command ${command}. See: ${BIN} help`);
    return EXIT.failed;
  }
  if (HELP.has(name)) {
    out(rest[0] ? leafHelp(rest[0]) : topHelp());
    return EXIT.ok;
  }
  let flags = {};
  let positional = [];
  const print = (data, lines) => {
    out(flags.json ? JSON.stringify(data, null, 2) : lines.join('\n'));
    return EXIT.ok;
  };
  const fail = (e) => {
    err(e.usage ? e.message : `Error: ${e.message}`);
    return e.code && e.usage ? e.code : EXIT.failed;
  };
  try {
    ({ flags, positional } = parseArgs(rest, name));
    if (flags.help) {
      out(leafHelp(name));
      return EXIT.ok;
    }
    const extra = positional.slice(flags.user || name === 'projects' ? 0 : 1);
    if (extra.length) throw usageError(`Unexpected argument ${extra.join(' ')}. See: ${BIN} help ${name}`);
    const claudeDir = resolveClaudeDir(flags.dir, env);
    const store = createAnalysisStore(claudeDir);
    const entries = store.list();
    if (name === 'projects') {
      const rows = projectsView(store, entries);
      return print(rows, formatProjects(rows));
    }
    if (name === 'analyze' || name === 'recheck') return startRun(name, flags, positional, { store, entries, claudeDir, cwd, print, err }).catch(fail);
    const userEntry = entries.find((e) => e.user);
    if (flags.user && !userEntry) throw usageError('No analysis results for the user scope');
    const entry = flags.user ? userEntry : resolveEntry(entries, positional[0], cwd);
    if (name === 'resolve') return resolveCommand(store, entry, flags, print);
    const view = analysisView(store, entry, flags);
    return print(view, formatAnalysis(view));
  } catch (e) {
    return fail(e);
  }
}

// #endregion

module.exports = { isCommand, main, parseArgs };
