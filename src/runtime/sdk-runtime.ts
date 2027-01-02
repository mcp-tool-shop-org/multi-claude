import { appendFileSync, existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import type { WorkerConfig, WorkerSessionResult, WorkerSessionHandle, StopReason } from './types.js';
import { getToolProfile } from './tool-profiles.js';
import { resolveRoleDefinition } from '../types/roles.js';
import { WORKER_OUTPUT_INSTRUCTIONS, validateArtifactManifest, validateWriteback } from '../schema/submission.js';
import { nowISO } from '../lib/ids.js';

const FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'Glob', 'Grep']);
const WRITE_TOOLS = new Set(['Write', 'Edit']);
const VERIFIER_ROLES = new Set(['verifier', 'verifier-checklist', 'verifier-analysis']);

/**
 * Determine whether `role` is a read-only Bash role whose shell commands must
 * stay restricted to `allowedVerificationCommands`. Resolves through the
 * canonical role registry so all read-only core and Role-OS specialist roles
 * are covered instead of only two hardcoded verifier slugs (4f97ee3f).
 */
function isReadOnlyBashRole(role: string): boolean {
  if (VERIFIER_ROLES.has(role)) return true;
  const def = resolveRoleDefinition(role);
  if (!def) return false;
  return !def.tools.includes('Write') && !def.tools.includes('Edit');
}

export interface ToolPermissionContext {
  role: string;
  worktreePath: string;
  outputDir: string;
  allowedTools: string[];
  allowedVerificationCommands?: string[];
  auditLogPath?: string;
}

export type ToolPermissionDecision =
  | { allow: true; updatedInput: Record<string, unknown> }
  | { allow: false; reason: string };

/**
 * Resolve a target path to its canonical real path, resolving the nearest existing
 * ancestor via realpathSync and following dangling symlinks via lstatSync + readlinkSync
 * so symlink escapes are caught even for not-yet-created files.
 */
