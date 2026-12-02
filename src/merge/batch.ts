/** A gated branch ready to merge, in merge-priority order. */
export interface BatchCandidate {
  taskId: string;
  /** Files the branch changed against the integration branch. */
  paths: readonly string[];
  /** Task ids this task depends on (from its spec). */
  dependsOn: readonly string[];
}

interface BatchState<C extends BatchCandidate> {
  members: C[];
  paths: Set<string>;
}

function effectiveMaxSize(maxSize: number): number {
  return maxSize < 1 ? 1 : maxSize;
}

function pathsDisjoint(batchPaths: Set<string>, candidatePaths: readonly string[]): boolean {
  for (const path of candidatePaths) {
    if (batchPaths.has(path)) return false;
  }
  return true;
}

function addPaths(batchPaths: Set<string>, candidatePaths: readonly string[]): void {
  for (const path of candidatePaths) {
    batchPaths.add(path);
  }
}

/** Stable topological order: in-input deps before dependents; cycles keep merge-priority order. */
function mergeOrder<C extends BatchCandidate>(candidates: readonly C[]): C[] {
  const byId = new Map<string, C>();
  for (const candidate of candidates) {
    byId.set(candidate.taskId, candidate);
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const candidate of candidates) {
    let degree = 0;
    for (const dep of candidate.dependsOn) {
      if (!byId.has(dep)) continue;
      degree++;
      const list = dependents.get(dep);
      if (list) list.push(candidate.taskId);
      else dependents.set(dep, [candidate.taskId]);
    }
    inDegree.set(candidate.taskId, degree);
  }

  const ordered: C[] = [];
  const placed = new Set<string>();

  while (ordered.length < candidates.length) {
    let progress = false;
    for (const candidate of candidates) {
      if (placed.has(candidate.taskId)) continue;
      if ((inDegree.get(candidate.taskId) ?? 0) !== 0) continue;
      ordered.push(candidate);
      placed.add(candidate.taskId);
      progress = true;
      for (const next of dependents.get(candidate.taskId) ?? []) {
        inDegree.set(next, (inDegree.get(next) ?? 0) - 1);
      }
    }
    if (!progress) break;
  }

  for (const candidate of candidates) {
    if (!placed.has(candidate.taskId)) ordered.push(candidate);
  }

  return ordered;
}

function mayJoinBatch<C extends BatchCandidate>(
  candidate: C,
  batchIndex: number,
  inInput: Set<string>,
  taskBatch: Map<string, number>,
): boolean {
  for (const dep of candidate.dependsOn) {
    if (!inInput.has(dep)) continue;
    const depBatch = taskBatch.get(dep);
    if (depBatch === undefined) continue;
    if (depBatch > batchIndex) return false;
  }
  return true;
}

/**
 * Groups candidates greedily into batches that can merge together: each batch stays under
 * `maxSize`, no two members touch the same changed path, and in-input dependencies never land
 * in a later batch than their dependents.
 */
export function groupBatches<C extends BatchCandidate>(candidates: readonly C[], maxSize: number): C[][] {
  const limit = effectiveMaxSize(maxSize);
  const ordered = mergeOrder(candidates);
  const inInput = new Set(ordered.map((candidate) => candidate.taskId));
  const batches: BatchState<C>[] = [];
  const taskBatch = new Map<string, number>();

  for (const candidate of ordered) {
    let placed = false;
    for (let index = 0; index < batches.length; index++) {
      const batch = batches[index]!;
      if (batch.members.length >= limit) continue;
      if (!pathsDisjoint(batch.paths, candidate.paths)) continue;
      if (!mayJoinBatch(candidate, index, inInput, taskBatch)) continue;
      batch.members.push(candidate);
      addPaths(batch.paths, candidate.paths);
      taskBatch.set(candidate.taskId, index);
      placed = true;
      break;
    }
    if (!placed) {
      const paths = new Set<string>();
      addPaths(paths, candidate.paths);
      const index = batches.length;
      batches.push({ members: [candidate], paths });
      taskBatch.set(candidate.taskId, index);
    }
  }

  return batches.map((batch) => batch.members);
}
