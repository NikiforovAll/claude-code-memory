'use strict';

const fs = require('node:fs');
const path = require('node:path');

function encodeProjectPath(projectPath) {
  // Claude Code encoding: `:` and `/` both become `-`, so `C:\Users\foo` → `C--Users-foo`
  return projectPath
    .replace(/\\/g, '/')
    .replace(/:/g, '-')
    .replace(/\//g, '-');
}

const EMPTY_ANALYSIS = { pending: [], result: null, error: null, errorRun: null, errorKind: null, hash: null, ts: null, ids: null, runs: [], dismissed: [] };

// Findings about the user-level CLAUDE.md are shared across projects: they live in
// their own entry so any project's view (and dismissals) sees the same audit.
// The sentinel contains ':' mid-string, which encodeProjectPath output never keeps,
// so it cannot collide with a real project file.
const USER_SCOPE = '::user::';
const USER_FILE = 'user-scope.json';

const ANALYSIS_MODELS = ['sonnet', 'opus', 'fable'];

// A pending entry whose server died mid-run would otherwise show as running forever.
// Instead of deleting it (losing the trace), mark it stalled: the UI stops spinning
// but the entry survives — if its run ever completes, the completion handler still
// removes it by id and the result surfaces. Runs are never killed, so stalled is a
// hint ("probably orphaned by a server restart"), not a verdict.
const PENDING_STALL_MS = 1_800_000;
function markStalePending(pending) {
  const cutoff = Date.now() - PENDING_STALL_MS;
  return (pending || []).map((p) => (p.startedAt > cutoff ? p : { ...p, stalled: true }));
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Several processes share these files: rename, so a reader never sees half a file. On Windows the
// rename fails while a reader holds the target open.
function writeJson(filePath, body) {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(body), 'utf-8');
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (e) {
      if (i === 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      sleep(20);
    }
  }
}

// null when there is no file. A file that does not parse is read again, since an older server
// writes in place; when it stays broken it is copied aside, so the next save cannot lose it.
function readJson(filePath) {
  for (let i = 0; ; i++) {
    let text;
    try {
      text = fs.readFileSync(filePath, 'utf-8');
    } catch {
      return null;
    }
    try {
      return JSON.parse(text);
    } catch {
      if (i < 3) {
        sleep(30);
        continue;
      }
      fs.writeFileSync(`${filePath}.broken`, text);
      console.warn(`[analysis] ${filePath} does not parse; a copy is in ${filePath}.broken`);
      return null;
    }
  }
}

// Analysis state lives in one file per project under <config dir>/memory-analysis/,
// named by the same path encoding Claude Code uses for its projects dir. Disk is the
// single source of truth — in-flight runs are persisted as `pending` entries so they
// survive page reloads and are visible to other server instances (hub + standalone)
// and to the CLI.
function createAnalysisStore(claudeDir) {
  const dir = path.join(claudeDir, 'memory-analysis');

  function file(project) {
    return path.join(dir, project === USER_SCOPE ? USER_FILE : `${encodeProjectPath(project)}.json`);
  }

  function load(filePath) {
    const st = readJson(filePath);
    if (!st) return null;
    const loaded = { ...EMPTY_ANALYSIS, ...st };
    loaded.pending = markStalePending(loaded.pending);
    // result/ts/hash/ids are a projection of the newest run — derived here so no
    // writer can persist them out of sync with the runs history.
    const latest = (loaded.runs || [])[0];
    loaded.result = latest?.result || null;
    loaded.ts = latest?.ts || null;
    loaded.hash = latest?.hash || null;
    loaded.ids = latest ? latest.ids : null;
    return loaded;
  }

  function get(project) {
    return load(file(project)) || { ...EMPTY_ANALYSIS };
  }

  // `project` is written for the CLI: the file name alone cannot give the path back.
  // Returns false when the write failed.
  function save(project, st) {
    const { pending = [], error = null, errorRun = null, errorKind = null, runs = [], dismissed = [] } = st;
    try {
      if (!pending.length && !error && !runs.length && !dismissed.length) {
        fs.rmSync(file(project), { force: true });
        return true;
      }
      const body = { project: project === USER_SCOPE ? null : project, pending, error, errorRun, errorKind, runs, dismissed };
      writeJson(file(project), body);
      return true;
    } catch (e) {
      console.warn(`[analysis] could not save ${file(project)}: ${e.message}`);
      return false;
    }
  }

  // Every entry on disk, the user scope included. `project` is null for a file written before
  // the path was stored.
  function list() {
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
    } catch {
      return [];
    }
    const entries = [];
    for (const name of names) {
      const state = load(path.join(dir, name));
      if (!state) continue;
      const user = name === USER_FILE;
      entries.push({ encoded: name.slice(0, -'.json'.length), user, project: user ? null : state.project || null, state });
    }
    return entries;
  }

  // Kept out of the state file, because a server from before this feature drops fields it does not
  // know when it saves. {findings: {[finding key]: {claim, check}}, rechecks: [newest first]}
  const resolutionsFile = (project) => path.join(dir, 'resolved', path.basename(file(project)));

  function resolutions(project) {
    return { findings: {}, rechecks: [], ...readJson(resolutionsFile(project)) };
  }

  function updateResolutions(project, change) {
    const cur = resolutions(project);
    change(cur);
    writeJson(resolutionsFile(project), cur);
  }

  return { get, save, list, resolutions, updateResolutions };
}

module.exports = { ANALYSIS_MODELS, createAnalysisStore, encodeProjectPath, EMPTY_ANALYSIS, USER_SCOPE };
