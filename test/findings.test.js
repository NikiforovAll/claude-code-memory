const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { contentHash, findingId, findingState, mergeRuns } = require('../lib/findings');
const { checkedOf, currentFindings, pickRecheck, resolveFindings, saveVerdicts } = require('../lib/resolve');
const { createAnalysisStore, USER_SCOPE } = require('../lib/analysis-store');
const { main } = require('../lib/cli');

const finding = (title, files = ['a.md'], extra = {}) => ({ kind: 'stale', severity: 'high', scope: 'project', title, detail: 'd', files, suggestion: 's', ...extra });

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-findings-'));
  const store = createAnalysisStore(dir);
  const project = path.join(dir, 'app');
  const file = (name, text) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, text);
    return { id: name, name, path: p, hash: contentHash(text) };
  };
  return { dir, store, project, file };
}

const titles = (list) => list.map((t) => t.f.title);

describe('contentHash', () => {
  it('ignores the modified line of the frontmatter and line endings, not the rest', () => {
    const doc = (modified, body) => `---\nname: a\nmodified: ${modified}\n---\n${body}`;
    assert.equal(contentHash(doc('1', 'x')), contentHash(doc('2', 'x')));
    assert.equal(contentHash('a\r\nb'), contentHash('a\nb'));
    assert.notEqual(contentHash(doc('1', 'x')), contentHash(doc('1', 'y')));
    assert.notEqual(contentHash('modified: 1'), contentHash('modified: 2'));
  });
});

describe('findingState', () => {
  const f = finding('Old');
  const run = { ts: 200, startedAt: 100, audited: [{ id: 'a', name: 'a.md', path: '/a.md', hash: 'h1' }] };
  const state = (saved, hash = 'h1') => findingState(f, run, { 'stale|Old': saved }, () => hash);

  it('is open, and names the files that changed since the run', () => {
    assert.deepEqual(state({}).changed, []);
    assert.deepEqual(state({}, 'h2').changed, ['a.md']);
    assert.equal(state({}).status, 'open');
  });

  it('takes the later of a claim and a check', () => {
    const claim = { ts: 300, files: { '/a.md': 'h2' } };
    assert.equal(state({ claim }).by, 'claim');
    assert.equal(state({ claim, check: { ts: 400, verdict: 'open' } }).status, 'open');
    assert.equal(state({ claim: { ts: 500 }, check: { ts: 400, verdict: 'open' } }).by, 'claim');
    assert.equal(state({ check: { ts: 400, verdict: 'fixed' } }).by, 'recheck');
    assert.equal(state({ claim, check: { ts: 400, verdict: 'unsure' } }).by, 'claim');
    assert.deepEqual(state({ claim }, 'h2').changed, []);
  });

  it('drops a claim from before the run, and keeps one made while it ran', () => {
    assert.equal(state({ claim: { ts: 50 } }).status, 'open');
    assert.equal(state({ claim: { ts: 150 } }).status, 'resolved');
  });

  it('does not know what changed for a run that recorded no paths', () => {
    assert.equal(findingState(f, { ts: 1, audited: [{ id: 'a', name: 'a.md' }] }, {}, () => 'h').changed, null);
  });
});

describe('mergeRuns', () => {
  const run = (ts, ids, findings) => ({ ts, audited: ids.map((id) => ({ id, name: id })), result: { findings } });

  it('takes each file from the newest run that audited it', () => {
    const runs = [run(2, ['a.md'], [finding('New a')]), run(1, ['a.md', 'b.md'], [finding('Old a'), finding('Old b', ['b.md']), finding('No file', [])])];
    assert.deepEqual(titles(mergeRuns(runs)), ['New a', 'Old b']);
  });
});

