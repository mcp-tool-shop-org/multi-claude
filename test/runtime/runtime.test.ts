import { describe, it, expect } from 'vitest';
import { getToolProfile, ROLE_TOOL_PROFILES } from '../../src/runtime/tool-profiles.js';
import {
  getActualDiff,
  getActualDiffAsync,
  isIgnoredBuildArtifact,
  parsePorcelainStatusZ,
  reconcileOutput,
  reconcileOutputAsync,
  validateBaseCommitRef,
} from '../../src/runtime/reconcile.js';
import { evaluateToolPermission } from '../../src/runtime/sdk-runtime.js';
import { minimatch } from '../../src/lib/glob.js';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execSync } from 'node:child_process';

describe('Tool Profiles', () => {
  it('builder has full tool access', () => {
    const tools = getToolProfile('builder');
    expect(tools).toContain('Read');
    expect(tools).toContain('Write');
    expect(tools).toContain('Edit');
    expect(tools).toContain('Bash');
  });

  it('verifier-checklist has no Write/Edit', () => {
    const tools = getToolProfile('verifier-checklist');
    expect(tools).toContain('Read');
    expect(tools).toContain('Bash');
    expect(tools).not.toContain('Write');
    expect(tools).not.toContain('Edit');
  });

  it('verifier-analysis has no Write/Edit', () => {
    const tools = getToolProfile('verifier-analysis');
    expect(tools).not.toContain('Write');
    expect(tools).not.toContain('Edit');
  });

  it('knowledge has no Bash', () => {
    const tools = getToolProfile('knowledge');
    expect(tools).toContain('Write');
    expect(tools).not.toContain('Bash');
  });

  it('docs has no Bash', () => {
    const tools = getToolProfile('docs');
    expect(tools).toContain('Write');
    expect(tools).not.toContain('Bash');
  });

  it('unknown role fails closed by throwing an error', () => {
    expect(() => getToolProfile('unknown-role')).toThrow(/Unknown worker role/);
  });

  it('all defined roles have tools', () => {
    for (const [role, profile] of Object.entries(ROLE_TOOL_PROFILES)) {
      expect(profile.tools.length).toBeGreaterThan(0);
      expect(profile.role).toBe(role);
    }
  });
});

