/**
 * Canonical Role Registry — single source of truth across:
 *   1. SQLite packets.role CHECK constraint (src/db/schema.sql)
 *   2. Runtime tool sandboxing (src/runtime/tool-profiles.ts)
 *   3. Hook policy action roles (src/hooks/policy.ts)
 *   4. Model routing (src/types/statuses.ts)
 *   5. Handoff Spine lane routing (src/commands/auto.ts & execution-to-handoff.ts)
 *   6. Role-OS 65 specialist roles (display names and kebab-case slugs)
 */

export type HandoffLaneName = 'worker' | 'reviewer' | 'approver';

export type CoreExecutionRole =
  | 'architect'
  | 'builder'
  | 'verifier'
  | 'verifier-checklist'
  | 'verifier-analysis'
  | 'integrator'
  | 'coordinator'
  | 'knowledge'
  | 'docs'
  | 'sweep'
  | 'reviewer'
  | 'approver';

export interface RoleDefinition {
  role: string;
  canonicalRole: CoreExecutionRole;
  lane: HandoffLaneName;
  model: string;
  tools: readonly string[];
  description: string;
}

export const CORE_ROLE_DEFINITIONS: Readonly<Record<CoreExecutionRole, RoleDefinition>> = {
  architect: {
    role: 'architect',
    canonicalRole: 'architect',
    lane: 'worker',
    model: 'claude-opus-4-6',
    tools: ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep'],
    description: 'Full access for architecture/contract work',
  },
  builder: {
    role: 'builder',
    canonicalRole: 'builder',
    lane: 'worker',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep'],
    description: 'Full access for implementation within allowed scope',
  },
  verifier: {
    role: 'verifier',
    canonicalRole: 'verifier',
    lane: 'reviewer',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Bash', 'Glob', 'Grep'],
    description: 'Read-only + Bash for packet verification. No Write/Edit.',
  },
  'verifier-checklist': {
    role: 'verifier-checklist',
    canonicalRole: 'verifier-checklist',
    lane: 'reviewer',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Bash', 'Glob', 'Grep'],
    description: 'Read-only + Bash for running verification commands. No Write/Edit.',
  },
  'verifier-analysis': {
    role: 'verifier-analysis',
    canonicalRole: 'verifier-analysis',
    lane: 'reviewer',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Bash', 'Glob', 'Grep'],
    description: 'Read-only + Bash for failure analysis. No Write/Edit.',
  },
  integrator: {
    role: 'integrator',
    canonicalRole: 'integrator',
    lane: 'worker',
    model: 'claude-opus-4-6',
    tools: ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep'],
    description: 'Full access for seam resolution and integration',
  },
  coordinator: {
    role: 'coordinator',
    canonicalRole: 'coordinator',
    lane: 'approver',
    model: 'claude-opus-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash', 'Write'],
    description: 'Orchestration, wave planning, and gate coordination. No Edit.',
  },
  knowledge: {
    role: 'knowledge',
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Write', 'Edit', 'Glob', 'Grep'],
    description: 'Read + Write for notes/docs. No Bash.',
  },
  docs: {
    role: 'docs',
    canonicalRole: 'docs',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Write', 'Edit', 'Glob', 'Grep'],
    description: 'Read + Write for documentation. No Bash.',
  },
  sweep: {
    role: 'sweep',
    canonicalRole: 'sweep',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep', 'Bash'],
    description: 'Read-only + Bash for hygiene and sweep checks. No Write/Edit.',
  },
  reviewer: {
    role: 'reviewer',
    canonicalRole: 'reviewer',
    lane: 'reviewer',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Bash', 'Glob', 'Grep'],
    description: 'Read-only + Bash for review lane verification. No Write/Edit.',
  },
  approver: {
    role: 'approver',
    canonicalRole: 'approver',
    lane: 'approver',
    model: 'claude-opus-4-6',
    tools: ['Read', 'Glob', 'Grep'],
    description: 'Read-only approval lane gatekeeper. No Write/Edit/Bash.',
  },
};

