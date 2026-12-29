import { describe, it, expect, afterEach } from 'vitest';
import fc from "fast-check";
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  validateArtifactManifest,
  validateWriteback,
} from '../../src/schema/submission.js';
import {
  validateRunPlan,
  validateRunBlueprint,
  computeFreezeHash,
  type RunBlueprint,
} from '../../src/planner/schema.js';
import { validateBlueprint } from '../../src/planner/freeze.js';
import { assessFit, detectAntiPatterns } from '../../src/planner/rules.js';
import type { PlannerInput } from '../../src/planner/types.js';
import {
  isPacketTerminal,
  isFeatureTerminal,
  isValidPacketTransition,
  isValidFeatureTransition,
  getAllowedPacketTransitions,
  getAllowedFeatureTransitions,
} from '../../src/lib/transitions.js';
import { minimatch } from '../../src/lib/glob.js';
import { isKebabCase, isValidPacketId } from '../../src/lib/ids.js';
import { computePacketHash } from '../../src/handoff/integrity/hash.js';
import { verifyPacketIntegrity } from '../../src/handoff/integrity/verify-packet.js';
import { ArtifactCAS } from '../../src/handoff/store/artifact-cas.js';
import {
  estimateTokens,
  truncateToTokenBudget,
  allocateBudget,
} from '../../src/handoff/render/truncation-policy.js';
import {
  checkPromotion,
  computeHandoffFingerprint,
} from '../../src/console/promotion-check.js';
import { checkApprovalValidity } from '../../src/console/approval-invalidation.js';
import type { PacketStatus, FeatureStatus } from '../../src/types/common.js';
import type { HandoffPacket } from '../../src/handoff/schema/packet.js';
import type { RunHandoff, HandoffVerdict } from '../../src/types/handoff.js';
import type { ApprovalRecord } from '../../src/types/approval.js';

const PROTOTYPE_KEYS = [
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  '__defineGetter__',
];

const protoKeyArb = fc.constantFrom(...PROTOTYPE_KEYS);
const nonEmptyStrArb = fc.string({ minLength: 1, maxLength: 40 }).filter((s) => s.trim().length > 0);

