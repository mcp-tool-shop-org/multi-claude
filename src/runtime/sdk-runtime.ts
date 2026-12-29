import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import type { WorkerConfig, WorkerSessionResult, WorkerSessionHandle, StopReason } from './types.js';
import { getToolProfile } from './tool-profiles.js';
import { WORKER_OUTPUT_INSTRUCTIONS, validateArtifactManifest, validateWriteback } from '../schema/submission.js';
import { nowISO } from '../lib/ids.js';

const FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'Glob', 'Grep']);
const WRITE_TOOLS = new Set(['Write', 'Edit']);
const VERIFIER_ROLES = new Set(['verifier-checklist', 'verifier-analysis']);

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
 * ancestor via realpathSync so symlink escapes are caught even for not-yet-created files.
 */
function resolveCanonicalPath(targetPath: string, baseDir: string): string | null {
  if (!targetPath || targetPath.includes('\0')) return null;
  const absolute = resolve(baseDir, targetPath);

  // Walk upward until we find an existing ancestor to resolve symlinks cleanly
  const tail: string[] = [];
  let current = absolute;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) {
      return absolute;
    }
    tail.unshift(current.slice(parent.length).replace(/^[/\\]+/, ''));
    current = parent;
  }

  try {
    const realAncestor = realpathSync(current);
    return tail.length > 0 ? resolve(realAncestor, ...tail) : realAncestor;
  } catch {
    return null;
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

  // Verifier roles may ONLY execute declared verification commands from the pre-launch allowlist
  if (VERIFIER_ROLES.has(ctx.role)) {
    const allowed = (ctx.allowedVerificationCommands ?? []).map(c => c.trim()).filter(Boolean);
    if (allowed.includes(trimmed)) {
      return { allow: true };
    }
    return {
      allow: false,
      reason: `Role '${ctx.role}' may only run declared verification commands`,
    };
  }

  // Block multi-claude CLI self-invocation
  if (/\bmulti-claude\b/i.test(trimmed)) {
    return { allow: false, reason: 'Invoking multi-claude CLI from a worker session is prohibited' };
  }

  // Block direct access to .multi-claude control DB or parent .multi-claude state
  if (
    /\.multi-claude[/\\](?:execution|runs)\.db/i.test(trimmed) ||
    /(?:^|[\s"'=;|&><])\.\.[/\\]\.multi-claude\b/i.test(trimmed) ||
    /\.\.[/\\]\.\.[/\\]/i.test(trimmed)
  ) {
    return { allow: false, reason: 'Access to parent .multi-claude control state is prohibited' };
  }

  // Block parent directory traversal segments in shell arguments/redirections
  if (/(?:^|[\s"'=;|&><])\.\.(?:[/\\]|$)/i.test(trimmed)) {
    return { allow: false, reason: 'Parent-directory traversal (..) in Bash commands is prohibited' };
  }

  // Block common host-credential / home-directory escapes
  if (
    /(?:^|[\s"'=;|&><])~(?:[/\\]|$)/.test(trimmed) ||
    /\$HOME\b|\$\{HOME\}|%USERPROFILE%|%APPDATA%/i.test(trimmed) ||
    /(?:^|[\s"'=;|&><])\/(?:etc|root|home|Users|var|proc|sys)(?:\/|$)/i.test(trimmed) ||
    /(?:^|[\s"'=;|&><])[A-Za-z]:[/\\](?:Users|Windows|ProgramData)\b/i.test(trimmed)
  ) {
    return { allow: false, reason: 'Access to host paths outside the worktree is prohibited' };
  }

  // Block output redirections targeting absolute paths outside worktree/outputDir
  const redirRegex = />{1,2}\s*(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/g;
  let match: RegExpExecArray | null;
  while ((match = redirRegex.exec(trimmed)) !== null) {
    const target = match[1] ?? match[2] ?? match[3];
    if (!target || target === '/dev/null' || target.startsWith('&')) continue;
    const canonical = resolveCanonicalPath(target, ctx.worktreePath);
    if (
      !canonical ||
      isForbiddenControlStatePath(canonical, resolveCanonicalPath(ctx.outputDir, ctx.outputDir)) ||
      (!isWithinDirectory(canonical, ctx.worktreePath) && !isWithinDirectory(canonical, ctx.outputDir))
    ) {
      return { allow: false, reason: `Shell redirection target '${target}' escapes allowed workspace` };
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