export const ROLE_OS_SPECIALIST_DEFINITIONS: Readonly<Record<string, RoleDefinition>> = {
  "Orchestrator": {
    role: "Orchestrator",
    canonicalRole: 'coordinator',
    lane: 'approver',
    model: 'claude-opus-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash', 'Write', 'Edit'],
    description: "Role-OS specialist (Orchestrator -> coordinator/approver)",
  },
  "Product Strategist": {
    role: "Product Strategist",
    canonicalRole: 'docs',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep', 'Write'],
    description: "Role-OS specialist (Product Strategist -> docs/worker)",
  },
  "Critic Reviewer": {
    role: "Critic Reviewer",
    canonicalRole: 'verifier-analysis',
    lane: 'reviewer',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash'],
    description: "Role-OS specialist (Critic Reviewer -> verifier-analysis/reviewer)",
  },
  "UI Designer": {
    role: "UI Designer",
    canonicalRole: 'builder',
    lane: 'worker',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Write', 'Edit'],
    description: "Role-OS specialist (UI Designer -> builder/worker)",
  },
  "Brand Guardian": {
    role: "Brand Guardian",
    canonicalRole: 'reviewer',
    lane: 'reviewer',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (Brand Guardian -> reviewer/reviewer)",
  },
  "Backend Engineer": {
    role: "Backend Engineer",
    canonicalRole: 'builder',
    lane: 'worker',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash', 'Write', 'Edit'],
    description: "Role-OS specialist (Backend Engineer -> builder/worker)",
  },
  "Frontend Developer": {
    role: "Frontend Developer",
    canonicalRole: 'builder',
    lane: 'worker',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash', 'Write', 'Edit'],
    description: "Role-OS specialist (Frontend Developer -> builder/worker)",
  },
  "Test Engineer": {
    role: "Test Engineer",
    canonicalRole: 'builder',
    lane: 'worker',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash', 'Write', 'Edit'],
    description: "Role-OS specialist (Test Engineer -> builder/worker)",
  },
  "Performance Engineer": {
    role: "Performance Engineer",
    canonicalRole: 'builder',
    lane: 'worker',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash', 'Write', 'Edit'],
    description: "Role-OS specialist (Performance Engineer -> builder/worker)",
  },
  "Refactor Engineer": {
    role: "Refactor Engineer",
    canonicalRole: 'builder',
    lane: 'worker',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash', 'Write', 'Edit'],
    description: "Role-OS specialist (Refactor Engineer -> builder/worker)",
  },
  "Security Reviewer": {
    role: "Security Reviewer",
    canonicalRole: 'verifier-analysis',
    lane: 'reviewer',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash'],
    description: "Role-OS specialist (Security Reviewer -> verifier-analysis/reviewer)",
  },
  "Dependency Auditor": {
    role: "Dependency Auditor",
    canonicalRole: 'verifier-analysis',
    lane: 'reviewer',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash'],
    description: "Role-OS specialist (Dependency Auditor -> verifier-analysis/reviewer)",
  },
  "Red-Teamer": {
    role: "Red-Teamer",
    canonicalRole: 'verifier-analysis',
    lane: 'reviewer',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash'],
    description: "Role-OS specialist (Red-Teamer -> verifier-analysis/reviewer)",
  },
  "Caption Auditor": {
    role: "Caption Auditor",
    canonicalRole: 'verifier-analysis',
    lane: 'reviewer',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash'],
    description: "Role-OS specialist (Caption Auditor -> verifier-analysis/reviewer)",
  },
  "Monster Taxonomy Verifier": {
    role: "Monster Taxonomy Verifier",
    canonicalRole: 'reviewer',
    lane: 'reviewer',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (Monster Taxonomy Verifier -> reviewer/reviewer)",
  },
  "Repo Researcher": {
    role: "Repo Researcher",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep', 'Bash'],
    description: "Role-OS specialist (Repo Researcher -> knowledge/worker)",
  },
  "Repo Translator": {
    role: "Repo Translator",
    canonicalRole: 'docs',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep', 'Write', 'Edit'],
    description: "Role-OS specialist (Repo Translator -> docs/worker)",
  },
  "Docs Architect": {
    role: "Docs Architect",
    canonicalRole: 'docs',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep', 'Write', 'Edit'],
    description: "Role-OS specialist (Docs Architect -> docs/worker)",
  },
  "Metadata Curator": {
    role: "Metadata Curator",
    canonicalRole: 'docs',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep', 'Write', 'Edit'],
    description: "Role-OS specialist (Metadata Curator -> docs/worker)",
  },
  "Coverage Auditor": {
    role: "Coverage Auditor",
    canonicalRole: 'verifier-analysis',
    lane: 'reviewer',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash'],
    description: "Role-OS specialist (Coverage Auditor -> verifier-analysis/reviewer)",
  },
  "Deployment Verifier": {
    role: "Deployment Verifier",
    canonicalRole: 'verifier-analysis',
    lane: 'reviewer',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash'],
    description: "Role-OS specialist (Deployment Verifier -> verifier-analysis/reviewer)",
  },
  "Release Engineer": {
    role: "Release Engineer",
    canonicalRole: 'builder',
    lane: 'worker',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash', 'Write', 'Edit'],
    description: "Role-OS specialist (Release Engineer -> builder/worker)",
  },
  "Launch Strategist": {
    role: "Launch Strategist",
    canonicalRole: 'docs',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep', 'Write'],
    description: "Role-OS specialist (Launch Strategist -> docs/worker)",
  },
  "Content Strategist": {
    role: "Content Strategist",
    canonicalRole: 'docs',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep', 'Write'],
    description: "Role-OS specialist (Content Strategist -> docs/worker)",
  },
  "Community Manager": {
    role: "Community Manager",
    canonicalRole: 'docs',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep', 'Write'],
    description: "Role-OS specialist (Community Manager -> docs/worker)",
  },
  "Support Triage Lead": {
    role: "Support Triage Lead",
    canonicalRole: 'docs',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep', 'Write'],
    description: "Role-OS specialist (Support Triage Lead -> docs/worker)",
  },
  "Launch Copywriter": {
    role: "Launch Copywriter",
    canonicalRole: 'docs',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep', 'Write', 'Edit'],
    description: "Role-OS specialist (Launch Copywriter -> docs/worker)",
  },
  "Feedback Synthesizer": {
    role: "Feedback Synthesizer",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (Feedback Synthesizer -> knowledge/worker)",
  },
  "Roadmap Prioritizer": {
    role: "Roadmap Prioritizer",
    canonicalRole: 'docs',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep', 'Write'],
    description: "Role-OS specialist (Roadmap Prioritizer -> docs/worker)",
  },
  "Spec Writer": {
    role: "Spec Writer",
    canonicalRole: 'docs',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep', 'Write', 'Edit'],
    description: "Role-OS specialist (Spec Writer -> docs/worker)",
  },
  "Information Architect": {
    role: "Information Architect",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (Information Architect -> knowledge/worker)",
  },
  "UX Researcher": {
    role: "UX Researcher",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (UX Researcher -> knowledge/worker)",
  },
  "Competitive Analyst": {
    role: "Competitive Analyst",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (Competitive Analyst -> knowledge/worker)",
  },
  "Trend Researcher": {
    role: "Trend Researcher",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (Trend Researcher -> knowledge/worker)",
  },
  "User Interview Synthesizer": {
    role: "User Interview Synthesizer",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (User Interview Synthesizer -> knowledge/worker)",
  },
  "Context Scout": {
    role: "Context Scout",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (Context Scout -> knowledge/worker)",
  },
  "User Value Scout": {
    role: "User Value Scout",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (User Value Scout -> knowledge/worker)",
  },
  "Creative Leap Scout": {
    role: "Creative Leap Scout",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (Creative Leap Scout -> knowledge/worker)",
  },
  "Normalizer": {
    role: "Normalizer",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (Normalizer -> knowledge/worker)",
  },
  "Synthesizer": {
    role: "Synthesizer",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep', 'Write'],
    description: "Role-OS specialist (Synthesizer -> knowledge/worker)",
  },
  "Product Expander": {
    role: "Product Expander",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep', 'Write'],
    description: "Role-OS specialist (Product Expander -> knowledge/worker)",
  },
  "Judge": {
    role: "Judge",
    canonicalRole: 'coordinator',
    lane: 'approver',
    model: 'claude-opus-4-6',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (Judge -> coordinator/approver)",
  },
  "Mechanics Scout": {
    role: "Mechanics Scout",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (Mechanics Scout -> knowledge/worker)",
  },
  "Market Scout": {
    role: "Market Scout",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (Market Scout -> knowledge/worker)",
  },
  "Contrarian Scout": {
    role: "Contrarian Scout",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (Contrarian Scout -> knowledge/worker)",
  },
  "Feasibility Scout": {
    role: "Feasibility Scout",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (Feasibility Scout -> knowledge/worker)",
  },
  "Quality Bar Scout": {
    role: "Quality Bar Scout",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (Quality Bar Scout -> knowledge/worker)",
  },
  "Scenario Expander": {
    role: "Scenario Expander",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep', 'Write'],
    description: "Role-OS specialist (Scenario Expander -> knowledge/worker)",
  },
  "Moat Expander": {
    role: "Moat Expander",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep', 'Write'],
    description: "Role-OS specialist (Moat Expander -> knowledge/worker)",
  },
  "Context Analyst": {
    role: "Context Analyst",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (Context Analyst -> knowledge/worker)",
  },
  "User Value Analyst": {
    role: "User Value Analyst",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (User Value Analyst -> knowledge/worker)",
  },
  "Mechanics Analyst": {
    role: "Mechanics Analyst",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (Mechanics Analyst -> knowledge/worker)",
  },
  "Positioning Analyst": {
    role: "Positioning Analyst",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (Positioning Analyst -> knowledge/worker)",
  },
  "Contrarian Analyst": {
    role: "Contrarian Analyst",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (Contrarian Analyst -> knowledge/worker)",
  },
  "Component Auditor": {
    role: "Component Auditor",
    canonicalRole: 'verifier-analysis',
    lane: 'reviewer',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash'],
    description: "Role-OS specialist (Component Auditor -> verifier-analysis/reviewer)",
  },
  "Seam Auditor": {
    role: "Seam Auditor",
    canonicalRole: 'reviewer',
    lane: 'reviewer',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep'],
    description: "Role-OS specialist (Seam Auditor -> reviewer/reviewer)",
  },
  "Test Truth Auditor": {
    role: "Test Truth Auditor",
    canonicalRole: 'verifier-analysis',
    lane: 'reviewer',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash'],
    description: "Role-OS specialist (Test Truth Auditor -> verifier-analysis/reviewer)",
  },
  "Audit Synthesizer": {
    role: "Audit Synthesizer",
    canonicalRole: 'reviewer',
    lane: 'reviewer',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Write'],
    description: "Role-OS specialist (Audit Synthesizer -> reviewer/reviewer)",
  },
  "Swarm Coordinator": {
    role: "Swarm Coordinator",
    canonicalRole: 'coordinator',
    lane: 'approver',
    model: 'claude-opus-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash', 'Write'],
    description: "Role-OS specialist (Swarm Coordinator -> coordinator/approver)",
  },
  "Swarm Backend Agent": {
    role: "Swarm Backend Agent",
    canonicalRole: 'builder',
    lane: 'worker',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash', 'Write', 'Edit'],
    description: "Role-OS specialist (Swarm Backend Agent -> builder/worker)",
  },
  "Swarm Bridge Agent": {
    role: "Swarm Bridge Agent",
    canonicalRole: 'builder',
    lane: 'worker',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash', 'Write', 'Edit'],
    description: "Role-OS specialist (Swarm Bridge Agent -> builder/worker)",
  },
  "Swarm Tests Agent": {
    role: "Swarm Tests Agent",
    canonicalRole: 'builder',
    lane: 'worker',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash', 'Write', 'Edit'],
    description: "Role-OS specialist (Swarm Tests Agent -> builder/worker)",
  },
  "Swarm Infra Agent": {
    role: "Swarm Infra Agent",
    canonicalRole: 'builder',
    lane: 'worker',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash', 'Write', 'Edit'],
    description: "Role-OS specialist (Swarm Infra Agent -> builder/worker)",
  },
  "Swarm Frontend Agent": {
    role: "Swarm Frontend Agent",
    canonicalRole: 'builder',
    lane: 'worker',
    model: 'claude-sonnet-4-6',
    tools: ['Read', 'Glob', 'Grep', 'Bash', 'Write', 'Edit'],
    description: "Role-OS specialist (Swarm Frontend Agent -> builder/worker)",
  },
  "Swarm Synthesizer": {
    role: "Swarm Synthesizer",
    canonicalRole: 'knowledge',
    lane: 'worker',
    model: 'claude-haiku-4-5',
    tools: ['Read', 'Glob', 'Grep', 'Bash', 'Write'],
    description: "Role-OS specialist (Swarm Synthesizer -> knowledge/worker)",
  },
};

