'use strict';

const { USER_SCOPE } = require('./analysis-store');
const { createHasher, filesOf, findingKey, findingState, mergeRuns } = require('./findings');

// A user-scope finding in a project's run belongs to the entry that all projects share.
const storeOf = (project, f) => (f.scope === 'user' ? USER_SCOPE : project);

/**
 * Adds to a finding where it stands: its state, its dismissal and the entry that keeps both.
 *
 * @param {string|null} project null for an entry saved before the path was stored; it has no resolutions
 * @param {object} [state] the project's analysis state, when the caller has read it
 */
function createMarker(store, project, state = store.get(project)) {
  const hashOf = createHasher();
  const load = (key, st) => ({ dismissed: new Set(st.dismissed), resolutions: key ? store.resolutions(key).findings : {} });
  const own = load(project, state);
  let shared = project === USER_SCOPE ? own : null;
  return ({ run, f }) => {
    const where = storeOf(project, f);
    if (where === USER_SCOPE) shared ??= load(USER_SCOPE, store.get(USER_SCOPE));
    const from = where === USER_SCOPE ? shared : own;
    return {
      run,
      f,
      store: where,
      dismissed: from.dismissed.has(findingKey(f)),
      state: findingState(f, run, from.resolutions, hashOf),
      hashOf,
    };
  };
}

/**
 * The merged findings of a project or the user scope, with their state.
 *
 * @param {(id: string) => string|undefined} [pathOf] fills in the file paths that runs saved up to 1.4 lack
 */
function currentFindings(store, project, pathOf = () => undefined) {
  const own = store.get(project);
  const runs = own.runs.map((r) => ({ ...r, audited: (r.audited || []).map((s) => (s.path ? s : { ...s, path: pathOf(s.id) })) }));
  return mergeRuns(runs).map(createMarker(store, project, own));
}

// The files a finding names, with what they hold now.
const filesNow = ({ run, f, hashOf }) => filesOf(run, f).filter((s) => s.path).map((s) => ({ name: s.name, path: s.path, now: hashOf(s.path) }));
const hashesNow = (t) => Object.fromEntries(filesNow(t).map((s) => [s.path, s.now]));

function byIds(all, ids) {
  const found = ids.map((id) => all.find((t) => t.state.id === id));
  return { found: found.filter(Boolean), unknown: ids.filter((_, i) => !found[i]) };
}

/** Records "fixed", or with `undo` opens the findings again. Both take back a dismissal. */
function resolveFindings(store, project, ids, { note = null, undo = false } = {}) {
  const { found, unknown } = byIds(currentFindings(store, project), ids);
  if (unknown.length) return { done: [], unknown };
  for (const where of new Set(found.map((t) => t.store))) {
    const here = found.filter((t) => t.store === where);
    store.updateResolutions(where, (cur) => {
      for (const t of here) {
        const key = findingKey(t.f);
        if (undo) delete cur.findings[key];
        else cur.findings[key] = { ...cur.findings[key], claim: { ts: Date.now(), note, files: hashesNow(t) } };
      }
    });
    if (!here.some((t) => t.dismissed)) continue;
    const keys = new Set(here.map((t) => findingKey(t.f)));
    const st = store.get(where);
    if (!store.save(where, { ...st, dismissed: st.dismissed.filter((k) => !keys.has(k)) })) throw new Error('could not save: the findings are still dismissed');
  }
  return { done: found, unknown };
}

/**
 * What a recheck looks at: the named findings, else each open or claimed one with a changed file. One
 * that an earlier recheck found fixed is checked again only by name; `all` takes the rest.
 * `unknownHash` counts those left out because their run was saved before files had a hash, and
 * `dismissed` names the asked ones that are dismissed: a verdict on those would not show.
 */
function pickRecheck(store, project, { ids = null, all: every = false, pathOf } = {}) {
  const all = currentFindings(store, project, pathOf).filter((t) => ids || !t.dismissed);
  const due = (t) => t.state.by !== 'recheck' && (every || t.state.changed?.length);
  const { found, unknown } = ids ? byIds(all, ids) : { found: all.filter(due), unknown: [] };
  const files = [...new Map(found.flatMap(filesNow).map((s) => [s.path, s])).values()];
  return {
    targets: found,
    unknown,
    dismissed: found.filter((t) => t.dismissed).map((t) => t.state.id),
    files,
    unknownHash: ids || every ? 0 : all.filter((t) => t.state.changed === null && t.state.by !== 'recheck').length,
  };
}

const MAX_RECHECKS = 10;

/**
 * Saves what a recheck found, and adds it to the project's recheck history.
 *
 * @param {{id: string, key: string, store: string, files: object}[]} checked from `checkedOf`
 * @param {{id: string, verdict: string, reason: string}[]} verdicts
 */
function saveVerdicts(store, project, checked, verdicts, { run, startedAt, model, costUsd, durationMs }) {
  const byId = new Map(verdicts.map((v) => [v.id, v]));
  const judged = checked.filter((t) => byId.has(t.id));
  for (const where of new Set(judged.map((t) => t.store))) {
    store.updateResolutions(where, (cur) => {
      for (const { id, key, files } of judged.filter((t) => t.store === where)) {
        const { verdict, reason } = byId.get(id);
        cur.findings[key] = { ...cur.findings[key], check: { ts: startedAt, verdict, reason, model, files } };
      }
    });
  }
  const count = (verdict) => judged.filter((t) => byId.get(t.id).verdict === verdict).length;
  const entry = { id: run, ts: Date.now(), model, costUsd, durationMs, fixed: count('fixed'), open: count('open'), unsure: count('unsure'), missing: checked.length - judged.length };
  store.updateResolutions(project, (cur) => {
    cur.rechecks = [entry, ...cur.rechecks].slice(0, MAX_RECHECKS);
  });
}

// What `saveVerdicts` needs of each target. A check speaks for the text it was given, so take this
// before the run starts.
const checkedOf = (targets) => targets.map((t) => ({ id: t.state.id, key: findingKey(t.f), store: t.store, files: hashesNow(t) }));

module.exports = { checkedOf, createMarker, currentFindings, pickRecheck, resolveFindings, saveVerdicts };
