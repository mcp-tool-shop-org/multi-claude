/**
 * 9A-102: Blueprint Schema + Validation
 *
 * Core type definitions and validation for RunPlan and RunBlueprint —
 * the two artifacts the planner produces.
 */

import { createHash } from 'node:crypto';

// ---------------------------------------------------------------------------
// Stub types (101 owns the real ones — integrator will reconcile)
// ---------------------------------------------------------------------------

export interface PlannerInputStub {
  workClass: string;
  packetCount: number;
  couplingLevel: string;
  ownershipClarity: string;
  repoStability: string;
  objectivePriority: string;
  seamDensity?: string;
}

export interface FitAssessmentStub {
  mode: string;
  fitLevel: string;
  predictedGradeRange: [string, string];
  breakEvenEstimate: number;
  reasons: string[];
  warnings: Array<{ id: string; severity: string; description: string; evidence: string }>;
  suggestedTemplate: string | null;
}

// ---------------------------------------------------------------------------
// RunPlan
// ---------------------------------------------------------------------------

export interface RunPlan {
  id: string;
  createdAt: string;
  version: number;
  input: PlannerInputStub;
  assessment: FitAssessmentStub;
  overrideRationale?: string;
  frozen: boolean;
}

// ---------------------------------------------------------------------------
// RunBlueprint
// ---------------------------------------------------------------------------

export interface PacketDefinition {
  packetId: string;
  label: string;
  role: string;
  packetClass: string;
  allowedFiles: string[];
  forbiddenFiles: string[];
  budgetMinutes: [number, number];
  ceilingMinutes: number;
  dependsOn: string[];
}

export interface WaveDefinition {
  wave: number;
  packets: PacketDefinition[];
}

export interface CouplingGuard {
  rule: string;
  enforcedBy: 'verifier' | 'integrator' | 'both';
}

export interface ChecklistItem {
  id: string;
  description: string;
  required: boolean;
}

export interface HumanGate {
  afterWave: number;
  gateType: string;
  description: string;
}

export interface ReadinessResult {
  ready: boolean;
  failures: string[];
  warnings: string[];
}

