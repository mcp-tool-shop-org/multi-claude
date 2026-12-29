import { execFile, execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { validateArtifactManifest, type ArtifactManifest } from '../schema/submission.js';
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

/**
 * Validate a Git ref / commit hash before passing it to `git diff`.
 * Rejects empty strings, leading hyphens (option injection), whitespace,
 * control characters, NUL bytes, and revision range tokens (`..`).
 */
export function validateBaseCommitRef(baseCommit: string): void {
  if (
    !baseCommit ||
    baseCommit.startsWith('-') ||
    baseCommit.includes('\0') ||
    baseCommit.includes('..') ||
    !/^[A-Za-z0-9._/@^{}~+-]+$/.test(baseCommit)
  ) {
    throw new Error(`Invalid base commit reference: '${baseCommit}'`);
  }
}

/**
 * Anchored check for non-source build artifacts excluded from undeclared-file noise.
 * Never skips paths that merely contain a build directory name as a substring
 * (e.g. `src/target/auth.ts`, `src/redist/index.ts`, `src/Cargo.lock.ts`).
 */
export function isIgnoredBuildArtifact(file: string): boolean {
  const normalized = file.replace(/\\/g, '/').replace(/^\.\//, '');
  if (
    normalized.startsWith('dist/') ||
    normalized.startsWith('target/') ||
    normalized.startsWith('.multi-claude/')
  ) {
    return true;
  }
  if (
    normalized === 'node_modules' ||
    normalized.startsWith('node_modules/') ||
    normalized.includes('/node_modules/')
  ) {
    return true;
  }
  if (
    normalized === 'pnpm-lock.yaml' ||
    normalized.endsWith('/pnpm-lock.yaml') ||
    normalized === 'Cargo.lock' ||
    normalized.endsWith('/Cargo.lock')
  ) {
    return true;
  }
  if (normalized.endsWith('.tsbuildinfo')) {
    return true;
  }
  return false;
}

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
 * Get actual changed files from git in a worktree using ONE `git status --porcelain=v1 -uall -z --` call
 * (plus `git diff --name-status -z --end-of-options <baseCommit> HEAD --` when a base commit is supplied
 * so hidden commits on the worker branch are also captured).
 * Fails closed: throws a descriptive Error if `baseCommit` is invalid or any Git command fails.
 */
export function getActualDiff(worktreePath: string, baseCommit?: string): ActualDiff {
  if (baseCommit !== undefined) {
    validateBaseCommitRef(baseCommit);
  }

  let statusRaw: string;
  try {
    statusRaw = execFileSync('git', ['status', '--porcelain=v1', '-uall', '-z', '--'], {
      cwd: worktreePath,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`git status failed in worktree '${worktreePath}': ${msg}`);
  }

  const workingDiff = parsePorcelainStatusZ(statusRaw);

  if (!baseCommit) {
    return workingDiff;
  }

  let committedRaw: string;
  try {
    committedRaw = execFileSync(
      'git',
      ['diff', '--name-status', '-z', '--end-of-options', baseCommit, 'HEAD', '--'],
      {
        cwd: worktreePath,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`git diff failed for baseCommit '${baseCommit}' in '${worktreePath}': ${msg}`);
  }

  return mergeDiffs(parseCommittedDiffZ(committedRaw), workingDiff);
}

/**
 * Non-blocking async variant of getActualDiff. Fails closed on invalid baseCommit or Git errors.
 */
export async function getActualDiffAsync(worktreePath: string, baseCommit?: string): Promise<ActualDiff> {
  if (baseCommit !== undefined) {
    validateBaseCommitRef(baseCommit);
  }

  let statusRaw: string;
  try {
    const res = await execFileAsync(
      'git',
      ['status', '--porcelain=v1', '-uall', '-z', '--'],
      { cwd: worktreePath, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 },
    );
    statusRaw = res.stdout;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`git status failed in worktree '${worktreePath}': ${msg}`);
  }

  const workingDiff = parsePorcelainStatusZ(statusRaw);

  if (!baseCommit) {
    return workingDiff;
  }

  let committedRaw: string;
  try {
    const res = await execFileAsync(
      'git',
      ['diff', '--name-status', '-z', '--end-of-options', baseCommit, 'HEAD', '--'],
      { cwd: worktreePath, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 },
    );
    committedRaw = res.stdout;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`git diff failed for baseCommit '${baseCommit}' in '${worktreePath}': ${msg}`);
  }

  return mergeDiffs(parseCommittedDiffZ(committedRaw), workingDiff);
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
    return !isIgnoredBuildArtifact(file);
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

  let raw: string;
  try {
    raw = readFileSync(artifactsPath, 'utf-8');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      errorResult: {
        pass: false,
        errors: [`Failed to read artifacts.json: ${msg}`],
        warnings: [],
        actualFiles: { created: [], modified: [], deleted: [] },
        declaredFiles: { created: [], modified: [], deleted: [] },
        undeclaredFiles: [],
        missingDeclaredFiles: [],
      },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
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

  // Note: reconcile allows empty files_created + files_modified (e.g. deletions-only or hidden commit checks),
  // so validate structure cleanly when validateArtifactManifest fails solely on zero created/modified.
  const validated = validateArtifactManifest(raw);
  if ('manifest' in validated) {
    return { manifest: validated.manifest };
  }
  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    Array.isArray((parsed as Record<string, unknown>).files_created) &&
    Array.isArray((parsed as Record<string, unknown>).files_modified) &&
    Array.isArray((parsed as Record<string, unknown>).files_deleted) &&
    Array.isArray((parsed as Record<string, unknown>).test_files)
  ) {
    const rec = parsed as Record<string, unknown>;
    const toStrings = (arr: unknown[]): string[] => arr.filter((v): v is string => typeof v === 'string');
    return {
      manifest: {
        files_created: toStrings(rec.files_created as unknown[]),
        files_modified: toStrings(rec.files_modified as unknown[]),
        files_deleted: toStrings(rec.files_deleted as unknown[]),
        test_files: toStrings(rec.test_files as unknown[]),
      },
    };
  }

  return {
    errorResult: {
      pass: false,
      errors: [validated.error],
      warnings: [],
      actualFiles: { created: [], modified: [], deleted: [] },
      declaredFiles: { created: [], modified: [], deleted: [] },
      undeclaredFiles: [],
      missingDeclaredFiles: [],
    },
  };
}

function diffErrorResult(manifest: ArtifactManifest, err: unknown): ReconciliationResult {
  const msg = err instanceof Error ? err.message : String(err);
  return {
    pass: false,
    errors: [msg],
    warnings: [],
    actualFiles: { created: [], modified: [], deleted: [] },
    declaredFiles: {
      created: manifest.files_created,
      modified: manifest.files_modified,
      deleted: manifest.files_deleted,
    },
    undeclaredFiles: [],
    missingDeclaredFiles: [],
  };
}

/** Reconcile declared manifest against actual worktree diff (sync) */
export function reconcileOutput(
  worktreePath: string,
  outputDir: string,
  allowedFiles: string[],
  forbiddenFiles: string[],
  baseCommit?: string,
  precomputed?: { actualDiff?: ActualDiff; manifest?: ArtifactManifest },
): ReconciliationResult {
  let manifest: ArtifactManifest;
  if (precomputed?.manifest) {
    manifest = precomputed.manifest;
  } else {
    const loaded = loadManifest(outputDir);
    if ('errorResult' in loaded) return loaded.errorResult;
    manifest = loaded.manifest;
  }

  let actual: ActualDiff;
  try {
    if (precomputed?.actualDiff) {
      if (baseCommit !== undefined) validateBaseCommitRef(baseCommit);
      actual = precomputed.actualDiff;
    } else {
      actual = getActualDiff(worktreePath, baseCommit);
    }
  } catch (err) {
    return diffErrorResult(manifest, err);
  }

  return evaluateReconciliation(actual, manifest, allowedFiles, forbiddenFiles);
}

/** Reconcile declared manifest against actual worktree diff (async) */
export async function reconcileOutputAsync(
  worktreePath: string,
  outputDir: string,
  allowedFiles: string[],
  forbiddenFiles: string[],
  baseCommit?: string,
  precomputed?: { actualDiff?: ActualDiff; manifest?: ArtifactManifest },
): Promise<ReconciliationResult> {
  let manifest: ArtifactManifest;
  if (precomputed?.manifest) {
    manifest = precomputed.manifest;
  } else {
    const loaded = loadManifest(outputDir);
    if ('errorResult' in loaded) return loaded.errorResult;
    manifest = loaded.manifest;
  }

  let actual: ActualDiff;
  try {
    if (precomputed?.actualDiff) {
      if (baseCommit !== undefined) validateBaseCommitRef(baseCommit);
      actual = precomputed.actualDiff;
    } else {
      actual = await getActualDiffAsync(worktreePath, baseCommit);
    }
  } catch (err) {
    return diffErrorResult(manifest, err);
  }

  return evaluateReconciliation(actual, manifest, allowedFiles, forbiddenFiles);
}