function resolveCanonicalPath(targetPath: string, baseDir: string, depth = 0): string | null {
  if (!targetPath || targetPath.includes('\0')) return null;
  const absolute = resolve(baseDir, targetPath);

  const tail: string[] = [];
  let current = absolute;
  while (true) {
    let st;
    try {
      st = lstatSync(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ELOOP') return null;
      if (code === 'ENOENT') {
        const parent = dirname(current);
        if (parent === current) {
          return tail.length > 0 ? resolve(current, ...tail) : current;
        }
        tail.unshift(current.slice(parent.length).replace(/^[/\\]+/, ''));
        current = parent;
        continue;
      }
      return null;
    }

    if (st.isSymbolicLink()) {
      try {
        const realAncestor = realpathSync(current);
        return tail.length > 0 ? resolve(realAncestor, ...tail) : realAncestor;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ELOOP' || depth >= 16) return null;
        try {
          const linkTarget = readlinkSync(current);
          const chased = resolveCanonicalPath(linkTarget, dirname(current), depth + 1);
          if (!chased) return null;
          return tail.length > 0 ? resolve(chased, ...tail) : chased;
        } catch {
          return null;
        }
      }
    }

    try {
      const realAncestor = realpathSync(current);
      return tail.length > 0 ? resolve(realAncestor, ...tail) : realAncestor;
    } catch {
      return null;
    }
  }
}

function isWithinDirectory(candidatePath: string, rootDir: string): boolean {
  const realRoot = resolveCanonicalPath(rootDir, rootDir);
  if (!realRoot) return false;
  const a = process.platform === 'win32' ? candidatePath.toLowerCase() : candidatePath;
  const b = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const rel = relative(b, a);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isForbiddenControlStatePath(canonicalPath: string, canonicalOutputDir: string | null): boolean {
  const normalized = canonicalPath.replace(/\\/g, '/').toLowerCase();
  // Explicitly block execution.db / runs.db and SQLite WAL/SHM sidecars anywhere
  if (
    normalized.endsWith('/.multi-claude/execution.db') ||
    normalized.endsWith('/.multi-claude/execution.db-wal') ||
    normalized.endsWith('/.multi-claude/execution.db-shm') ||
    normalized.endsWith('/.multi-claude/runs.db') ||
    normalized.endsWith('/.multi-claude/runs.db-wal') ||
    normalized.endsWith('/.multi-claude/runs.db-shm')
  ) {
    return true;
  }
  // If path is inside a `.multi-claude/` control directory (e.g., parent `.multi-claude/`),
  // only allow the worker's own `outputDir` or paths nested inside `worktreePath` (checked separately)
  if (normalized.includes('/.multi-claude/')) {
    if (canonicalOutputDir && isWithinDirectory(canonicalPath, canonicalOutputDir)) {
      return false;
    }
    // Check if it's directly a `.multi-claude/<file>` control file (not under worktrees/<id>/)
    const idx = normalized.lastIndexOf('/.multi-claude/');
    const after = normalized.slice(idx + '/.multi-claude/'.length);
    if (!after.startsWith('worktrees/')) {
      return true;
    }
  }
  return false;
}

function recordDeniedToolCall(
  ctx: ToolPermissionContext,
  toolName: string,
  input: Record<string, unknown>,
  reason: string,
): void {
  const auditPath = ctx.auditLogPath ?? (ctx.outputDir ? join(ctx.outputDir, 'permission-audit.jsonl') : undefined);
  if (!auditPath) return;
  try {
    const entry = {
      timestamp: nowISO(),
      role: ctx.role,
      toolName,
      decision: 'deny',
      reason,
      inputKeys: Object.keys(input),
    };
    appendFileSync(auditPath, JSON.stringify(entry) + '\n', 'utf-8');
  } catch {
    // Audit write failure should never relax denial
  }
}

interface ShellToken {
  kind: 'word' | 'redir' | 'op';
  value: string;
  quotedStart: boolean;
  hasVarExpansion: boolean;
}

const SAFE_DEVICE_PATHS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr']);
const FORBIDDEN_ENV_VAR_RE =
  /^\$(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TMPDIR|TEMP|TMP|OLDPWD|WINDIR|SYSTEMROOT|PROGRAMDATA|XDG_[A-Z0-9_]*)\b|^\$\{(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TMPDIR|TEMP|TMP|OLDPWD|WINDIR|SYSTEMROOT|PROGRAMDATA|XDG_[A-Z0-9_]*)(?:[:\-+?=}%#]|\})/i;
const WINDOWS_ENV_VAR_RE =
  /%(?:USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|WINDIR|SYSTEMROOT|PROGRAMDATA)%/i;

function isAbsolutePathLike(candidate: string): boolean {
  if (!candidate) return false;
  if (candidate.startsWith('/') || candidate.startsWith('\\')) return true;
  if (/^[A-Za-z]:[/\\]/.test(candidate)) return true;
  return false;
}

function isAllowedWorkspacePath(
  ctx: ToolPermissionContext,
  candidate: string,
  canonicalOutputDir: string | null,
): { ok: true } | { ok: false; reason: string } {
  if (SAFE_DEVICE_PATHS.has(candidate)) return { ok: true };
  if (process.platform !== 'win32' && (/^[A-Za-z]:[/\\]/.test(candidate) || candidate.startsWith('\\'))) {
    return { ok: false, reason: `Path '${candidate}' escapes allowed worktree and output directory` };
  }
  const canonical = resolveCanonicalPath(candidate, ctx.worktreePath);
  if (!canonical) {
    return { ok: false, reason: `Could not safely resolve path '${candidate}'` };
  }
  if (isForbiddenControlStatePath(canonical, canonicalOutputDir)) {
    return { ok: false, reason: `Access to multi-claude control state '${candidate}' is prohibited` };
  }
  if (!isWithinDirectory(canonical, ctx.worktreePath) && !isWithinDirectory(canonical, ctx.outputDir)) {
    return { ok: false, reason: `Path '${candidate}' escapes allowed worktree and output directory` };
  }
  return { ok: true };
}

/**
 * Linear-time single-pass POSIX shell tokenizer for Bash policy checks.
 * Strips quotes and escapes while concatenating adjacent segments so obfuscations
 * like `/e"t"c/passwd` or `m'u'lti-claude` are evaluated in their unquoted form.
 * Rejects command/process substitutions, backticks, ANSI-C quoting (`$'...'`),
 * and indirect parameter expansions (`${!...}`).
 */
function tokenizeBashForPolicy(
  command: string,
): { ok: true; tokens: ShellToken[] } | { ok: false; reason: string } {
  // Remove POSIX line continuations (`\\\n`)
  const src = command.replace(/\\\r?\n/g, '');
  const tokens: ShellToken[] = [];
  let i = 0;

  while (i < src.length) {
    const ch = src[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }

    // Comment to end of line
    if (ch === '#') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }

    // Command separators
    if (ch === '\n' || ch === ';') {
      tokens.push({ kind: 'op', value: ';', quotedStart: false, hasVarExpansion: false });
      i++;
      continue;
    }
    if ((ch === '&' || ch === '|') && src[i + 1] === ch) {
      tokens.push({ kind: 'op', value: ch + ch, quotedStart: false, hasVarExpansion: false });
      i += 2;
      continue;
    }
    if (ch === '|') {
      tokens.push({ kind: 'op', value: '|', quotedStart: false, hasVarExpansion: false });
      i++;
      continue;
    }

    // Process substitution `<(...)` / `>(...)`
    if ((ch === '<' || ch === '>') && src[i + 1] === '(') {
      return { ok: false, reason: 'Process substitution in Bash commands is prohibited' };
    }

    // Redirection operators: optional single fd digit before `<` or `>`, plus `>`, `>>`, `>|`, `&>`, `&>>`, `<>`, `<`, `<<`, `<<<`, `>&`
    if (
      ch === '>' ||
      ch === '<' ||
      (ch === '&' && src[i + 1] === '>') ||
      ((ch === '1' || ch === '2') && (src[i + 1] === '>' || src[i + 1] === '<'))
    ) {
      let op = '';
      if (ch === '&' || ch === '1' || ch === '2') {
        op += ch;
        i++;
      }
      const r = src[i]!;
      op += r;
      i++;
      if (r === '>') {
        if (src[i] === '>' || src[i] === '|' || src[i] === '&') {
          op += src[i]!;
          i++;
        }
      } else if (r === '<') {
        if (src[i] === '>') {
          op += src[i]!;
          i++;
        } else if (src[i] === '<') {
          op += src[i]!;
          i++;
          if (src[i] === '<' || src[i] === '-') {
            op += src[i]!;
            i++;
          }
        }
      }
      tokens.push({ kind: 'redir', value: op, quotedStart: false, hasVarExpansion: false });
      continue;
    }

    if (ch === '&') {
      tokens.push({ kind: 'op', value: '&', quotedStart: false, hasVarExpansion: false });
      i++;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ kind: 'op', value: ch, quotedStart: false, hasVarExpansion: false });
      i++;
      continue;
    }

    // Word token (concatenating adjacent unquoted / single-quoted / double-quoted parts)
    let value = '';
    const quotedStart = ch === '"' || ch === "'";
    let hasVarExpansion = false;
    let quote: 'none' | 'single' | 'double' = 'none';

    while (i < src.length) {
      const c = src[i]!;
      if (quote === 'none') {
        if (
          c === ' ' ||
          c === '\t' ||
          c === '\r' ||
          c === '\n' ||
          c === ';' ||
          c === '|' ||
          c === '&' ||
          c === '<' ||
          c === '>' ||
          c === '(' ||
          c === ')'
        ) {
          break;
        }
        if (c === "'") {
          quote = 'single';
          i++;
          continue;
        }
        if (c === '"') {
          quote = 'double';
          i++;
          continue;
        }
        if (c === '`') {
          return { ok: false, reason: 'Backtick command substitution in Bash commands is prohibited' };
        }
        if (c === '$') {
          const next = src[i + 1];
          if (next === '(') {
            return { ok: false, reason: 'Command substitution $() in Bash commands is prohibited' };
          }
          if (next === "'" || next === '"') {
            return { ok: false, reason: 'ANSI-C / locale quoting in Bash commands is prohibited' };
          }
          if (next === '{' && src[i + 2] === '!') {
            return { ok: false, reason: 'Indirect variable expansion in Bash commands is prohibited' };
          }
          const slice = src.slice(i);
          if (FORBIDDEN_ENV_VAR_RE.test(slice)) {
            return { ok: false, reason: 'Host environment variable expansion outside the worktree is prohibited' };
          }
          hasVarExpansion = true;
        }
        if (c === '\\') {
          if (i + 1 < src.length) {
            value += src[i + 1]!;
            i += 2;
          } else {
            i++;
          }
          continue;
        }
        value += c;
        i++;
      } else if (quote === 'single') {
        if (c === "'") {
          quote = 'none';
          i++;
          continue;
        }
        value += c;
        i++;
      } else {
        if (c === '"') {
          quote = 'none';
          i++;
          continue;
        }
        if (c === '`') {
          return { ok: false, reason: 'Backtick command substitution in Bash commands is prohibited' };
        }
        if (c === '$') {
          const next = src[i + 1];
          if (next === '(') {
            return { ok: false, reason: 'Command substitution $() in Bash commands is prohibited' };
          }
          if (next === '{' && src[i + 2] === '!') {
            return { ok: false, reason: 'Indirect variable expansion in Bash commands is prohibited' };
          }
          const slice = src.slice(i);
          if (FORBIDDEN_ENV_VAR_RE.test(slice)) {
            return { ok: false, reason: 'Host environment variable expansion outside the worktree is prohibited' };
          }
          hasVarExpansion = true;
        }
        if (c === '\\') {
          const next = src[i + 1];
          if (next === '"' || next === '\\' || next === '$' || next === '`') {
            value += next;
            i += 2;
          } else {
            value += c;
            i++;
          }
          continue;
        }
        value += c;
        i++;
      }
    }

    if (quote !== 'none') {
      return { ok: false, reason: 'Unclosed quote in Bash command is prohibited' };
    }
    if (WINDOWS_ENV_VAR_RE.test(value)) {
      return { ok: false, reason: 'Host environment variable expansion outside the worktree is prohibited' };
    }
    tokens.push({ kind: 'word', value, quotedStart, hasVarExpansion });
  }

  return { ok: true, tokens };
}

function expandKnownVars(value: string, vars: Map<string, string>): string {
  if (!value.includes('$') || vars.size === 0) return value;
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, braced, bare) => {
    const name = braced ?? bare;
    return vars.has(name) ? vars.get(name)! : m;
  });
}