export interface RunBlueprint {
  id: string;
  planId: string;
  createdAt: string;
  version: number;
  templateId: string;
  workClass: string;
  repoRoot: string;
  waves: WaveDefinition[];
  couplingGuards: CouplingGuard[];
  verifierChecklist: ChecklistItem[];
  humanGates: HumanGate[];
  readinessResult: ReadinessResult;
  frozen: boolean;
  frozenAt?: string;
  frozenHash?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type ValidationResult = { valid: boolean; errors: string[] };

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

function isBoolean(v: unknown): v is boolean {
  return typeof v === 'boolean';
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isArrayOf<T>(v: unknown, check: (item: unknown) => item is T): v is T[] {
  return Array.isArray(v) && v.every(check);
}

function isStringArray(v: unknown): v is string[] {
  return isArrayOf(v, isNonEmptyString);
}

// ---------------------------------------------------------------------------
// validateRunPlan
// ---------------------------------------------------------------------------

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

export function validateRunPlan(plan: unknown): ValidationResult {
  const errors: string[] = [];

  if (!isObject(plan)) {
    return { valid: false, errors: ['plan must be an object'] };
  }

  if (!isNonEmptyString(ownProp(plan, 'id'))) errors.push('id must be a non-empty string');
  if (!isNonEmptyString(ownProp(plan, 'createdAt'))) errors.push('createdAt must be a non-empty string');
  if (!isPositiveInt(ownProp(plan, 'version'))) errors.push('version must be a positive integer');
  if (!isBoolean(ownProp(plan, 'frozen'))) errors.push('frozen must be a boolean');

  if (!isObject(ownProp(plan, 'input'))) {
    errors.push('input must be an object');
  }

  if (!isObject(ownProp(plan, 'assessment'))) {
    errors.push('assessment must be an object');
  }

  return { valid: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------
// validateRunBlueprint
// ---------------------------------------------------------------------------

export function validateRunBlueprint(blueprint: unknown): ValidationResult {
  const errors: string[] = [];

  if (!isObject(blueprint)) {
    return { valid: false, errors: ['blueprint must be an object'] };
  }

  const b = blueprint as Record<string, unknown>;

  // Required string fields
  for (const field of ['id', 'planId', 'createdAt', 'templateId', 'workClass', 'repoRoot']) {
    if (!isNonEmptyString(ownProp(b, field))) errors.push(`${field} must be a non-empty string`);
  }

  if (!isPositiveInt(ownProp(b, 'version'))) errors.push('version must be a positive integer');
  if (!isBoolean(ownProp(b, 'frozen'))) errors.push('frozen must be a boolean');

  // waves — non-empty
  const rawWaves = ownProp(b, 'waves');
  if (!Array.isArray(rawWaves) || rawWaves.length === 0) {
    errors.push('waves must be a non-empty array');
    return { valid: false, errors };
  }

  // couplingGuards non-empty
  const rawGuards = ownProp(b, 'couplingGuards');
  if (!Array.isArray(rawGuards) || rawGuards.length === 0) {
    errors.push('couplingGuards must be a non-empty array');
  }

  // verifierChecklist non-empty
  const rawChecklist = ownProp(b, 'verifierChecklist');
  if (!Array.isArray(rawChecklist) || rawChecklist.length === 0) {
    errors.push('verifierChecklist must be a non-empty array');
  }

  // humanGates non-empty
  const rawGates = ownProp(b, 'humanGates');
  if (!Array.isArray(rawGates) || rawGates.length === 0) {
    errors.push('humanGates must be a non-empty array');
  }

  // readinessResult must be object
  if (!isObject(ownProp(b, 'readinessResult'))) {
    errors.push('readinessResult must be an object');
  }

  // -----------------------------------------------------------------------
  // Packet-level validation
  // -----------------------------------------------------------------------

  const allPacketIds = new Set<string>();
  const packetWaveMap = new Map<string, number>(); // packetId -> wave number

  for (let wi = 0; wi < rawWaves.length; wi++) {
    const wave = rawWaves[wi];
    if (!isObject(wave)) {
      errors.push(`wave at index ${String(wi)} must be an object`);
      continue;
    }

    const waveNum = ownProp(wave, 'wave');
    if (!isPositiveInt(waveNum)) {
      errors.push(`wave at index ${String(wi)} must have a positive integer wave number`);
      continue;
    }

    const rawPackets = ownProp(wave, 'packets');
    if (!Array.isArray(rawPackets)) {
      errors.push(`wave ${String(waveNum)} packets must be an array`);
      continue;
    }

    // Check file overlap within the same wave
    const waveFiles = new Map<string, string>(); // file -> packetId that owns it
    for (let pi = 0; pi < rawPackets.length; pi++) {
      const pkt = rawPackets[pi];
      if (!isObject(pkt)) {
        errors.push(`packet at wave ${String(waveNum)} index ${String(pi)} must be an object`);
        continue;
      }

      const packetId = ownProp(pkt, 'packetId');
      if (!isNonEmptyString(packetId)) {
        errors.push(`packet at wave ${String(waveNum)} index ${String(pi)} must have a non-empty packetId`);
        continue;
      }

      // Duplicate packetId check
      if (allPacketIds.has(packetId)) {
        errors.push(`duplicate packetId: ${packetId}`);
      }
      allPacketIds.add(packetId);
      packetWaveMap.set(packetId, waveNum);

      // allowedFiles must be non-empty
      const allowedFiles = ownProp(pkt, 'allowedFiles');
      if (!isStringArray(allowedFiles) || allowedFiles.length === 0) {
        errors.push(`packet ${packetId} must have non-empty allowedFiles`);
      } else {
        for (const f of allowedFiles) {
          const existing = waveFiles.get(f);
          if (existing !== undefined) {
            errors.push(`file overlap in wave ${String(waveNum)}: "${f}" claimed by ${existing} and ${packetId}`);
          }
          waveFiles.set(f, packetId);
        }
      }

      // budgetMinutes validation
      const budgetMinutes = ownProp(pkt, 'budgetMinutes');
      const ceilingMinutes = ownProp(pkt, 'ceilingMinutes');
      if (
        !Array.isArray(budgetMinutes) ||
        budgetMinutes.length !== 2 ||
        typeof budgetMinutes[0] !== 'number' ||
        typeof budgetMinutes[1] !== 'number' ||
        !Number.isFinite(budgetMinutes[0]) ||
        !Number.isFinite(budgetMinutes[1]) ||
        budgetMinutes[0] < 0 ||
        budgetMinutes[1] < budgetMinutes[0]
      ) {
        errors.push(`packet ${packetId} must have budgetMinutes as [min, max]`);
      } else if (typeof ceilingMinutes !== 'number' || !Number.isFinite(ceilingMinutes) || ceilingMinutes < budgetMinutes[1]) {
        errors.push(`packet ${packetId} ceilingMinutes must be >= budgetMinutes max`);
      }
    }
  }

  // Dependency consistency: dependsOn targets must exist in an earlier wave
  for (const wave of rawWaves) {
    if (!isObject(wave)) continue;
    const waveNum = ownProp(wave, 'wave');
    const rawPackets = ownProp(wave, 'packets');
    if (!isPositiveInt(waveNum) || !Array.isArray(rawPackets)) continue;
    for (const pkt of rawPackets) {
      if (!isObject(pkt)) continue;
      const packetId = ownProp(pkt, 'packetId');
      const dependsOn = ownProp(pkt, 'dependsOn');
      if (!isNonEmptyString(packetId) || !Array.isArray(dependsOn)) continue;
      for (const dep of dependsOn) {
        if (!isNonEmptyString(dep)) {
          errors.push(`packet ${packetId} has invalid dependency entry`);
          continue;
        }
        const depWave = packetWaveMap.get(dep);
        if (depWave === undefined) {
          errors.push(`packet ${packetId} depends on unknown packet ${dep}`);
        } else if (depWave >= waveNum) {
          errors.push(`packet ${packetId} depends on ${dep} which is in wave ${String(depWave)} (must be earlier than wave ${String(waveNum)})`);
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------
// computeFreezeHash
// ---------------------------------------------------------------------------

export function computeFreezeHash(blueprint: RunBlueprint): string {
  const { frozenHash: _, ...rest } = blueprint;
  const payload = JSON.stringify(rest);
  return createHash('sha256').update(payload).digest('hex');
}
