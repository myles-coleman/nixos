// One bag of scan caches per audit. Detectors read it through currentContext()
// instead of module globals, so two audits in one process cannot share a
// tracked-file list or a CI-text cache. audit.mjs enters a fresh context for
// the run. A direct call (a unit test that imports a detector) gets one
// implicit context per real working directory, which is the old module-global
// behavior inside a single repo and a fresh bag after process.chdir.

import { realpathSync } from "node:fs";

export function createRunContext() {
  return {
    trackedCache: undefined,
    ignoredTracked: new Set(),
    realRoot: new Map(),
    pkgJsonCache: undefined,
    taskIndex: new Map(),
    runners: null,
    fanout: null,
    ciTrackedSet: undefined,
    ciText: new Map(),
    ciIncluded: new Map(),
    ciRemote: new Map(),
    remote: { reader: null, refs: new Map(), fetched: 0, texts: new Map() },
    invTrackedSet: undefined,
    invScan: undefined,
    invRootNames: undefined,
    taskRunners: undefined,
    projects: undefined,
    engineRel: new Map(),
    engineCopies: undefined,
    linguist: undefined,
    byLinguist: undefined,
    agentsTrackedSet: undefined,
    tightLoopStats: undefined,
    wfEngineFiles: undefined,
    wfClean: undefined,
    wfSegMemo: new Map(),
    wfGenerated: undefined,
    hlSnippets: new Map(),
    hlSetupHits: undefined,
    hlEnvHits: undefined,
    hlJobs: new Map(),
    onlineRuns: new Map(),
  };
}

const stack = [];
const implicitByDir = new Map();

function implicitKey() {
  const cwd = process.cwd();
  try { return realpathSync(cwd); } catch { return cwd; }
}

export function currentContext() {
  if (stack.length) return stack[stack.length - 1];
  const key = implicitKey();
  let ctx = implicitByDir.get(key);
  if (!ctx) implicitByDir.set(key, ctx = createRunContext());
  return ctx;
}

// Run `fn` against `ctx`. Nested runs restore the previous context.
export function runWithContext(ctx, fn) {
  stack.push(ctx);
  try {
    return fn();
  } finally {
    stack.pop();
  }
}