const SLUG_TO_ROLE_OS_NAME: Readonly<Map<string, string>> = new Map(
  Object.keys(ROLE_OS_SPECIALIST_DEFINITIONS).map((name) => [
    name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''),
    name,
  ]),
);

export const ALL_VALID_ROLES: readonly string[] = [
  ...Object.keys(CORE_ROLE_DEFINITIONS),
  ...Object.keys(ROLE_OS_SPECIALIST_DEFINITIONS),
  ...SLUG_TO_ROLE_OS_NAME.keys(),
];

/**
 * Resolve any valid multi-claude core role or role-os specialist role
 * (by display name or kebab-case slug) to its canonical RoleDefinition.
 * Returns undefined for unrecognized roles (fail closed).
 */
export function resolveRoleDefinition(role: string): RoleDefinition | undefined {
  if (typeof role !== 'string' || !role) return undefined;
  if (Object.hasOwn(CORE_ROLE_DEFINITIONS, role)) {
    return CORE_ROLE_DEFINITIONS[role as CoreExecutionRole];
  }
  if (Object.hasOwn(ROLE_OS_SPECIALIST_DEFINITIONS, role)) {
    return ROLE_OS_SPECIALIST_DEFINITIONS[role];
  }
  const bySlug = SLUG_TO_ROLE_OS_NAME.get(role.toLowerCase());
  if (bySlug) {
    return ROLE_OS_SPECIALIST_DEFINITIONS[bySlug];
  }
  return undefined;
}

