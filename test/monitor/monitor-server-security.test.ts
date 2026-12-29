/**
 * Monitor Server HTTP Security Tests (Insight 587b9ce7).
 *
 * Verifies loopback binding, strict loopback CORS allowlisting, per-startup
 * 256-bit bearer token auth, --read-only enforcement, bounded limit parsing,
 * and sanitized HTTP 500 error payloads.
 */

import { describe, it, expect, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import { existsSync, unlinkSync } from 'node:fs';
import { openDb, migrateDb } from '../../src/db/connection.js';
import { migrateHandoffSchema } from '../../src/handoff/store/handoff-sql.js';
import { HandoffStore } from '../../src/handoff/store/handoff-store.js';
import { QueueStore } from '../../src/handoff/queue/queue-store.js';
import { SupervisorStore } from '../../src/handoff/supervisor/supervisor-store.js';
import { RoutingStore } from '../../src/handoff/routing/routing-store.js';
import { FlowStore } from '../../src/handoff/flow/flow-store.js';
import { InterventionStore } from '../../src/handoff/intervention/intervention-store.js';
import { PolicyStore } from '../../src/handoff/policy/policy-store.js';
import { OutcomeStore } from '../../src/handoff/outcome/outcome-store.js';
import { CalibrationStore } from '../../src/handoff/calibration/calibration-store.js';
import { PromotionStore } from '../../src/handoff/promotion/promotion-store.js';
import { startMonitorServer, type MonitorServerHandle } from '../../src/monitor/server.js';
import { tempDbPath } from '../handoff/helpers.js';

function seedMigratedDb(dbPath: string): void {
  const db = openDb(dbPath);
  try {
    migrateDb(db);
    migrateHandoffSchema(db);
    new HandoffStore(db).migrate();
    new QueueStore(db).migrate();
    new SupervisorStore(db).migrate();
    new RoutingStore(db).migrate();
    new FlowStore(db).migrate();
    new InterventionStore(db).migrate();
    new PolicyStore(db).migrate();
    new OutcomeStore(db).migrate();
    new CalibrationStore(db).migrate();
    new PromotionStore(db).migrate();
  } finally {
    db.close();
  }
}

async function waitForListening(handle: MonitorServerHandle): Promise<number> {
  if (handle.server.listening) return handle.port;
  await new Promise<void>((resolve, reject) => {
    handle.server.once('listening', () => resolve());
    handle.server.once('error', reject);
  });
  return handle.port;
}

describe('Monitor Server Security', () => {
  const handles: MonitorServerHandle[] = [];
  const dbPaths: string[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      const h = handles.pop()!;
      await h.close();
    }
    while (dbPaths.length > 0) {
      const p = dbPaths.pop()!;
      for (const ext of ['', '-wal', '-shm']) {
        if (existsSync(p + ext)) {
          try { unlinkSync(p + ext); } catch { /* ignore */ }
        }
      }
    }
  });

  it('binds strictly to 127.0.0.1 by default and generates a 256-bit hex bearer token', async () => {
    const dbPath = tempDbPath();
    dbPaths.push(dbPath);
    seedMigratedDb(dbPath);

    const handle = startMonitorServer({ dbPath, port: 0 });
    handles.push(handle);
    const port = await waitForListening(handle);

    const addr = handle.server.address() as AddressInfo;
    expect(addr.address).toBe('127.0.0.1');
    expect(port).toBeGreaterThan(0);
    expect(handle.authToken).toMatch(/^[0-9a-f]{64}$/);
  });

  it('enforces Bearer token authentication across ALL /api/* GET and POST routes', async () => {
    const dbPath = tempDbPath();
    dbPaths.push(dbPath);
    seedMigratedDb(dbPath);

    const handle = startMonitorServer({ dbPath, port: 0 });
    handles.push(handle);
    const port = await waitForListening(handle);
    const base = `http://127.0.0.1:${port}`;

    // Unauthenticated GETs must return 401
    for (const path of ['/api/overview', '/api/queue', '/api/items/qi-1', '/api/lanes', '/api/lanes/reviewer', '/api/activity']) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(401);
    }

    // Wrong token must return 401
    const wrongRes = await fetch(`${base}/api/overview`, {
      headers: { Authorization: 'Bearer ' + '0'.repeat(64) },
    });
    expect(wrongRes.status).toBe(401);

    // Unauthenticated POST command routes must return 401
    for (const action of ['claim', 'release', 'defer', 'requeue', 'escalate', 'decide']) {
      const res = await fetch(`${base}/api/monitor/queue/qi-1/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operatorId: 'op-1', reason: 'test', action: 'approve' }),
      });
      expect(res.status).toBe(401);
    }

    // Valid Bearer token succeeds
    const okRes = await fetch(`${base}/api/overview`, {
      headers: { Authorization: `Bearer ${handle.authToken}` },
    });
    expect(okRes.status).toBe(200);
    const body = await okRes.json() as { lanes: unknown[] };
    expect(body.lanes).toHaveLength(4);
  });

  it('enforces strict loopback CORS allowlist and rejects foreign origins without ACAO header', async () => {
    const dbPath = tempDbPath();
    dbPaths.push(dbPath);
    seedMigratedDb(dbPath);

    const handle = startMonitorServer({ dbPath, port: 0 });
    handles.push(handle);
    const port = await waitForListening(handle);
    const base = `http://127.0.0.1:${port}`;

    // Disallowed foreign origin preflight
    const badPreflight = await fetch(`${base}/api/overview`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    expect(badPreflight.status).toBe(403);
    expect(badPreflight.headers.get('access-control-allow-origin')).toBeNull();

    // Disallowed foreign origin GET even with valid token
    const badGet = await fetch(`${base}/api/overview`, {
      headers: {
        Origin: 'https://evil.example',
        Authorization: `Bearer ${handle.authToken}`,
      },
    });
    expect(badGet.status).toBe(403);
    expect(badGet.headers.get('access-control-allow-origin')).toBeNull();

    // Allowed Vite dev loopback origin preflight
    const goodPreflight = await fetch(`${base}/api/overview`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://127.0.0.1:5173' },
    });
    expect(goodPreflight.status).toBe(204);
    expect(goodPreflight.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:5173');
    expect(goodPreflight.headers.get('access-control-allow-headers')).toContain('Authorization');
  });

  it('validates bounded limit query params and supports --read-only mode', async () => {
    const dbPath = tempDbPath();
    dbPaths.push(dbPath);
    seedMigratedDb(dbPath);

    const handle = startMonitorServer({ dbPath, port: 0, readOnly: true });
    handles.push(handle);
    const port = await waitForListening(handle);
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = { Authorization: `Bearer ${handle.authToken}` };

    // Invalid limits rejected with 400
    for (const badLimit of ['-5', '0', 'abc', '10.5']) {
      const resQueue = await fetch(`${base}/api/queue?limit=${encodeURIComponent(badLimit)}`, { headers: authHeaders });
      expect(resQueue.status).toBe(400);
      const resAct = await fetch(`${base}/api/activity?limit=${encodeURIComponent(badLimit)}`, { headers: authHeaders });
      expect(resAct.status).toBe(400);
    }

    // Valid large limit safely clamped and returns 200
    const okLimit = await fetch(`${base}/api/queue?limit=9999`, { headers: authHeaders });
    expect(okLimit.status).toBe(200);

    // Read-only mode blocks POST command routes with 403
    const postRes = await fetch(`${base}/api/monitor/queue/qi-1/claim`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ operatorId: 'op-1' }),
    });
    expect(postRes.status).toBe(403);
    const postJson = await postRes.json() as { ok: boolean; error: { code: string } };
    expect(postJson.ok).toBe(false);
    expect(postJson.error.code).toBe('read_only');
  });

  it('sanitizes HTTP 500 responses without leaking internal SQLite error messages', async () => {
    const dbPath = tempDbPath();
    dbPaths.push(dbPath);
    // Open & close an empty unmigrated DB in read-only mode so queries throw missing-table errors
    const db = openDb(dbPath);
    db.close();

    const handle = startMonitorServer({ dbPath, port: 0, readOnly: true });
    handles.push(handle);
    const port = await waitForListening(handle);
    const base = `http://127.0.0.1:${port}`;

    const res = await fetch(`${base}/api/overview`, {
      headers: { Authorization: `Bearer ${handle.authToken}` },
    });
    expect(res.status).toBe(500);
    const body = await res.json() as { error: string };
    expect(body).toEqual({ error: 'Internal server error' });
    expect(JSON.stringify(body)).not.toContain('no such table');
  });
});
