'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SEV_WEIGHT = { high: 10, med: 3, low: 1 };

// The key, weights and score are repeated in public/app.js, which cannot share this module.
const findingKey = (f) => `${f.kind}|${f.title}`;

const findingId = (f) => crypto.createHash('sha1').update(findingKey(f)).digest('hex').slice(0, 7);

function healthScore(findings) {
  return Math.max(2, 100 - findings.reduce((s, f) => s + (SEV_WEIGHT[f.severity] || 1), 0));
}

function sevCounts(findings) {
  const c = { high: 0, med: 0, low: 0 };
  for (const f of findings) c[f.severity] = (c[f.severity] || 0) + 1;
  return c;
}

// Claude Code rewrites `modified:` in a memory file's frontmatter, which is not a change of what it says.
function contentHash(text) {
  const body = text.replace(/\r\n/g, '\n').replace(/^---\n[\s\S]*?\n---(?=\n|$)/, (fm) => fm.replace(/^[ \t]*modified:.*\n/gm, ''));
  return crypto.createHash('sha1').update(body).digest('hex');
}

/** Hashes each path at most once. A missing file hashes to null, so a deleted file counts as changed. */
function createHasher() {
  const seen = new Map();
  return (file) => {
    if (!seen.has(file)) {
      let hash = null;
      try {
        hash = contentHash(fs.readFileSync(file, 'utf-8'));
      } catch {}
      seen.set(file, hash);
    }
    return seen.get(file);
  };
}

// Findings name files by display name, or now and then by a relative path.
function filesOf(run, f) {
  const names = (f.files || []).map((n) => n.replace(/\\/g, '/'));
  return (run.audited || []).filter((s) => {
    const p = (s.path || '').replace(/\\/g, '/');
    return names.some((n) => n === s.name || (n.includes('/') && (p === n || p.endsWith(`/${n}`))));
  });
}

/**
 * Where a finding stands. A claim (`resolve`) or a check (`recheck`) counts only against a run that
 * started before it: a later run that reports the finding again opens it again.
 *
 * @returns {{id: string, status: 'open'|'resolved', by: string|null, claim: object|null, check: object|null, changed: string[]|null}}
 *   `changed` names the files that differ from what the run, claim or check last saw, null when unknown
 */
function findingState(f, run, resolutions, hashOf) {
  const seenAt = run.startedAt ?? run.ts;
  const saved = resolutions[findingKey(f)] || {};
  const claim = saved.claim?.ts > seenAt ? saved.claim : null;
  const check = saved.check?.ts > seenAt ? saved.check : null;
  const checkLast = !!check && check.ts > (claim?.ts ?? 0);
  let by = claim ? 'claim' : null;
  if (checkLast && check.verdict !== 'unsure') by = check.verdict === 'fixed' ? 'recheck' : null;
  const last = checkLast ? check : claim;
  // Runs saved up to 1.4 have no paths or hashes, but a claim or a check on them can.
  const names = new Map((run.audited || []).map((s) => [s.path, s.name]));
  const seen = Object.entries(last?.files || {});
  const known = seen.length ? seen : filesOf(run, f).filter((s) => s.path && s.hash).map((s) => [s.path, s.hash]);
  const changed = known.length ? known.filter(([p, hash]) => hashOf(p) !== hash).map(([p]) => names.get(p) || path.basename(p)) : null;
  return { id: findingId(f), status: by ? 'resolved' : 'open', by, claim, check, changed };
}

/**
 * The newest verdict per file, so a run on a few files overlays a wider one. A finding stays while
 * its run is the newest that audited one of its files; one that names no audited file stays only
 * with the newest run.
 *
 * @returns {{run: object, f: object}[]}
 */
function mergeRuns(runs) {
  const owner = new Map();
  for (const run of runs) for (const s of run.audited || []) if (!owner.has(s.id)) owner.set(s.id, run);
  const seen = new Set();
  const merged = [];
  for (const run of runs) {
    for (const f of run.result?.findings || []) {
      const key = findingKey(f);
      if (seen.has(key)) continue;
      const files = filesOf(run, f);
      if (files.length ? !files.some((s) => owner.get(s.id) === run) : run !== runs[0]) continue;
      seen.add(key);
      merged.push({ run, f });
    }
  }
  return merged;
}

module.exports = { contentHash, createHasher, filesOf, findingId, findingKey, findingState, healthScore, mergeRuns, sevCounts };
