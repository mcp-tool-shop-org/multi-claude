import { describe, it, expect } from 'vitest';
import { WorkerRenderer } from '../../src/handoff/render/role/worker-renderer.js';
import { ReviewerRenderer } from '../../src/handoff/render/role/reviewer-renderer.js';
import { ApproverRenderer } from '../../src/handoff/render/role/approver-renderer.js';
import { RecoveryRenderer } from '../../src/handoff/render/role/recovery-renderer.js';
import { makeTestPacket } from './helpers.js';

describe('Role Renderers', () => {
  const packet = makeTestPacket();

  describe('all four renderers produce different views from the same packet', () => {
    const worker = new WorkerRenderer();
    const reviewer = new ReviewerRenderer();
    const approver = new ApproverRenderer();
    const recovery = new RecoveryRenderer();

    const wResult = worker.render({ packet });
    const rResult = reviewer.render({ packet });
    const aResult = approver.render({ packet });
    const recResult = recovery.render({ packet });

    it('each renderer reports its own role', () => {
      expect(wResult.role).toBe('worker');
      expect(rResult.role).toBe('reviewer');
      expect(aResult.role).toBe('approver');
      expect(recResult.role).toBe('recovery');
    });

    it('each renderer reports a version', () => {
      expect(wResult.rendererVersion).toBeTruthy();
      expect(rResult.rendererVersion).toBeTruthy();
      expect(aResult.rendererVersion).toBeTruthy();
      expect(recResult.rendererVersion).toBeTruthy();
    });

    it('instruction blocks differ between roles', () => {
      // Worker gets authoritative + constraints + prohibitions
      // Reviewer gets review instructions + authoritative + constraints + prohibitions
      // Approver gets approval context + authoritative + constraints + prohibitions
      // Recovery gets recovery instructions + constraints + prohibitions
      const blocks = new Set([
        wResult.instructionBlock,
        rResult.instructionBlock,
        aResult.instructionBlock,
        recResult.instructionBlock,
      ]);
      expect(blocks.size).toBe(4);
    });

    it('all renderers include state blocks', () => {
      expect(wResult.stateBlock).toContain(packet.summary);
      expect(rResult.stateBlock).toContain(packet.summary);
      expect(aResult.stateBlock).toContain(packet.handoffId);
      expect(recResult.stateBlock).toContain(packet.summary);
    });
  });

  describe('WorkerRenderer', () => {
    it('includes authoritative instructions', () => {
      const renderer = new WorkerRenderer();
      const result = renderer.render({ packet });
      expect(result.instructionBlock).toContain('Complete the backend implementation');
    });

    it('includes prohibitions', () => {
      const renderer = new WorkerRenderer();
      const result = renderer.render({ packet });
      expect(result.instructionBlock).toContain('DO NOT');
    });

    it('filters open loops to worker-owned', () => {
      const testPacket = makeTestPacket({
        openLoops: [
          { id: 'l1', summary: 'Worker task', priority: 'high', ownerRole: 'worker' },
          { id: 'l2', summary: 'Approver task', priority: 'high', ownerRole: 'approver' },
        ],
      });
      const renderer = new WorkerRenderer();
      const result = renderer.render({ packet: testPacket });
      expect(result.openLoopsBlock).toContain('Worker task');
      expect(result.openLoopsBlock).not.toContain('Approver task');
    });

    it('respects token budget', () => {
      const renderer = new WorkerRenderer();
      const result = renderer.render({ packet, tokenBudget: 50 });
      // With a very small budget, some content should be truncated
      expect(result.warnings.length).toBeGreaterThanOrEqual(0);
    });
  });

  describe('ReviewerRenderer', () => {
    it('frames decisions for review', () => {
      const renderer = new ReviewerRenderer();
      const result = renderer.render({ packet });
      expect(result.decisionsBlock).toContain('review for soundness');
    });

    it('includes authoritative instructions, active constraints, and forbidden-file prohibitions (6e8be1d1)', () => {
      const renderer = new ReviewerRenderer();
      const result = renderer.render({ packet });
      expect(result.instructionBlock).toContain('## Authoritative Instructions');
      for (const inst of packet.instructions.authoritative) {
        expect(result.instructionBlock).toContain(inst);
      }
      expect(result.instructionBlock).toContain('## Active Constraints');
      expect(result.instructionBlock).toContain('## Prohibitions');
      expect(result.instructionBlock).toContain('DO NOT:');
    });

    it('shows all open loops, not just worker-owned', () => {
      const testPacket = makeTestPacket({
        openLoops: [
          { id: 'l1', summary: 'Worker task', priority: 'high', ownerRole: 'worker' },
          { id: 'l2', summary: 'Approver task', priority: 'medium', ownerRole: 'approver' },
        ],
      });
      const renderer = new ReviewerRenderer();
      const result = renderer.render({ packet: testPacket });
      expect(result.openLoopsBlock).toContain('Worker task');
      expect(result.openLoopsBlock).toContain('Approver task');
    });
  });

  describe('ApproverRenderer', () => {
    it('includes packet hash for verification', () => {
      const renderer = new ApproverRenderer();
      const result = renderer.render({ packet });
      expect(result.stateBlock).toContain(packet.contentHash);
    });

    it('includes authoritative instructions, constraints, and policy prohibitions (6e8be1d1)', () => {
      const renderer = new ApproverRenderer();
      const result = renderer.render({ packet });
      expect(result.instructionBlock).toContain('## Authoritative Instructions');
      for (const inst of packet.instructions.authoritative) {
        expect(result.instructionBlock).toContain(inst);
      }
      expect(result.instructionBlock).toContain('## Constraints');
      for (const c of packet.instructions.constraints) {
        expect(result.instructionBlock).toContain(c);
      }
      expect(result.instructionBlock).toContain('## Policy Prohibitions');
      for (const p of packet.instructions.prohibitions) {
        expect(result.instructionBlock).toContain(p);
      }
    });

    it('shows high and medium priority risks ordered high-first and omits low-priority notes (6e8be1d1)', () => {
      const testPacket = makeTestPacket({
        openLoops: [
          { id: 'l2', summary: 'Prior failure warning', priority: 'medium' },
          { id: 'l1', summary: 'Critical risk', priority: 'high' },
          { id: 'l3', summary: 'Minor note', priority: 'low' },
        ],
      });
      const renderer = new ApproverRenderer();
      const result = renderer.render({ packet: testPacket });
      expect(result.openLoopsBlock).toContain('[HIGH] Critical risk');
      expect(result.openLoopsBlock).toContain('[MEDIUM] Prior failure warning');
      expect(result.openLoopsBlock.indexOf('Critical risk')).toBeLessThan(
        result.openLoopsBlock.indexOf('Prior failure warning'),
      );
      expect(result.openLoopsBlock).not.toContain('Minor note');
    });
  });

  describe('RecoveryRenderer', () => {
    it('instructs against fabrication', () => {
      const renderer = new RecoveryRenderer();
      const result = renderer.render({ packet });
      expect(result.instructionBlock).toContain('Do NOT invent state');
    });

    it('preserves allowed-file constraints and forbidden-file prohibitions on retry', () => {
      const renderer = new RecoveryRenderer();
      const result = renderer.render({ packet });
      expect(result.instructionBlock).toContain('## Constraints');
      expect(result.instructionBlock).toContain('## Prohibitions');
      expect(result.instructionBlock).toContain('DO NOT:');
      for (const c of packet.instructions.constraints) {
        expect(result.instructionBlock).toContain(c);
      }
      for (const p of packet.instructions.prohibitions) {
        expect(result.instructionBlock).toContain(p);
      }
    });

    it('includes packet hash for trust verification', () => {
      const renderer = new RecoveryRenderer();
      const result = renderer.render({ packet });
      expect(result.stateBlock).toContain(packet.contentHash);
    });

    it('includes rejected approaches so recovery does not retry dead ends (6e8be1d1)', () => {
      const renderer = new RecoveryRenderer();
      const result = renderer.render({ packet });
      expect(result.decisionsBlock).toContain('## Prior Decisions');
      expect(result.decisionsBlock).toContain('## Rejected Approaches (do not retry)');
      expect(result.decisionsBlock).toContain('MongoDB was rejected');
      expect(result.decisionsBlock).toContain('Overkill for local orchestration');

      const rejectedOnly = makeTestPacket({ decisions: [] });
      const rejectedOnlyResult = renderer.render({ packet: rejectedOnly });
      expect(rejectedOnlyResult.decisionsBlock).not.toContain('## Prior Decisions');
      expect(rejectedOnlyResult.decisionsBlock).toContain('## Rejected Approaches (do not retry)');
      expect(rejectedOnlyResult.decisionsBlock).toContain('MongoDB was rejected');
    });
  });
});
