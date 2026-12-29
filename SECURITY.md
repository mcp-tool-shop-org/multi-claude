# Security Policy

## Supported Versions

| Version | Supported |
|---------|-----------|
| 1.0.x   | Yes       |

## Reporting a Vulnerability

Please report suspected security vulnerabilities privately via [GitHub Security Advisories](https://github.com/mcp-tool-shop-org/multi-claude/security/advisories/new) or email `64996768+mcp-tool-shop@users.noreply.github.com`.

Do not open public GitHub issues for undisclosed security vulnerabilities.

**Response timeline:**
- Acknowledgment: within 48 hours
- Assessment: within 7 days
- Fix (if confirmed): within 30 days

## Security Posture

Multi-Claude is a **local-only CLI tool** that orchestrates parallel Claude Code sessions on a single developer machine.

### What it touches
- **Local filesystem:** Reads and writes within the working directory and its `.multi-claude/` data folder
- **SQLite database:** Execution state stored in a local `.multi-claude/execution.db` file
- **Claude Code CLI:** Spawns `claude` subprocesses — inherits the user's existing Claude Code authentication
- **Local network (monitor only):** The Control Plane Monitor binds to `127.0.0.1` by default and requires a per-startup 256-bit bearer token (`Authorization: Bearer <token>`) on all `/api/*` routes

### What it does NOT touch
- No cloud APIs called directly (Claude API access is through Claude Code, not this tool)
- No telemetry, analytics, or phone-home behavior
- No credential storage — authentication is delegated to Claude Code, and the Control Plane Monitor session token lives only in memory (never written to disk or exposed over unauthenticated HTTP)
- No network egress beyond localhost (monitor server binds to `127.0.0.1` by default, restricts CORS to explicit loopback origins, and rejects foreign cross-origin requests)
- No access to files outside the working directory unless explicitly configured

### Permissions model
- **Control Plane Monitor:** Binds strictly to `127.0.0.1` by default (explicit `--host` warns on non-loopback), enforces a strict loopback CORS origin allowlist, verifies `Authorization: Bearer <token>` in constant time on all `/api/*` GET and POST routes, supports `--read-only` mode (opens SQLite read-only without migrations and rejects POST command routes with HTTP 403), validates bounded query limits, and sanitizes internal error responses.
- **Worker tool & path boundaries:** Unknown worker roles fail closed (no fallback to `builder`). Worker sessions do not run in `bypassPermissions` mode; instead, every tool call passes through a programmatic `canUseTool` permission guard that canonicalizes file paths with `realpathSync` (including symlinked ancestor resolution) to keep file tools inside the assigned worktree and worker `outputDir`, blocks access to `.multi-claude/execution.db` and parent control files, enforces a `Bash` command policy (blocking `multi-claude`, parent-directory escapes, host path references, and restricting verifier roles to pre-snapshotted declared verification commands), and logs denied tool calls to `permission-audit.jsonl`.
- **Verification & file scope enforcement:** Verification commands from `verification_profiles` are snapshotted before worker launch so workers cannot tamper with `execution.db`. Submission and verification reconcile actual Git worktree diffs (including staged, unstaged, untracked, and committed changes) against canonically normalized `allowed_files` and `forbidden_files` globs, and worktree Git commands use argument-array `execFile`/`execFileSync` with strict packet ID and path-containment validation (no shell interpolation).
- **Application-layer boundary note:** Application-layer `Bash` command filtering is defense-in-depth rather than an OS kernel/container sandbox. For untrusted repositories or strict process isolation, run `multi-claude` inside a container or isolated VM.
- **Operator actions:** Go through canonical law modules — no direct database mutations from the UI.