describe('Diff Reconciliation', () => {
  const testDir = join(tmpdir(), `mc-reconcile-test-${Date.now()}`);
  const worktreePath = join(testDir, 'worktree');
  const outputDir = join(testDir, 'output');

  function setupGitWorktree() {
    mkdirSync(worktreePath, { recursive: true });
    mkdirSync(outputDir, { recursive: true });
    execSync('git init', { cwd: worktreePath, stdio: 'pipe' });
    execSync('git config user.email "test@test.com"', { cwd: worktreePath, stdio: 'pipe' });
    execSync('git config user.name "test"', { cwd: worktreePath, stdio: 'pipe' });
    writeFileSync(join(worktreePath, 'existing.ts'), 'export const x = 1;');
    execSync('git add -A && git commit -m "init"', { cwd: worktreePath, stdio: 'pipe' });
  }

  function teardown() {
    try { rmSync(testDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  it('passes when manifest matches actual diff', () => {
    setupGitWorktree();
    try {
      // Create a new file (untracked)
      writeFileSync(join(worktreePath, 'new-file.ts'), 'export const y = 2;');
      // Modify existing file
      writeFileSync(join(worktreePath, 'existing.ts'), 'export const x = 42;');

      // Write matching manifest
      writeFileSync(join(outputDir, 'artifacts.json'), JSON.stringify({
        files_created: ['new-file.ts'],
        files_modified: ['existing.ts'],
        files_deleted: [],
        test_files: [],
      }));

      const result = reconcileOutput(worktreePath, outputDir, [], []);
      expect(result.pass).toBe(true);
      expect(result.errors).toHaveLength(0);
    } finally {
      teardown();
    }
  });

  it('fails when undeclared files are changed', () => {
    setupGitWorktree();
    try {
      writeFileSync(join(worktreePath, 'new-file.ts'), 'export const y = 2;');
      writeFileSync(join(worktreePath, 'sneaky.ts'), 'export const z = 3;');

      // Only declare one of two new files
      writeFileSync(join(outputDir, 'artifacts.json'), JSON.stringify({
        files_created: ['new-file.ts'],
        files_modified: [],
        files_deleted: [],
        test_files: [],
      }));

      const result = reconcileOutput(worktreePath, outputDir, [], []);
      expect(result.pass).toBe(false);
      expect(result.undeclaredFiles).toContain('sneaky.ts');
    } finally {
      teardown();
    }
  });

  it('fails when forbidden files are touched', () => {
    setupGitWorktree();
    try {
      writeFileSync(join(worktreePath, 'forbidden.ts'), 'bad');

      writeFileSync(join(outputDir, 'artifacts.json'), JSON.stringify({
        files_created: ['forbidden.ts'],
        files_modified: [],
        files_deleted: [],
        test_files: [],
      }));

      const result = reconcileOutput(worktreePath, outputDir, [], ['forbidden.ts']);
      expect(result.pass).toBe(false);
      expect(result.errors.some(e => e.includes('Forbidden'))).toBe(true);
    } finally {
      teardown();
    }
  });

  it('returns error when no artifacts.json exists', () => {
    mkdirSync(outputDir, { recursive: true });
    try {
      const result = reconcileOutput('/tmp/nonexistent', outputDir, [], []);
      expect(result.pass).toBe(false);
      expect(result.errors[0]).toContain('No artifacts.json');
    } finally {
      teardown();
    }
  });

  it('blocks files outside allowed scope (including out-of-scope test files)', () => {
    setupGitWorktree();
    try {
      writeFileSync(join(worktreePath, 'outside.ts'), 'out of scope');
      writeFileSync(join(worktreePath, 'sneaky.test.ts'), 'out of scope test');

      writeFileSync(join(outputDir, 'artifacts.json'), JSON.stringify({
        files_created: ['outside.ts', 'sneaky.test.ts'],
        files_modified: [],
        files_deleted: [],
        test_files: ['sneaky.test.ts'],
      }));

      const result = reconcileOutput(worktreePath, outputDir, ['src/allowed.ts'], []);
      expect(result.pass).toBe(false);
      expect(result.errors.some(e => e.includes('outside.ts') && e.includes('outside allowed scope'))).toBe(true);
      expect(result.errors.some(e => e.includes('sneaky.test.ts') && e.includes('outside allowed scope'))).toBe(true);
    } finally {
      teardown();
    }
  });

  it('catches hidden committed changes against baseCommit via reconcileOutputAsync', async () => {
    setupGitWorktree();
    try {
      const baseCommit = execSync('git rev-parse HEAD', { cwd: worktreePath, encoding: 'utf-8' }).trim();
      writeFileSync(join(worktreePath, 'hidden-secret.ts'), 'secret edit');
      execSync('git add hidden-secret.ts && git commit -m "hide edit"', { cwd: worktreePath, stdio: 'pipe' });

      writeFileSync(join(outputDir, 'artifacts.json'), JSON.stringify({
        files_created: [],
        files_modified: [],
        files_deleted: [],
        test_files: [],
      }));

      const result = await reconcileOutputAsync(worktreePath, outputDir, ['src/**'], ['hidden-secret.ts'], baseCommit);
      expect(result.pass).toBe(false);
      expect(result.undeclaredFiles).toContain('hidden-secret.ts');
      expect(result.errors.some(e => e.includes('Forbidden file touched: hidden-secret.ts'))).toBe(true);
    } finally {
      teardown();
    }
  });

  it('parsePorcelainStatusZ handles created, modified, staged, deleted, and renamed files', () => {
    const raw = '?? new.ts\0 M mod.ts\0A  added.ts\0 D gone.ts\0R  dest.ts\0src.ts\0';
    const diff = parsePorcelainStatusZ(raw);
    expect(diff.created).toEqual(expect.arrayContaining(['new.ts', 'added.ts', 'dest.ts']));
    expect(diff.modified).toContain('mod.ts');
    expect(diff.deleted).toEqual(expect.arrayContaining(['gone.ts', 'src.ts']));
  });

  it('rejects Git option injection and invalid baseCommit refs (161e35a7)', async () => {
    for (const bad of ['', '--output=/tmp/pwned', '-p', '--stat', 'HEAD..main', 'abc def', 'abc\0def']) {
      expect(() => validateBaseCommitRef(bad)).toThrow(/Invalid base commit reference/);
    }
    expect(() => validateBaseCommitRef('HEAD')).not.toThrow();
    expect(() => validateBaseCommitRef('abc1234')).not.toThrow();
    expect(() => validateBaseCommitRef('refs/heads/main')).not.toThrow();

    setupGitWorktree();
    try {
      expect(() => getActualDiff(worktreePath, '--output=/tmp/pwned')).toThrow(/Invalid base commit reference/);
      await expect(getActualDiffAsync(worktreePath, '-p')).rejects.toThrow(/Invalid base commit reference/);

      writeFileSync(join(outputDir, 'artifacts.json'), JSON.stringify({
        files_created: [],
        files_modified: [],
        files_deleted: [],
        test_files: [],
      }));
      const res = await reconcileOutputAsync(worktreePath, outputDir, [], [], '--output=/tmp/pwned');
      expect(res.pass).toBe(false);
      expect(res.errors[0]).toContain('Invalid base commit reference');
    } finally {
      teardown();
    }
  });

  it('fails closed on nonexistent worktree or broken git diff instead of returning empty diffs (cb837208)', async () => {
    mkdirSync(outputDir, { recursive: true });
    try {
      writeFileSync(join(outputDir, 'artifacts.json'), JSON.stringify({
        files_created: [],
        files_modified: [],
        files_deleted: [],
        test_files: [],
      }));

      const missingPath = join(testDir, 'does-not-exist');
      expect(() => getActualDiff(missingPath)).toThrow(/git status failed/);
      await expect(getActualDiffAsync(missingPath)).rejects.toThrow(/git status failed/);

      const syncRes = reconcileOutput(missingPath, outputDir, [], []);
      expect(syncRes.pass).toBe(false);
      expect(syncRes.errors[0]).toContain('git status failed');

      const asyncRes = await reconcileOutputAsync(missingPath, outputDir, [], []);
      expect(asyncRes.pass).toBe(false);
      expect(asyncRes.errors[0]).toContain('git status failed');
    } finally {
      teardown();
    }
  });

  it('fails closed on unknown baseCommit ref in a real git repo', async () => {
    setupGitWorktree();
    try {
      writeFileSync(join(outputDir, 'artifacts.json'), JSON.stringify({
        files_created: [],
        files_modified: [],
        files_deleted: [],
        test_files: [],
      }));
      const res = await reconcileOutputAsync(worktreePath, outputDir, [], [], '0000000000000000000000000000000000000000');
      expect(res.pass).toBe(false);
      expect(res.errors[0]).toContain('git diff failed');
    } finally {
      teardown();
    }
  });

  it('uses anchored build-artifact exclusions so source paths like src/target/auth.ts cannot bypass scope checks', () => {
    expect(isIgnoredBuildArtifact('dist/index.js')).toBe(true);
    expect(isIgnoredBuildArtifact('target/debug/app')).toBe(true);
    expect(isIgnoredBuildArtifact('.multi-claude/execution.db')).toBe(true);
    expect(isIgnoredBuildArtifact('node_modules/pkg/index.js')).toBe(true);
    expect(isIgnoredBuildArtifact('packages/a/node_modules/pkg/index.js')).toBe(true);
    expect(isIgnoredBuildArtifact('pnpm-lock.yaml')).toBe(true);
    expect(isIgnoredBuildArtifact('sub/Cargo.lock')).toBe(true);
    expect(isIgnoredBuildArtifact('tsconfig.tsbuildinfo')).toBe(true);

    // Must NOT ignore source files containing those substrings
    expect(isIgnoredBuildArtifact('src/target/auth.ts')).toBe(false);
    expect(isIgnoredBuildArtifact('src/redist/index.ts')).toBe(false);
    expect(isIgnoredBuildArtifact('src/Cargo.lock.ts')).toBe(false);
    expect(isIgnoredBuildArtifact('src/my-node_modules/a.ts')).toBe(false);

    setupGitWorktree();
    try {
      mkdirSync(join(worktreePath, 'src', 'target'), { recursive: true });
      mkdirSync(join(worktreePath, 'src', 'redist'), { recursive: true });
      writeFileSync(join(worktreePath, 'src', 'target', 'auth.ts'), 'export const auth = true;');
      writeFileSync(join(worktreePath, 'src', 'redist', 'index.ts'), 'export const redist = true;');
      writeFileSync(join(outputDir, 'artifacts.json'), JSON.stringify({
        files_created: [],
        files_modified: [],
        files_deleted: [],
        test_files: [],
      }));

      const res = reconcileOutput(worktreePath, outputDir, ['src/allowed/**'], []);
      expect(res.pass).toBe(false);
      expect(res.undeclaredFiles).toContain('src/target/auth.ts');
      expect(res.undeclaredFiles).toContain('src/redist/index.ts');
    } finally {
      teardown();
    }
  });
});

describe('Glob Path Normalization Security', () => {
  it('blocks traversal escapes and absolute paths', () => {
    expect(minimatch('src/../.env', 'src/**')).toBe(false);
    expect(minimatch('src/a/../../.env', 'src/**')).toBe(false);
    expect(minimatch('../.env', '**')).toBe(false);
    expect(minimatch('/etc/passwd', '**')).toBe(false);
    expect(minimatch('C:/Windows/System32/cmd.exe', '**')).toBe(false);
  });

  it('canonicalizes ./ and nested segments when matching forbidden and allowed patterns', () => {
    expect(minimatch('./src/auth/secrets.ts', 'src/auth/secrets.ts')).toBe(true);
    expect(minimatch('src/sub/../auth/secrets.ts', 'src/auth/secrets.ts')).toBe(true);
    expect(minimatch('src/a/b/c.ts', 'src/**/*.ts')).toBe(true);
    expect(minimatch('src/c.ts', 'src/**/*.ts')).toBe(true);
  });
});

describe('SDK Worker Tool Permission Guard', () => {
  const baseDir = join(tmpdir(), `mc-perm-test-${Date.now()}`);
  const repoDir = join(baseDir, 'repo');
  const worktreeDir = join(repoDir, '.multi-claude', 'worktrees', 'pkt-1');
  const outputDir = join(repoDir, '.multi-claude', 'workers', 'pkt-1');

  function setupDirs() {
    mkdirSync(worktreeDir, { recursive: true });
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(join(repoDir, '.multi-claude', 'execution.db'), 'sqlite');
    writeFileSync(join(worktreeDir, 'index.ts'), 'export const a = 1;');
  }

  function cleanupDirs() {
    try { rmSync(baseDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  it('allows file tools inside worktree and outputDir, denies escapes and execution.db, and writes audit log', () => {
    setupDirs();
    try {
      const ctx = {
        role: 'builder',
        worktreePath: worktreeDir,
        outputDir,
        allowedTools: getToolProfile('builder'),
        auditLogPath: join(outputDir, 'permission-audit.jsonl'),
      };

      expect(evaluateToolPermission(ctx, 'Read', { file_path: join(worktreeDir, 'index.ts') }).allow).toBe(true);
      expect(evaluateToolPermission(ctx, 'Write', { file_path: join(outputDir, 'artifacts.json') }).allow).toBe(true);

      const dbDeny = evaluateToolPermission(ctx, 'Read', { file_path: '../../execution.db' });
      expect(dbDeny.allow).toBe(false);

      const escapeDeny = evaluateToolPermission(ctx, 'Write', { file_path: join(baseDir, 'outside.txt') });
      expect(escapeDeny.allow).toBe(false);

      expect(existsSync(ctx.auditLogPath)).toBe(true);
      const lines = readFileSync(ctx.auditLogPath, 'utf-8').trim().split('\n');
      expect(lines.length).toBe(2);
    } finally {
      cleanupDirs();
    }
  });

  it('enforces Bash command policy for builders and strict allowlist for verifiers', () => {
    setupDirs();
    try {
      const builderCtx = {
        role: 'builder',
        worktreePath: worktreeDir,
        outputDir,
        allowedTools: getToolProfile('builder'),
      };

      expect(evaluateToolPermission(builderCtx, 'Bash', { command: 'npm test' }).allow).toBe(true);
      expect(evaluateToolPermission(builderCtx, 'Bash', { command: 'multi-claude approve --scope-id x' }).allow).toBe(false);
      expect(evaluateToolPermission(builderCtx, 'Bash', { command: 'cat ../../execution.db' }).allow).toBe(false);
      expect(evaluateToolPermission(builderCtx, 'Bash', { command: 'cat ~/.ssh/id_rsa' }).allow).toBe(false);

      const verifierCtx = {
        role: 'verifier-checklist',
        worktreePath: worktreeDir,
        outputDir,
        allowedTools: getToolProfile('verifier-checklist'),
        allowedVerificationCommands: ['npm run typecheck', 'npm test'],
      };

      expect(evaluateToolPermission(verifierCtx, 'Bash', { command: 'npm run typecheck' }).allow).toBe(true);
      expect(evaluateToolPermission(verifierCtx, 'Bash', { command: 'rm -rf .' }).allow).toBe(false);
      expect(evaluateToolPermission(verifierCtx, 'Write', { file_path: join(worktreeDir, 'index.ts') }).allow).toBe(false);
    } finally {
      cleanupDirs();
    }
  });

  it('90a3bd2d: blocks noclobber redirection, non-listed Unix/Windows paths, quoting, escapes, and shell expansion bypasses', () => {
    setupDirs();
    try {
      const builderCtx = {
        role: 'builder',
        worktreePath: worktreeDir,
        outputDir,
        allowedTools: getToolProfile('builder'),
      };

      const blocked = [
        // Noclobber and alternate redirections
        'echo pwn >| /tmp/escape.txt',
        'echo pwn >|/etc/cron.d/pwn',
        'echo pwn 1>| /tmp/escape.txt',
        'echo pwn &> /tmp/escape.txt',
        'echo pwn <> /tmp/escape.txt',
        'cat < /tmp/secret.txt',
        // Non-listed Unix and Windows absolute path prefixes
        'cat /tmp/secret',
        'cat /opt/secrets/token',
        'cat /usr/local/etc/secret',
        'cat /mnt/c/Windows/win.ini',
        'cat /Volumes/Backup/secret',
        'type D:/Secrets/key.pem',
        'cat \\\\server\\share\\secret.txt',
        'cat "\\\\server\\share\\secret.txt"',
        'cat //server/share/secret.txt',
        // Quoting & escaping obfuscations
        'cat /e"t"c/passwd',
        "cat '/et'c/pa\\sswd",
        'm"u"lti-claude approve --scope-id x',
        '\\multi-claude status',
        'echo x >| "/tmp/escape.txt"',
        // Shell expansion & substitution bypasses
        'cat $(echo /etc/passwd)',
        'cat `echo /etc/passwd`',
        "cat $'\\x2fetc\\x2fpasswd'",
        'x=/etc; cat $x/passwd',
        'cat $HOME/.ssh/id_rsa',
        'cat ${TMPDIR}/secret',
        'cat ~root/.bashrc',
        'echo hi > $OUTFILE',
        'cd /tmp && ls',
        'cd .. && cat package.json',
        'node -e "require(\'fs\').readFileSync(\'/etc/passwd\')"',
        'cat <(cat /etc/passwd)',
      ];

      for (const cmd of blocked) {
        const res = evaluateToolPermission(builderCtx, 'Bash', { command: cmd });
        expect(res.allow, `Expected Bash bypass to be blocked: ${cmd}`).toBe(false);
      }

      // Legitimate in-worktree commands remain allowed
      const allowed = [
        'npm test',
        'npm run typecheck && npm run build',
        'echo ok > /dev/null',
        'echo ok 2>&1',
        'echo ok >| result.txt',
        'git commit -m "fix: harden bash guard"',
        `cat "${join(worktreeDir, 'index.ts')}"`,
      ];
      for (const cmd of allowed) {
        const res = evaluateToolPermission(builderCtx, 'Bash', { command: cmd });
        expect(res.allow, `Expected safe Bash command to be allowed: ${cmd}`).toBe(true);
      }
    } finally {
      cleanupDirs();
    }
  });

  it('4f97ee3f: enforces allowedVerificationCommands across all read-only Bash roles (core and Role-OS specialists)', () => {
    setupDirs();
    try {
      const readOnlyBashRoles = [
        'verifier',
        'verifier-checklist',
        'verifier-analysis',
        'reviewer',
        'sweep',
        'Critic Reviewer',
      ];
      for (const role of readOnlyBashRoles) {
        const ctx = {
          role,
          worktreePath: worktreeDir,
          outputDir,
          allowedTools: getToolProfile(role),
          allowedVerificationCommands: ['npm run typecheck', 'npm test'],
        };
        expect(
          evaluateToolPermission(ctx, 'Bash', { command: 'npm run typecheck' }).allow,
          `Expected allowlisted command permitted for read-only role ${role}`,
        ).toBe(true);
        const denied = evaluateToolPermission(ctx, 'Bash', { command: 'git status' });
        expect(
          denied.allow,
          `Expected non-allowlisted command blocked for read-only role ${role}`,
        ).toBe(false);
        if (!denied.allow) {
          expect(denied.reason).toContain('may only run declared verification commands');
        }
      }

      // Read-write builder role is not restricted to allowedVerificationCommands
      const builderCtx = {
        role: 'builder',
        worktreePath: worktreeDir,
        outputDir,
        allowedTools: getToolProfile('builder'),
        allowedVerificationCommands: ['npm run typecheck'],
      };
      expect(evaluateToolPermission(builderCtx, 'Bash', { command: 'git status' }).allow).toBe(true);
    } finally {
      cleanupDirs();
    }
  });
});
