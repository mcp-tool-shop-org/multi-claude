import { execFile, execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ArtifactManifest } from '../schema/submission.js';
import { minimatch, normalizeRepoPath } from '../lib/glob.js';

const execFileAsync = promisify(execFile);

export interface ActualDiff {
  created: string[];
  modified: string[];
  deleted: string[];
}

export interface ReconciliationResult {
  pass: boolean;
  errors: string[];
  warnings: string[];
  actualFiles: ActualDiff;
  declaredFiles: { created: string[]; modified: string[]; deleted: string[] };
  undeclaredFiles: string[];
  missingDeclaredFiles: string[];
}

const IGNORED_BUILD_PATTERNS = [
  'node_modules/',
  'dist/',
  'target/',
  '.tsbuildinfo',
  'pnpm-lock.yaml',
  'Cargo.lock',
  '.multi-claude/',
];

/**
 * Parse `git status --porcelain=v1 -uall -z` output into created/modified/deleted lists.
 */
export function parsePorcelainStatusZ(raw: string): ActualDiff {
  const created = new Set<string>();
  const modified = new Set<string>();
  const deleted = new Set<string>();

  if (!raw) return { created: [], modified: [], deleted: [] };

  const tokens = raw.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const entry = tokens[i]!;
    i++;
    if (entry.length < 4) continue;

    const x = entry[0]!;
    const y = entry[1]!;
    const filePath = entry.slice(3);

    // For renames and copies, git status -z emits the original path as the next NUL token
    let origPath: string | undefined;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      origPath = tokens[i];
      i++;
    }

    if (x === '?' && y === '?') {
      created.add(filePath);
    } else if (x === 'D' || y === 'D') {
      deleted.add(filePath);
    } else if (x === 'A') {
      created.add(filePath);
    } else if (x === 'R' || y === 'R') {
      if (origPath) deleted.add(origPath);
      created.add(filePath);
    } else {
      modified.add(filePath);
    }
  }

  for (const d of deleted) {
    modified.delete(d);
    created.delete(d);
  }
  for (const c of created) {
    modified.delete(c);
  }

  return {
    created: [...created],
    modified: [...modified],
    deleted: [...deleted],
  };
}

/**
 * Parse `git diff --name-status -z <baseCommit> HEAD` output and merge into an ActualDiff.
 */
function parseCommittedDiffZ(raw: string): ActualDiff {
  const created = new Set<string>();
  const modified = new Set<string>();
  const deleted = new Set<string>();

  if (!raw) return { created: [], modified: [], deleted: [] };

  const tokens = raw.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i]!;
    i++;
    if (!status) continue;

    const code = status[0]!;
    if (code === 'R' || code === 'C') {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (code === 'R' && oldPath) deleted.add(oldPath);
      if (newPath) created.add(newPath);
    } else {
      const filePath = tokens[i++];
      if (!filePath) continue;
      if (code === 'A') created.add(filePath);
      else if (code === 'D') deleted.add(filePath);
      else modified.add(filePath);
    }
  }

  return {
    created: [...created],
    modified: [...modified],
    deleted: [...deleted],
  };
}

function mergeDiffs(a: ActualDiff, b: ActualDiff): ActualDiff {
  const created = new Set([...a.created, ...b.created]);
  const deleted = new Set([...a.deleted, ...b.deleted]);
  const modified = new Set([...a.modified, ...b.modified]);

  for (const d of deleted) {
    modified.delete(d);
    created.delete(d);
  }
  for (const c of created) {
    modified.delete(c);
  }

  return {
    created: [...created],
    modified: [...modified],
    deleted: [...deleted],
  };
}

/**
 * Get actual changed files from git in a worktree using ONE `git status --porcelain=v1 -uall -z` call
 * (plus `git diff --name-status -z <baseCommit> HEAD` when a base commit is supplied so hidden commits
 * on the worker branch are also captured).
 */