describe('resolve and recheck', () => {
  it('picks the changed findings, and not those that a recheck found fixed', () => {
    const { store, project, file } = setup();
    const a = file('a.md', 'one');
    const b = file('b.md', 'one');
    store.save(project, { runs: [{ ts: 1, audited: [a, b], result: { findings: [finding('A'), finding('B', ['b.md'])] } }] });
    assert.deepEqual(titles(pickRecheck(store, project).targets), []);
    fs.writeFileSync(a.path, 'two');
    const picked = pickRecheck(store, project);
    assert.deepEqual(titles(picked.targets), ['A']);
    assert.deepEqual(picked.files.map((s) => s.name), ['a.md']);
    assert.deepEqual(titles(pickRecheck(store, project, { all: true }).targets), ['A', 'B']);
    store.updateResolutions(project, (cur) => {
      cur.findings['stale|A'] = { check: { ts: 5, verdict: 'fixed', reason: 'r', files: { [a.path]: contentHash('two') } } };
    });
    fs.writeFileSync(a.path, 'three');
    assert.deepEqual(titles(pickRecheck(store, project).targets), []);
    assert.deepEqual(titles(pickRecheck(store, project, { ids: [findingId(finding('A'))] }).targets), ['A']);
  });

  it('counts the findings of runs that recorded no hash', () => {
    const { store, project } = setup();
    store.save(project, { runs: [{ ts: 1, audited: [{ id: 'a', name: 'a.md' }], result: { findings: [finding('A')] } }] });
    assert.equal(pickRecheck(store, project).unknownHash, 1);
  });

  it('turns a dismissal into a resolution, and saves a user finding for all projects', () => {
    const { store, project, file } = setup();
    store.save(project, { runs: [{ ts: 1, audited: [file('a.md', 'x')], result: { findings: [finding('A'), finding('U', [], { scope: 'user' })] } }], dismissed: ['stale|A'] });
    const ids = [finding('A'), finding('U')].map(findingId);
    assert.deepEqual(resolveFindings(store, project, [ids[0], 'nope']).unknown, ['nope']);
    assert.deepEqual(store.get(project).dismissed, ['stale|A']);
    assert.equal(resolveFindings(store, project, ids).done.length, 2);
    assert.deepEqual(store.get(project).dismissed, []);
    assert.deepEqual(Object.keys(store.resolutions(USER_SCOPE).findings), ['stale|U']);
    assert.ok(currentFindings(store, project).every((t) => t.state.status === 'resolved'));
  });
});

describe('saveVerdicts', () => {
  it('saves each check in the entry that owns the finding, and the history in the project', () => {
    const { store, project, file } = setup();
    const a = file('a.md', 'one');
    store.save(project, { runs: [{ ts: 1, audited: [a], result: { findings: [finding('A'), finding('U', undefined, { scope: 'user' }), finding('C')] } }] });
    const checked = checkedOf(currentFindings(store, project));
    fs.writeFileSync(a.path, 'edited during the run');
    const id = (t) => findingId(finding(t));
    saveVerdicts(store, project, checked, [{ id: id('A'), verdict: 'fixed', reason: 'r' }, { id: id('U'), verdict: 'open', reason: 'r' }, { id: 'nosuch', verdict: 'fixed', reason: 'r' }], { run: 'r1', startedAt: 5, model: 'sonnet', costUsd: 0.1, durationMs: 1 });
    const own = store.resolutions(project);
    assert.deepEqual(Object.keys(own.findings), ['stale|A']);
    assert.equal(own.findings['stale|A'].check.files[a.path], a.hash);
    assert.deepEqual(Object.keys(store.resolutions(USER_SCOPE).findings), ['stale|U']);
    const { fixed, open, unsure, missing } = own.rechecks[0];
    assert.deepEqual({ fixed, open, unsure, missing }, { fixed: 1, open: 1, unsure: 0, missing: 1 });
  });
});