function extractEmbeddedAbsolutePaths(value: string): string[] {
  const hits: string[] = [];
  // Scan linearly for embedded quoted/delimited absolute Unix or Windows paths inside inline script strings.
  const unixRe = /(?:^|[\s"'=;|&><(])(\/[A-Za-z0-9._~:/\\-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = unixRe.exec(value)) !== null) {
    hits.push(m[1]!);
  }
  const winRe = /(?:^|[\s"'=;|&><(])([A-Za-z]:[/\\][^\s"'=;|&><)]*)/g;
  while ((m = winRe.exec(value)) !== null) {
    hits.push(m[1]!);
  }
  return hits;
}

/**
 * Evaluate a `Bash` command string against the worker command policy.
 */
function evaluateBashCommand(
  ctx: ToolPermissionContext,
  command: string,
): { allow: true } | { allow: false; reason: string } {
  const trimmed = command.trim();
  if (!trimmed) {
    return { allow: false, reason: 'Empty Bash command is not permitted' };
  }

  // Read-only Bash roles (verifiers, reviewers, sweepers, and read-only specialists)
  // may ONLY execute declared verification commands from the pre-launch allowlist.
  if (isReadOnlyBashRole(ctx.role)) {
    const allowed = (ctx.allowedVerificationCommands ?? []).map(c => c.trim()).filter(Boolean);
    if (allowed.includes(trimmed)) {
      return { allow: true };
    }
    return {
      allow: false,
      reason: `Role '${ctx.role}' may only run declared verification commands`,
    };
  }

  const parsed = tokenizeBashForPolicy(trimmed);
  if (!parsed.ok) {
    return { allow: false, reason: parsed.reason };
  }

  const canonicalOutputDir = resolveCanonicalPath(ctx.outputDir, ctx.outputDir);
  const vars = new Map<string, string>();
  const tokens = parsed.tokens;
  let atCommandStart = true;

  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx]!;
    if (tok.kind === 'op') {
      atCommandStart = true;
      continue;
    }

    if (tok.kind === 'redir') {
      const next = tokens[idx + 1];
      if (!next || next.kind !== 'word') {
        continue;
      }
      idx++;
      const expandedTarget = expandKnownVars(next.value, vars);
      if (tok.value.endsWith('&') && /^\d+$/.test(expandedTarget)) {
        continue; // fd duplication like 2>&1
      }
      if (next.value.startsWith('&') && /^&\d+$/.test(expandedTarget)) {
        continue;
      }
      if (expandedTarget === '/dev/null') continue;
      if (expandedTarget.includes('$') && next.hasVarExpansion) {
        return { allow: false, reason: `Dynamic variable redirection target '${next.value}' is prohibited` };
      }
      if (/^~[^/\\]*(?:[/\\]|$)/.test(expandedTarget) && !next.quotedStart) {
        return { allow: false, reason: `Shell redirection target '${expandedTarget}' escapes allowed workspace` };
      }
      if (/(?:^|[/\\])\.\.(?:[/\\]|$)/.test(expandedTarget)) {
        return { allow: false, reason: `Shell redirection target '${expandedTarget}' escapes allowed workspace` };
      }
      const check = isAllowedWorkspacePath(ctx, expandedTarget, canonicalOutputDir);
      if (!check.ok) {
        return { allow: false, reason: `Shell redirection target '${expandedTarget}' escapes allowed workspace` };
      }
      continue;
    }

    const rawVal = tok.value;
    const expanded = expandKnownVars(rawVal, vars);

    // Track simple shell variable assignments (`VAR=VALUE`) before commands so `x=/etc; cat $x/passwd` is caught.
    const assignMatch = expanded.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (assignMatch && atCommandStart) {
      vars.set(assignMatch[1]!, assignMatch[2]!);
    }

    // Block multi-claude CLI self-invocation even after quoting/escaping obfuscation,
    // while allowing legitimate file paths that merely live under `.multi-claude/worktrees/<id>/`.
    if (atCommandStart) {
      const baseCmd = expanded.replace(/^.*[/\\]/, '');
      if (/^multi-claude(?:\.(?:js|mjs|cjs|ts|exe|cmd|bat))?$/i.test(baseCmd)) {
        return { allow: false, reason: 'Invoking multi-claude CLI from a worker session is prohibited' };
      }
    } else if (/\bmulti-claude\b/i.test(expanded)) {
      const baseName = expanded.replace(/^.*[/\\]/, '');
      const isSafeWorktreePath =
        isAbsolutePathLike(expanded) &&
        isAllowedWorkspacePath(ctx, expanded, canonicalOutputDir).ok &&
        !/^multi-claude(?:\.(?:js|mjs|cjs|ts|exe|cmd|bat))?$/i.test(baseName);
      if (!isSafeWorktreePath) {
        return { allow: false, reason: 'Invoking multi-claude CLI from a worker session is prohibited' };
      }
    }

    // Block direct access to .multi-claude control DB or parent .multi-claude state
    if (
      /\.multi-claude[/\\](?:execution|runs)\.db/i.test(expanded) ||
      /(?:^|[/\\])\.\.[/\\]\.multi-claude(?:[/\\]|$)/i.test(expanded)
    ) {
      return { allow: false, reason: 'Access to parent .multi-claude control state is prohibited' };
    }

    // Block parent directory traversal segments (`..`)
    if (/(?:^|[/\\])\.\.(?:[/\\]|$)/.test(expanded)) {
      return { allow: false, reason: 'Parent-directory traversal (..) in Bash commands is prohibited' };
    }

    // Block unquoted tilde home-directory references (`~`, `~/`, `~user/`)
    if (!tok.quotedStart && /^~[^/\\]*(?:[/\\]|$)/.test(expanded)) {
      return { allow: false, reason: 'Access to host paths outside the worktree is prohibited' };
    }

    // Block `cd` / `pushd` leaving worktree/outputDir
    if (atCommandStart && (expanded === 'cd' || expanded === 'pushd')) {
      const next = tokens[idx + 1];
      if (next && next.kind === 'word') {
        const dest = expandKnownVars(next.value, vars);
        if (dest === '-' || (dest.startsWith('~') && !next.quotedStart)) {
          return { allow: false, reason: 'Changing directory outside the worktree is prohibited' };
        }
        const check = isAllowedWorkspacePath(ctx, dest, canonicalOutputDir);
        if (!check.ok) {
          return { allow: false, reason: 'Changing directory outside the worktree is prohibited' };
        }
      }
    }

    // Inspect direct path-like word values and RHS of `--flag=/abs/path` / `KEY=/abs/path`
    const eqIdx = expanded.indexOf('=');
    const candidates = [expanded];
    if (eqIdx > 0 && eqIdx < expanded.length - 1) {
      candidates.push(expanded.slice(eqIdx + 1));
    }

    for (const c of candidates) {
      if (isAbsolutePathLike(c)) {
        const check = isAllowedWorkspacePath(ctx, c, canonicalOutputDir);
        if (!check.ok) {
          return { allow: false, reason: `Access to host path '${c}' outside the worktree is prohibited` };
        }
      }
    }

    // Inspect embedded absolute paths inside inline scripts / compound strings (e.g. `node -e "fs.readFileSync('/etc/passwd')"`)
    if (expanded.includes('(') || expanded.includes("'") || expanded.includes('"') || expanded.includes(' ')) {
      for (const embedded of extractEmbeddedAbsolutePaths(expanded)) {
        const check = isAllowedWorkspacePath(ctx, embedded, canonicalOutputDir);
        if (!check.ok) {
          return { allow: false, reason: `Access to host path '${embedded}' outside the worktree is prohibited` };
        }
      }
      if (/(?:^|[\s"'=;|&><(])~(?:[/\\]|$)/.test(expanded)) {
        return { allow: false, reason: 'Access to host paths outside the worktree is prohibited' };
      }
    }

    // Move past leading env assignments; any regular word starts the command args.
    if (!assignMatch) {
      atCommandStart = false;
    }
  }

  return { allow: true };
}

/**
 * Programmatic SDK permission evaluator enforcing worktree/outputDir canonical path
 * containment, fail-closed tool allowlists, and Bash command policy.
 */
export function evaluateToolPermission(
  ctx: ToolPermissionContext,
  toolName: string,
  input: Record<string, unknown>,
): ToolPermissionDecision {
  const deny = (reason: string): ToolPermissionDecision => {
    recordDeniedToolCall(ctx, toolName, input, reason);
    return { allow: false, reason };
  };

  if (!ctx.allowedTools.includes(toolName)) {
    return deny(`Tool '${toolName}' is not allowed for role '${ctx.role}'`);
  }

  if (WRITE_TOOLS.has(toolName) && VERIFIER_ROLES.has(ctx.role)) {
    return deny(`Write tool '${toolName}' is forbidden for read-only role '${ctx.role}'`);
  }

  if (FILE_TOOLS.has(toolName)) {
    const canonicalOutputDir = resolveCanonicalPath(ctx.outputDir, ctx.outputDir);

    // Inspect path-like fields across Read/Write/Edit/Glob/Grep
    const pathCandidates: string[] = [];
    for (const key of ['file_path', 'path', 'notebook_path']) {
      const val = input[key];
      if (typeof val === 'string' && val.length > 0) {
        pathCandidates.push(val);
      }
    }

    // For Glob/Grep, also guard against `..` in glob patterns
    if ((toolName === 'Glob' || toolName === 'Grep') && typeof input.pattern === 'string') {
      if (/(?:^|[/\\])\.\.(?:[/\\]|$)/.test(input.pattern)) {
        return deny(`Traversal pattern '${input.pattern}' is not allowed in ${toolName}`);
      }
    }

    // Write/Edit/Read require an explicit path inside worktreePath or outputDir
    if ((toolName === 'Read' || toolName === 'Write' || toolName === 'Edit') && pathCandidates.length === 0) {
      return deny(`Tool '${toolName}' requires an explicit target path`);
    }

    for (const candidate of pathCandidates) {
      const canonical = resolveCanonicalPath(candidate, ctx.worktreePath);
      if (!canonical) {
        return deny(`Could not resolve path '${candidate}' safely`);
      }

      if (isForbiddenControlStatePath(canonical, canonicalOutputDir)) {
        return deny(`Access to multi-claude control file '${candidate}' is prohibited`);
      }

      const inWorktree = isWithinDirectory(canonical, ctx.worktreePath);
      const inOutput = isWithinDirectory(canonical, ctx.outputDir);
      if (!inWorktree && !inOutput) {
        return deny(`Path '${candidate}' resolves outside assigned worktree and output directory`);
      }
    }

    return { allow: true, updatedInput: input };
  }

  if (toolName === 'Bash') {
    const cmd = typeof input.command === 'string' ? input.command : '';
    const bashCheck = evaluateBashCommand(ctx, cmd);
    if (!bashCheck.allow) {
      return deny(bashCheck.reason);
    }
    return { allow: true, updatedInput: input };
  }

  // Unknown tools fail closed
  return deny(`Tool '${toolName}' is not permitted by worker security policy`);
}

/** Build the system prompt for a worker session */
function buildSystemPrompt(config: WorkerConfig): string {
  const outPath = config.outputDir.replace(/\\/g, '/');
  return `You are a multi-claude worker executing a build packet. Follow the packet instructions exactly.

RULES:
- Make ALL code changes inside your working directory
- Do NOT run any multi-claude commands
- Do NOT access files outside your working directory
- Stay within the allowed files listed in the packet
- Do NOT modify forbidden files listed in the packet

YOUR PACKET:
${config.packetMarkdown}

OUTPUT DIRECTORY: ${outPath}
Write all output files to this exact directory.

${WORKER_OUTPUT_INSTRUCTIONS.replace(/artifacts\.json/g, `${outPath}/artifacts.json`).replace(/writeback\.json/g, `${outPath}/writeback.json`).replace(/ERROR/g, `${outPath}/ERROR`)}`;
}

/** Hash a prompt for dedup/audit */
function hashPrompt(prompt: string): string {
  return createHash('sha256').update(prompt).digest('hex').slice(0, 16);
}

/** Classify the worker output into a stop reason */
function classifyOutput(outputDir: string): { stopReason: StopReason; error?: string } {
  const errorPath = join(outputDir, 'ERROR');
  const artifactsPath = join(outputDir, 'artifacts.json');
  const writebackPath = join(outputDir, 'writeback.json');

  if (existsSync(errorPath)) {
    return { stopReason: 'failed', error: readFileSync(errorPath, 'utf-8').trim() };
  }

  if (!existsSync(artifactsPath) || !existsSync(writebackPath)) {
    return { stopReason: 'malformed_output', error: 'Missing artifacts.json or writeback.json' };
  }

  // Validate JSON structure
  try {
    const artRaw = readFileSync(artifactsPath, 'utf-8');
    const wbRaw = readFileSync(writebackPath, 'utf-8');
    const artResult = validateArtifactManifest(artRaw);
    const wbResult = validateWriteback(wbRaw, true);

    if ('error' in artResult) {
      return { stopReason: 'malformed_output', error: `artifacts.json: ${artResult.error}` };
    }
    if ('error' in wbResult) {
      return { stopReason: 'malformed_output', error: `writeback.json: ${wbResult.error}` };
    }

    return { stopReason: 'completed' };
  } catch (err) {
    return { stopReason: 'malformed_output', error: `JSON parse error: ${err}` };
  }
}

/** Launch a real SDK worker session with AbortController-based cancellation and programmatic tool guard */
export function launchWorkerSession(config: WorkerConfig): WorkerSessionHandle {
  const abortController = new AbortController();
  let abortReason: 'timed_out' | 'stopped' | null = null;
  const tools = getToolProfile(config.role);
  const systemPrompt = buildSystemPrompt(config);
  const startedAt = nowISO();

  const permissionContext: ToolPermissionContext = {
    role: config.role,
    worktreePath: config.worktreePath,
    outputDir: config.outputDir,
    allowedTools: tools,
    allowedVerificationCommands: config.allowedVerificationCommands,
    auditLogPath: join(config.outputDir, 'permission-audit.jsonl'),
  };

  // Write prompt for audit
  writeFileSync(join(config.outputDir, 'prompt.md'), config.packetMarkdown, 'utf-8');
  writeFileSync(join(config.outputDir, 'system-prompt.md'), systemPrompt, 'utf-8');
  writeFileSync(join(config.outputDir, 'prompt-hash.txt'), hashPrompt(systemPrompt), 'utf-8');

  // Handoff Spine audit — record spine traceability when available
  if (config.handoffId) {
    writeFileSync(join(config.outputDir, 'handoff-spine.json'), JSON.stringify({
      handoffId: config.handoffId,
      renderEventId: config.renderEventId ?? null,
      renderedViaSpine: true,
    }), 'utf-8');
  }

  const triggerAbort = (reason: 'timed_out' | 'stopped'): void => {
    if (!abortReason) {
      abortReason = reason;
    }
    abortController.abort(reason);
  };

  const promise = (async (): Promise<WorkerSessionResult> => {
    const makeResult = (stopReason: StopReason, error?: string): WorkerSessionResult => ({
      packetId: config.packetId,
      worktreePath: config.worktreePath,
      branchName: `multi-claude/${config.packetId}`,
      outputDir: config.outputDir,
      stopReason,
      error,
      startedAt,
      completedAt: nowISO(),
      model: config.model,
      role: config.role,
      toolProfile: tools,
    });

    const resolveAbortOutcome = (): WorkerSessionResult => {
      const reason: StopReason = abortReason === 'timed_out' ? 'timed_out' : 'stopped';
      const message = reason === 'timed_out'
        ? `Session timed out after ${config.timeoutMs}ms`
        : 'Session stopped by operator';
      writeFileSync(join(config.outputDir, 'ERROR'), message, 'utf-8');
      return makeResult(reason, message);
    };

    // Hard timeout — external timer that aborts regardless of stream state
    const timeoutId = setTimeout(() => {
      triggerAbort('timed_out');
    }, config.timeoutMs);

    try {
      const queryFn = config.queryFn
        ?? (await import('@anthropic-ai/claude-agent-sdk')).query;

      let lastText = '';

      for await (const message of queryFn({
        prompt: `Execute the build packet. Work in ${config.worktreePath.replace(/\\/g, '/')} and follow all rules.`,
        options: {
          cwd: config.worktreePath,
          allowedTools: tools,
          model: config.model,
          systemPrompt,
          permissionMode: 'default',
          abortController,
          canUseTool: async (toolName: string, input: Record<string, unknown>) => {
            const decision = evaluateToolPermission(permissionContext, toolName, input);
            if (decision.allow) {
              return { behavior: 'allow' as const, updatedInput: decision.updatedInput };
            }
            return { behavior: 'deny' as const, message: decision.reason };
          },
          maxTurns: config.maxTurns,
          maxBudgetUsd: config.maxBudgetUsd,
        },
      })) {
        if (abortController.signal.aborted) {
          return resolveAbortOutcome();
        }

        if ('result' in message && typeof message.result === 'string') {
          lastText = message.result;
        }
      }

      if (abortController.signal.aborted) {
        return resolveAbortOutcome();
      }

      // Write session output
      writeFileSync(join(config.outputDir, 'output.log'), lastText, 'utf-8');

      // Classify output
      const { stopReason, error } = classifyOutput(config.outputDir);
      return makeResult(stopReason, error);
    } catch (err) {
      if (abortController.signal.aborted) {
        return resolveAbortOutcome();
      }

      const errorMsg = err instanceof Error ? err.message : String(err);
      writeFileSync(join(config.outputDir, 'ERROR'), errorMsg, 'utf-8');
      return makeResult('failed', errorMsg);
    } finally {
      clearTimeout(timeoutId);
    }
  })();

  return {
    packetId: config.packetId,
    abort: () => triggerAbort('stopped'),
    promise,
  };
}