export function getActualDiff(worktreePath: string, baseCommit?: string): ActualDiff {
  try {
    const statusRaw = execFileSync('git', ['status', '--porcelain=v1', '-uall', '-z'], {
      cwd: worktreePath,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const workingDiff = parsePorcelainStatusZ(statusRaw);

    if (!baseCommit) {
      return workingDiff;
    }

    try {
      const committedRaw = execFileSync('git', ['diff', '--name-status', '-z', baseCommit, 'HEAD'], {
        cwd: worktreePath,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      return mergeDiffs(parseCommittedDiffZ(committedRaw), workingDiff);
    } catch {
      return workingDiff;
    }
  } catch {
    return { created: [], modified: [], deleted: [] };
  }
}

/**
 * Non-blocking async variant of getActualDiff.
 */
export async function getActualDiffAsync(worktreePath: string, baseCommit?: string): Promise<ActualDiff> {
  try {
    const { stdout: statusRaw } = await execFileAsync(
      'git',
      ['status', '--porcelain=v1', '-uall', '-z'],
      { cwd: worktreePath, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 },
    );
    const workingDiff = parsePorcelainStatusZ(statusRaw);

    if (!baseCommit) {
      return workingDiff;
    }

    try {
      const { stdout: committedRaw } = await execFileAsync(
        'git',
        ['diff', '--name-status', '-z', baseCommit, 'HEAD'],
        { cwd: worktreePath, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 },
      );
      return mergeDiffs(parseCommittedDiffZ(committedRaw), workingDiff);
    } catch {
      return workingDiff;
    }
  } catch {
    return { created: [], modified: [], deleted: [] };
  }
}

function evaluateReconciliation(
  actual: ActualDiff,
  manifest: ArtifactManifest,
  allowedFiles: string[],
  forbiddenFiles: string[],
): ReconciliationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const allDeclaredRaw = [...manifest.files_created, ...manifest.files_modified, ...manifest.files_deleted];
  const allActualRaw = [...actual.created, ...actual.modified, ...actual.deleted];

  // Canonicalize declared paths and reject traversal/absolute paths
  const declaredNormalized: string[] = [];
  for (const raw of allDeclaredRaw) {
    const norm = normalizeRepoPath(raw);
    if (norm === null) {
      errors.push(`Invalid or root-escaping declared path: ${raw}`);
    } else {
      declaredNormalized.push(norm);
    }
  }

  const actualNormalized: string[] = [];
  for (const raw of allActualRaw) {
    const norm = normalizeRepoPath(raw);
    if (norm === null) {
      errors.push(`Invalid or root-escaping changed path: ${raw}`);
    } else {
      actualNormalized.push(norm);
    }
  }

  const declaredSet = new Set(declaredNormalized);
  const actualSet = new Set(actualNormalized);

  const matchesAny = (file: string, patterns: string[]): boolean =>
    patterns.some(pattern => minimatch(file, pattern));

  // Filter out non-source build artifacts ONLY if they do not match any forbidden pattern
  const filteredActual = [...actualSet].filter(file => {
    if (matchesAny(file, forbiddenFiles)) return true;
    return !IGNORED_BUILD_PATTERNS.some(p => file.includes(p));
  });
  const filteredActualSet = new Set(filteredActual);

  // Undeclared: in actual diff but not in declared manifest
  const undeclaredFiles = filteredActual.filter(f => !declaredSet.has(f));

  // Missing: in declared manifest but not in actual diff
  const missingDeclaredFiles = [...declaredSet].filter(f => !filteredActualSet.has(f));

  if (undeclaredFiles.length > 0) {
    errors.push(`Undeclared file changes: ${undeclaredFiles.join(', ')}`);
  }

  if (missingDeclaredFiles.length > 0) {
    warnings.push(`Declared but not found in diff: ${missingDeclaredFiles.join(', ')}`);
  }

  // Check forbidden files against BOTH actual diff and declared manifest using normalized minimatch
  const allCandidateFiles = [...new Set([...filteredActual, ...declaredNormalized])];
  for (const file of allCandidateFiles) {
    if (matchesAny(file, forbiddenFiles)) {
      errors.push(`Forbidden file touched: ${file}`);
    }
  }

  // Check allowed files scope strictly (blocking error — no blanket test-file exemption)
  if (allowedFiles.length > 0) {
    for (const file of allCandidateFiles) {
      if (!matchesAny(file, allowedFiles)) {
        errors.push(`File outside allowed scope: ${file}`);
      }
    }
  }

  return {
    pass: errors.length === 0,
    errors,
    warnings,
    actualFiles: actual,
    declaredFiles: {
      created: manifest.files_created,
      modified: manifest.files_modified,
      deleted: manifest.files_deleted,
    },
    undeclaredFiles,
    missingDeclaredFiles,
  };
}

function loadManifest(outputDir: string): { manifest: ArtifactManifest } | { errorResult: ReconciliationResult } {
  const artifactsPath = join(outputDir, 'artifacts.json');
  if (!existsSync(artifactsPath)) {
    return {
      errorResult: {
        pass: false,
        errors: ['No artifacts.json found'],
        warnings: [],
        actualFiles: { created: [], modified: [], deleted: [] },
        declaredFiles: { created: [], modified: [], deleted: [] },
        undeclaredFiles: [],
        missingDeclaredFiles: [],
      },
    };
  }

  try {
    const manifest = JSON.parse(readFileSync(artifactsPath, 'utf-8')) as ArtifactManifest;
    return { manifest };
  } catch {
    return {
      errorResult: {
        pass: false,
        errors: ['Invalid JSON in artifacts.json'],
        warnings: [],
        actualFiles: { created: [], modified: [], deleted: [] },
        declaredFiles: { created: [], modified: [], deleted: [] },
        undeclaredFiles: [],
        missingDeclaredFiles: [],
      },
    };
  }
}

/** Reconcile declared manifest against actual worktree diff (sync) */
export function reconcileOutput(
  worktreePath: string,
  outputDir: string,
  allowedFiles: string[],
  forbiddenFiles: string[],
  baseCommit?: string,
): ReconciliationResult {
  const loaded = loadManifest(outputDir);
  if ('errorResult' in loaded) return loaded.errorResult;

  const actual = getActualDiff(worktreePath, baseCommit);
  return evaluateReconciliation(actual, loaded.manifest, allowedFiles, forbiddenFiles);
}

/** Reconcile declared manifest against actual worktree diff (async) */
export async function reconcileOutputAsync(
  worktreePath: string,
  outputDir: string,
  allowedFiles: string[],
  forbiddenFiles: string[],
  baseCommit?: string,
): Promise<ReconciliationResult> {
  const loaded = loadManifest(outputDir);
  if ('errorResult' in loaded) return loaded.errorResult;

  const actual = await getActualDiffAsync(worktreePath, baseCommit);
  return evaluateReconciliation(actual, loaded.manifest, allowedFiles, forbiddenFiles);
}