describe('findings of runs without hashes', () => {
  it('counts a claim as unknown, tracks changes after a check, and names dismissed ids', () => {
    const { store, project, file } = setup();
    const a = file('a.md', 'one');
    store.save(project, { runs: [{ ts: 1, audited: [{ id: 'a.md', name: 'a.md' }], result: { findings: [finding('A')] } }], dismissed: ['stale|A'] });
    const id = findingId(finding('A'));
    assert.deepEqual(pickRecheck(store, project, { ids: [id] }).dismissed, [id]);
    resolveFindings(store, project, [id]);
    assert.equal(pickRecheck(store, project).unknownHash, 1);
    assert.deepEqual(titles(pickRecheck(store, project, { all: true }).targets), ['A']);
    store.updateResolutions(project, (cur) => {
      cur.findings['stale|A'].check = { ts: Date.now() + 1, verdict: 'open', reason: 'r', files: { [a.path]: a.hash } };
    });
    assert.deepEqual(currentFindings(store, project)[0].state.changed, []);
    fs.writeFileSync(a.path, 'two');
    assert.deepEqual(currentFindings(store, project)[0].state.changed, ['a.md']);
  });

  it('undo opens a finding that was only dismissed', () => {
    const { store, project, file } = setup();
    store.save(project, { runs: [{ ts: 1, audited: [file('a.md', 'x')], result: { findings: [finding('A')] } }], dismissed: ['stale|A'] });
    resolveFindings(store, project, [findingId(finding('A'))], { undo: true });
    assert.equal(currentFindings(store, project)[0].dismissed, false);
  });
});

describe('the store', () => {
  it('sets a broken file aside instead of losing it', () => {
    const { dir, store, project } = setup();
    store.save(project, { runs: [], dismissed: ['k'] });
    const name = fs.readdirSync(path.join(dir, 'memory-analysis')).find((n) => n.endsWith('.json'));
    const file = path.join(dir, 'memory-analysis', name);
    fs.writeFileSync(file, '{"dism');
    assert.deepEqual(store.get(project).dismissed, []);
    assert.equal(fs.readFileSync(`${file}.broken`, 'utf8'), '{"dism');
    assert.equal(store.list().length, 0);
  });
});

describe('the commands', () => {
  const cli = async (dir, ...args) => {
    const out = [];
    const err = [];
    const code = await main([...args, '--dir', dir], { out: (s) => out.push(s), err: (s) => err.push(s), env: {}, cwd: path.join(dir, 'app') });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };

  it('resolve needs no server, and --undo opens the finding again', async () => {
    const { dir, store, project, file } = setup();
    store.save(project, { runs: [{ ts: 1, audited: [file('a.md', 'x')], result: { findings: [finding('A')] } }] });
    const id = findingId(finding('A'));
    assert.match((await cli(dir, 'resolve', '--finding', id, '--note', 'done')).out, new RegExp(`${id} A`));
    assert.match((await cli(dir, 'analysis')).out, /Health 100\/100.*1 resolved, none of them confirmed/);
    assert.match((await cli(dir, 'analysis', '--resolved')).out, /marked fixed .*: done/);
    await cli(dir, 'resolve', '--finding', id, '--undo');
    assert.match((await cli(dir, 'analysis')).out, /Health 90\/100/);
    assert.equal((await cli(dir, 'resolve')).code, 1);
    assert.equal((await cli(dir, 'resolve', '--finding', 'zzz')).code, 1);
  });

  it('analyze gives exit code 2 with no server, and with one too old for it', async () => {
    const { dir } = setup();
    assert.equal((await cli(dir, 'analyze')).code, 2);
    fs.mkdirSync(path.join(dir, '.memory'));
    fs.writeFileSync(path.join(dir, '.memory', 'server.json'), JSON.stringify({ pid: process.pid, port: 1 }));
    const old = await cli(dir, 'analyze');
    assert.equal(old.code, 2);
    assert.match(old.err, /too old/);
  });

  it('rejects a mistyped flag, a missing value and an extra argument, so none widens a paid run', async () => {
    const { dir } = setup();
    for (const args of [['analyze', '--dryrun'], ['analyze', '--dry_run', '--wait'], ['recheck', '--finding'], ['recheck', '--finding', ''], ['recheck', '--finding', '--wait'], ['analyze', '--model='], ['recheck', '.', '72e3f30'], ['analyze', '--user', '.'], ['analyze', '--timeout', '5'], ['recheck', '--all', '--finding', 'a'], ['help', 'nosuch']]) {
      const r = await cli(dir, ...args);
      assert.equal(r.code, 1, args.join(' '));
    }
  });

  it('rejects a bad model and timeout before it looks for a server', async () => {
    const { dir } = setup();
    assert.equal((await cli(dir, 'analyze', '--model', 'gpt')).code, 1);
    assert.equal((await cli(dir, 'analyze', '--timeout', 'x')).code, 1);
  });
});