export function isValidRole(role: string): boolean {
  return resolveRoleDefinition(role) !== undefined;
}

export function resolveHandoffLane(role: string): HandoffLaneName {
  return resolveRoleDefinition(role)?.lane ?? 'worker';
}

export function getCanonicalRole(role: string): CoreExecutionRole | undefined {
  return resolveRoleDefinition(role)?.canonicalRole;
}

export type TransitionActorType =
  | 'coordinator'
  | 'architect'
  | 'builder'
  | 'verifier'
  | 'integrator'
  | 'knowledge'
  | 'sweep'
  | 'human'
  | 'system';

const CANONICAL_ROLE_TO_ACTOR_TYPE: Readonly<Record<CoreExecutionRole, TransitionActorType>> = {
  architect: 'architect',
  builder: 'builder',
  verifier: 'verifier',
  'verifier-checklist': 'verifier',
  'verifier-analysis': 'verifier',
  integrator: 'integrator',
  coordinator: 'coordinator',
  knowledge: 'knowledge',
  docs: 'knowledge',
  sweep: 'sweep',
  reviewer: 'verifier',
  approver: 'coordinator',
};

/**
 * Map any registered core or Role-OS specialist role to a valid
 * `state_transition_log.actor_type` value.
 */
export function resolveTransitionActorType(role: string): TransitionActorType {
  const def = resolveRoleDefinition(role);
  if (!def) return 'system';
  return CANONICAL_ROLE_TO_ACTOR_TYPE[def.canonicalRole];
}