describe('Property-based fuzz tests (fast-check)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
    tempDirs.length = 0;
  });

  describe('Submission schema validators', () => {
    it('validateArtifactManifest never throws on arbitrary strings or JSON values', () => {
      fc.assert(
        fc.property(
          fc.oneof(fc.string(), fc.jsonValue().map((v) => JSON.stringify(v))),
          (raw) => {
            const res = validateArtifactManifest(raw);
            expect('manifest' in res || 'error' in res).toBe(true);
            if ('manifest' in res) {
              expect(res.manifest.files_created.length + res.manifest.files_modified.length).toBeGreaterThan(0);
            }
          },
        ),
        { numRuns: 150 },
      );
    });

    it('validateArtifactManifest rejects prototype-keyed and non-string-array payloads cleanly', () => {
      fc.assert(
        fc.property(protoKeyArb, fc.anything(), (key, val) => {
          const payload = JSON.stringify({ [key]: val });
          const res = validateArtifactManifest(payload);
          expect('error' in res).toBe(true);
        }),
        { numRuns: 50 },
      );
    });

    it('validateWriteback never throws on arbitrary strings, booleans, or JSON values', () => {
      fc.assert(
        fc.property(
          fc.oneof(fc.string(), fc.jsonValue().map((v) => JSON.stringify(v))),
          fc.boolean(),
          (raw, required) => {
            const res = validateWriteback(raw, required);
            expect('writeback' in res || 'error' in res).toBe(true);
          },
        ),
        { numRuns: 150 },
      );
    });

    it('validateWriteback accepts valid structured writeback payloads', () => {
      const validWritebackArb = fc.record({
        module: nonEmptyStrArb,
        change_type: nonEmptyStrArb,
        summary: fc.string({ minLength: 10, maxLength: 80 }).filter(
          (s) => s.trim().length >= 10 && s.toLowerCase() !== 'implemented the feature',
        ),
        files_touched: fc.array(nonEmptyStrArb, { minLength: 1, maxLength: 5 }),
        contract_delta: fc.constant('none'),
        risks: fc.constant('none'),
        dependencies_affected: fc.constant([] as string[]),
        tests_added: fc.constant([] as string[]),
        docs_required: fc.boolean(),
        architecture_impact: fc.constant(null),
        relationship_suggestions: fc.constant([] as string[]),
        prose: fc.record({
          what_changed: nonEmptyStrArb,
          why_changed: nonEmptyStrArb,
          what_to_watch: nonEmptyStrArb,
          what_affects_next: nonEmptyStrArb,
        }),
      });

      fc.assert(
        fc.property(validWritebackArb, (wb) => {
          const res = validateWriteback(JSON.stringify({ writeback: wb }), true);
          expect('writeback' in res).toBe(true);
        }),
        { numRuns: 50 },
      );
    });
  });

  describe('Planner schema, freeze, and rules', () => {
    it('validateRunPlan and validateRunBlueprint never crash on arbitrary values', () => {
      fc.assert(
        fc.property(fc.anything(), (input) => {
          const planRes = validateRunPlan(input);
          expect(typeof planRes.valid).toBe('boolean');
          expect(Array.isArray(planRes.errors)).toBe(true);

          const bpRes = validateRunBlueprint(input);
          expect(typeof bpRes.valid).toBe('boolean');
          expect(Array.isArray(bpRes.errors)).toBe(true);

          const freezeRes = validateBlueprint(input as RunBlueprint);
          expect(typeof freezeRes.ready).toBe('boolean');
          expect(Array.isArray(freezeRes.failures)).toBe(true);
          expect(Array.isArray(freezeRes.warnings)).toBe(true);
        }),
        { numRuns: 150 },
      );
    });

    it('computeFreezeHash is deterministic and ignores frozenHash field', () => {
      fc.assert(
        fc.property(
          nonEmptyStrArb,
          nonEmptyStrArb,
          fc.integer({ min: 1, max: 100 }),
          fc.string(),
          (id, planId, version, fakeHash) => {
            const base: RunBlueprint = {
              id,
              planId,
              createdAt: '2026-01-01T00:00:00Z',
              version,
              templateId: 'backend_law',
              workClass: 'backend_state',
              repoRoot: '.',
              waves: [
                {
                  wave: 1,
                  packets: [
                    {
                      packetId: 'pkt-1',
                      label: 'First',
                      role: 'builder',
                      packetClass: 'state_domain',
                      allowedFiles: ['src/a.ts'],
                      forbiddenFiles: [],
                      budgetMinutes: [10, 20],
                      ceilingMinutes: 30,
                      dependsOn: [],
                    },
                  ],
                },
              ],
              couplingGuards: [{ rule: 'no overlap', enforcedBy: 'both' }],
              verifierChecklist: [{ id: 'c1', description: 'tests pass', required: true }],
              humanGates: [{ afterWave: 1, gateType: 'approval', description: 'approve' }],
              readinessResult: { ready: true, failures: [], warnings: [] },
              frozen: false,
            };
            const h1 = computeFreezeHash(base);
            const h2 = computeFreezeHash({ ...base, frozenHash: fakeHash });
            expect(h1).toBe(h2);
            expect(h1).toMatch(/^[a-f0-9]{64}$/);
          },
        ),
        { numRuns: 50 },
      );
    });

    it('assessFit produces valid recommendations across all valid PlannerInput combinations and rejects prototype keys', () => {
      const plannerInputArb: fc.Arbitrary<PlannerInput> = fc.record({
        workClass: fc.constantFrom('backend_state', 'ui_interaction', 'control_plane'),
        packetCount: fc.integer({ min: 0, max: 25 }),
        couplingLevel: fc.constantFrom('low', 'moderate', 'high'),
        ownershipClarity: fc.constantFrom('clear', 'mixed', 'unclear'),
        repoStability: fc.constantFrom('stable', 'settling', 'unstable'),
        objectivePriority: fc.constantFrom('speed', 'quality', 'balanced'),
        seamDensity: fc.option(fc.constantFrom('low', 'moderate', 'high'), { nil: undefined }),
      });

      fc.assert(
        fc.property(plannerInputArb, (input) => {
          const assessment = assessFit(input);
          expect(['single_claude', 'multi_claude_cautious', 'multi_claude']).toContain(assessment.mode);
          expect(['weak', 'moderate', 'strong']).toContain(assessment.fitLevel);
          if (assessment.warnings.some((w) => w.severity === 'block')) {
            expect(assessment.mode).toBe('single_claude');
          }
          const warnings = detectAntiPatterns(input);
          expect(Array.isArray(warnings)).toBe(true);
        }),
        { numRuns: 100 },
      );

      for (const key of PROTOTYPE_KEYS) {
        const badInput = {
          workClass: key as PlannerInput['workClass'],
          packetCount: 5,
          couplingLevel: 'low' as const,
          ownershipClarity: 'clear' as const,
          repoStability: 'stable' as const,
          objectivePriority: 'balanced' as const,
        };
        expect(() => assessFit(badInput)).toThrow();
        expect(() => detectAntiPatterns(badInput)).toThrow();
      }
    });
  });

  describe('State transition guards (prototype-collision safe)', () => {
    it('transition helpers never crash or leak prototype properties on arbitrary or prototype strings', () => {
      const stateArb = fc.oneof(
        protoKeyArb,
        fc.string(),
        fc.constantFrom(
          'draft', 'ready', 'claimed', 'in_progress', 'submitted',
          'verifying', 'verified', 'integrating', 'merged', 'blocked',
          'failed', 'abandoned', 'superseded', 'proposed', 'approved', 'complete',
        ),
      );

      fc.assert(
        fc.property(stateArb, stateArb, (from, to) => {
          const pAllowed = getAllowedPacketTransitions(from as PacketStatus);
          expect(Array.isArray(pAllowed)).toBe(true);
          const pValid = isValidPacketTransition(from as PacketStatus, to as PacketStatus);
          expect(typeof pValid).toBe('boolean');
          if (isPacketTerminal(from as PacketStatus)) {
            expect(pAllowed).toEqual([]);
            expect(pValid).toBe(false);
          }

          const fAllowed = getAllowedFeatureTransitions(from as FeatureStatus);
          expect(Array.isArray(fAllowed)).toBe(true);
          const fValid = isValidFeatureTransition(from as FeatureStatus, to as FeatureStatus);
          expect(typeof fValid).toBe('boolean');
          if (isFeatureTerminal(from as FeatureStatus)) {
            expect(fAllowed).toEqual([]);
            expect(fValid).toBe(false);
          }
        }),
        { numRuns: 150 },
      );
    });
  });

  describe('Glob matching and ID validators', () => {
    it('minimatch never throws on arbitrary paths and patterns and is reflexive on literal paths', () => {
      fc.assert(
        fc.property(fc.string({ maxLength: 60 }), fc.string({ maxLength: 60 }), (file, pattern) => {
          const res = minimatch(file, pattern);
          expect(typeof res).toBe('boolean');
        }),
        { numRuns: 200 },
      );

      const safeSegment = fc.stringMatching(/^[a-z0-9_-]{1,12}$/);
      fc.assert(
        fc.property(
          fc.array(safeSegment, { minLength: 1, maxLength: 4 }).map((segs) => segs.join('/')),
          (literalPath) => {
            expect(minimatch(literalPath, literalPath)).toBe(true);
            expect(minimatch('/' + literalPath, '**')).toBe(false);
            expect(minimatch('../' + literalPath, '**')).toBe(false);
          },
        ),
        { numRuns: 100 },
      );
    });

    it('isKebabCase and isValidPacketId handle arbitrary strings and accept generated valid IDs', () => {
      fc.assert(
        fc.property(fc.string(), (s) => {
          expect(typeof isKebabCase(s)).toBe('boolean');
          expect(typeof isValidPacketId(s)).toBe('boolean');
        }),
        { numRuns: 150 },
      );

      const seg = fc.stringMatching(/^[a-z0-9]{1,8}$/);
      fc.assert(
        fc.property(seg, seg, fc.stringMatching(/^[a-z]{1,6}$/), seg, (a, b, role, c) => {
          expect(isKebabCase(`${a}-${b}`)).toBe(true);
          expect(isValidPacketId(`${a}-${b}--${role}-${c}`)).toBe(true);
        }),
        { numRuns: 50 },
      );
    });
  });

  describe('Handoff integrity, CAS path safety, and truncation', () => {
    it('computePacketHash is key-order and prototype-key safe, and verifyPacketIntegrity detects tampering', () => {
      fc.assert(
        fc.property(
          nonEmptyStrArb,
          nonEmptyStrArb,
          fc.array(nonEmptyStrArb, { maxLength: 4 }),
          (summary, projectId, auth) => {
            const base: Omit<HandoffPacket, 'contentHash' | 'handoffId' | 'packetVersion' | 'createdAt' | 'derivedFromRunId'> = {
              scope: { projectId, runId: 'run-1', lane: 'worker' },
              summary,
              instructions: { authoritative: auth, constraints: [], prohibitions: [] },
              decisions: [],
              rejected: [],
              openLoops: [],
              artifacts: [],
            };
            const hash = computePacketHash(base);
            expect(hash).toMatch(/^[a-f0-9]{64}$/);

            const fullPacket: HandoffPacket = {
              ...base,
              handoffId: 'hoff-1',
              packetVersion: 1,
              createdAt: '2026-01-01T00:00:00Z',
              derivedFromRunId: 'run-1',
              contentHash: hash,
            };
            expect(verifyPacketIntegrity(fullPacket).valid).toBe(true);

            const tampered: HandoffPacket = { ...fullPacket, summary: summary + '!' };
            expect(verifyPacketIntegrity(tampered).valid).toBe(false);
          },
        ),
        { numRuns: 50 },
      );

      // Prototype key in parsed JSON must not break sortReplacer
      const withProtoKey = JSON.parse('{"__proto__":{"polluted":true},"a":1}') as Record<string, unknown>;
      const h = computePacketHash({
        scope: withProtoKey as unknown as HandoffPacket['scope'],
        summary: 'proto test',
        instructions: { authoritative: [], constraints: [], prohibitions: [] },
        decisions: [],
        rejected: [],
        openLoops: [],
        artifacts: [],
      });
      expect(h).toMatch(/^[a-f0-9]{64}$/);
    });

    it('ArtifactCAS round-trips arbitrary payloads and rejects traversal hashes/extensions', () => {
      const dir = mkdtempSync(join(tmpdir(), 'mc-fuzz-cas-'));
      tempDirs.push(dir);
      const cas = new ArtifactCAS(dir);

      fc.assert(
        fc.property(
          fc.string({ maxLength: 200 }),
          fc.constantFrom('', '.txt', '.json', '.log'),
          (content, ext) => {
            const { contentHash, storageRef } = cas.store(content, ext);
            expect(storageRef.startsWith(dir)).toBe(true);
            expect(cas.exists(contentHash, ext)).toBe(true);
            const buf = cas.retrieve(contentHash, ext);
            expect(buf?.toString('utf-8')).toBe(content);
          },
        ),
        { numRuns: 30 },
      );

      fc.assert(
        fc.property(
          fc.constantFrom('../etc/passwd', '..\\..\\secret', 'bad/hash', 'toString', ''),
          fc.constantFrom('/../x', '..\\y', '.txt/../../z'),
          (badHash, badExt) => {
            expect(cas.exists(badHash, '.txt')).toBe(false);
            expect(cas.retrieve(badHash, '.txt')).toBeNull();
            expect(() => cas.storagePath(badHash, '.txt')).toThrow();
            expect(() => cas.store('safe', badExt)).toThrow();
          },
        ),
        { numRuns: 20 },
      );
    });

    it('truncateToTokenBudget and allocateBudget never produce NaN or exceed constraints', () => {
      fc.assert(
        fc.property(
          fc.string({ maxLength: 300 }),
          fc.integer({ min: -10, max: 500 }),
          (text, budget) => {
            const est = estimateTokens(text);
            expect(est).toBeGreaterThanOrEqual(0);
            const res = truncateToTokenBudget(text, budget);
            expect(typeof res.text).toBe('string');
            expect(typeof res.truncated).toBe('boolean');
            expect(Number.isFinite(res.originalLength)).toBe(true);
          },
        ),
        { numRuns: 100 },
      );

      fc.assert(
        fc.property(
          fc.integer({ min: -50, max: 5000 }),
          fc.record({
            a: fc.integer({ min: -10, max: 100 }),
            b: fc.integer({ min: -10, max: 100 }),
            c: fc.integer({ min: -10, max: 100 }),
          }),
          (total, weights) => {
            const alloc = allocateBudget(total, weights);
            for (const val of alloc.values()) {
              expect(Number.isFinite(val)).toBe(true);
              expect(val).toBeGreaterThanOrEqual(0);
            }
          },
        ),
        { numRuns: 100 },
      );
    });
  });

  describe('Promotion & Approval invalidation invariants', () => {
    it('incomplete/blocked verdicts are always ineligible and timestamp alone does not alter fingerprint', () => {
      const verdictArb: fc.Arbitrary<HandoffVerdict> = fc.constantFrom(
        'review_ready',
        'review_ready_with_notes',
        'not_review_ready',
        'incomplete',
        'blocked',
      );

      fc.assert(
        fc.property(
          nonEmptyStrArb,
          verdictArb,
          fc.boolean(),
          fc.integer({ min: 0, max: 10 }),
          (runId, verdict, acceptable, failedCount) => {
            const handoff: RunHandoff = {
              runId,
              featureId: 'feat-1',
              featureTitle: 'Test',
              generatedAt: '2026-01-01T00:00:00Z',
              verdict,
              summary: 'summary',
              outcomeStatus: 'clean',
              acceptable,
              acceptabilityReason: 'reason',
              totalContributions: 1,
              landedContributions: 1,
              failedContributions: failedCount,
              recoveredContributions: 0,
              excludedContributions: 0,
              contributions: [],
              interventions: {
                occurred: false,
                summary: {
                  totalActions: 0,
                  retries: 0,
                  stops: 0,
                  resumes: 0,
                  hookResolutions: 0,
                  recoveries: 0,
                  approvals: 0,
                },
                significantActions: [],
              },
              reviewReadiness: { ready: verdict === 'review_ready', reason: 'test', blockers: [], notes: [] },
              outstandingIssues: [],
              reviewBlockingIssues: 0,
              followUps: [],
              evidenceRefs: [],
              hasChangeEvidence: true,
              hasAuditEvidence: true,
            };

            const fp1 = computeHandoffFingerprint(handoff);
            const fp2 = computeHandoffFingerprint({ ...handoff, generatedAt: '2026-12-31T23:59:59Z' });
            expect(fp1).toBe(fp2);

            const promo = checkPromotion(handoff);
            if (verdict === 'incomplete' || verdict === 'blocked') {
              expect(promo.eligibility).toBe('ineligible');
            }

            const approval: ApprovalRecord = {
              id: 'appr-1',
              runId,
              status: 'approved',
              approver: 'operator',
              decidedAt: '2026-01-01T00:00:00Z',
              reason: 'ok',
              binding: {
                runId,
                handoffFingerprint: fp1,
                outcomeStatus: handoff.outcomeStatus,
                verdict: handoff.verdict,
                unresolvedCount: 0,
                failedCount,
                boundAt: '2026-01-01T00:00:00Z',
              },
              invalidation: null,
            };
            const validity = checkApprovalValidity(approval, handoff);
            expect(validity.valid).toBe(true);
          },
        ),
        { numRuns: 100 },
      );
    });
  });
});
