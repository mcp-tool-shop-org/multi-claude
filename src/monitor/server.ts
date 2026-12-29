/**
 * Control Plane Monitor — Authenticated local API server.
 *
 * Serves projected JSON views and operator command endpoints over loopback
 * (127.0.0.1 by default), guarded by strict loopback CORS and a per-startup
 * 256-bit bearer token. Supports an optional `--read-only` mode that blocks
 * POST command routes and opens SQLite read-only without running migrations.
 */

import express from 'express';
import rateLimit from 'express-rate-limit';
import type http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { openDb } from '../db/connection.js';
import { migrateHandoffSchema } from '../handoff/store/handoff-sql.js';
import { HandoffStore } from '../handoff/store/handoff-store.js';
import { QueueStore } from '../handoff/queue/queue-store.js';
import { SupervisorStore } from '../handoff/supervisor/supervisor-store.js';
import { RoutingStore } from '../handoff/routing/routing-store.js';
import { FlowStore } from '../handoff/flow/flow-store.js';
import { InterventionStore } from '../handoff/intervention/intervention-store.js';
import { PolicyStore } from '../handoff/policy/policy-store.js';
import { OutcomeStore } from '../handoff/outcome/outcome-store.js';
import { CalibrationStore } from '../handoff/calibration/calibration-store.js';
import { PromotionStore } from '../handoff/promotion/promotion-store.js';
import { queryOverview } from './queries/overview-query.js';
import { queryQueueList } from './queries/queue-query.js';
import { queryItemDetail } from './queries/item-detail-query.js';
import { queryLaneHealth, queryAllLaneHealth } from './queries/lane-health-query.js';
import { queryActivity } from './queries/activity-query.js';
import type { RoutingLane } from '../handoff/routing/types.js';
import { ALL_LANES } from '../handoff/routing/types.js';
import { executeClaimItem } from './commands/claim-item.js';
import { executeReleaseItem } from './commands/release-item.js';
import { executeDeferItem } from './commands/defer-item.js';
import { executeRequeueItem } from './commands/requeue-item.js';
import { executeEscalateItem } from './commands/escalate-item.js';
import { executeDecision } from './commands/decide-item.js';
import type {
  ClaimItemRequest, ReleaseItemRequest, DeferItemRequest,
  RequeueItemRequest, EscalateItemRequest, DecisionRequest,
} from './types.js';

export const DEFAULT_MONITOR_HOST = '127.0.0.1';
const MAX_QUERY_LIMIT = 500;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export interface MonitorServerOptions {
  dbPath: string;
  port: number;
  host?: string;
  staticDir?: string;
  authToken?: string;
  allowedOrigins?: string[];
  readOnly?: boolean;
  rateLimitWindowMs?: number;
  rateLimitMax?: number;
}

export interface MonitorServerHandle {
  server: http.Server;
  app: express.Express;
  host: string;
  port: number;
  authToken: string;
  readOnly: boolean;
  close: () => Promise<void>;
}

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.toLowerCase());
}

function resolveAuthToken(opts: MonitorServerOptions): string {
  const explicit = opts.authToken?.trim() || process.env.MULTI_CLAUDE_MONITOR_TOKEN?.trim();
  if (explicit) return explicit;
  return randomBytes(32).toString('hex');
}

function verifyBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const provided = authHeader.slice('Bearer '.length);
  const providedBuf = Buffer.from(provided, 'utf8');
  const expectedBuf = Buffer.from(expectedToken, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

function buildAllowedOrigins(port: number, configured?: string[]): Set<string> {
  const allowed = new Set<string>([
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    'http://127.0.0.1:5173',
    'http://localhost:5173',
  ]);
  if (configured) {
    for (const origin of configured) {
      if (origin && origin !== '*') {
        allowed.add(origin);
      }
    }
  }
  return allowed;
}

function parseBoundedLimit(raw: unknown): { ok: true; value?: number } | { ok: false; error: string } {
  if (raw === undefined || raw === '') {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    return { ok: false, error: `Invalid limit parameter: must be a positive integer (1..${MAX_QUERY_LIMIT})` };
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return { ok: false, error: `Invalid limit parameter: must be a positive integer (1..${MAX_QUERY_LIMIT})` };
  }
  return { ok: true, value: Math.min(parsed, MAX_QUERY_LIMIT) };
}

function openStores(dbPath: string, readOnly: boolean = false) {
  const db = openDb(dbPath, { readonly: readOnly });
  if (!readOnly) {
    migrateHandoffSchema(db);
  }

  const handoffStore = new HandoffStore(db);
  const queueStore = new QueueStore(db);
  const supervisorStore = new SupervisorStore(db);
  const routingStore = new RoutingStore(db);
  const flowStore = new FlowStore(db);
  const interventionStore = new InterventionStore(db);
  const policyStore = new PolicyStore(db);
  const outcomeStore = new OutcomeStore(db);
  const calibrationStore = new CalibrationStore(db);
  const promotionStore = new PromotionStore(db);

  if (!readOnly) {
    handoffStore.migrate();
    queueStore.migrate();
    supervisorStore.migrate();
    routingStore.migrate();
    flowStore.migrate();
    interventionStore.migrate();
    policyStore.migrate();
    outcomeStore.migrate();
    calibrationStore.migrate();
    promotionStore.migrate();
  }

  return {
    db, handoffStore, queueStore, supervisorStore, routingStore,
    flowStore, interventionStore, policyStore, outcomeStore,
    calibrationStore, promotionStore,
  };
}

export function createMonitorServer(opts: MonitorServerOptions): express.Express {
  const readOnly = opts.readOnly === true;
  const authToken = resolveAuthToken(opts);
  const stores = openStores(opts.dbPath, readOnly);
  const app = express();

  app.locals.authToken = authToken;
  app.locals.readOnly = readOnly;
  app.locals.closeStores = () => {
    try { stores.db.close(); } catch { /* ignore */ }
  };

  // JSON body parsing for command endpoints
  app.use(express.json());

  // Strict loopback CORS allowlist — reject foreign cross-origin preflight and API requests
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (!origin) {
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
      next();
      return;
    }

    const activePort = req.socket?.localPort ?? opts.port;
    const allowedOrigins = buildAllowedOrigins(activePort, opts.allowedOrigins);
    if (opts.port > 0 && opts.port !== activePort) {
      allowedOrigins.add(`http://127.0.0.1:${opts.port}`);
      allowedOrigins.add(`http://localhost:${opts.port}`);
    }

    if (!allowedOrigins.has(origin)) {
      res.status(403).json({ error: 'Origin not allowed' });
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    next();
  });

  // Rate-limit /api/* before bearer verification to prevent brute-force & DoS
  const apiRateLimiter = rateLimit({
    windowMs: opts.rateLimitWindowMs ?? 60_000,
    limit: opts.rateLimitMax ?? 600,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  });
  app.use('/api', apiRateLimiter);

  // Bearer token authentication on ALL /api/* GET and POST routes
  app.use('/api', (req, res, next) => {
    if (!verifyBearerToken(req.headers.authorization, authToken)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    if (readOnly && req.method !== 'GET' && req.method !== 'HEAD') {
      res.status(403).json({
        ok: false,
        error: { code: 'read_only', message: 'Monitor server is running in read-only mode' },
      });
      return;
    }
    next();
  });

  // ── API routes ──────────────────────────────────────────────────

  // Overview
  app.get('/api/overview', (_req, res) => {
    try {
      const snapshot = queryOverview(stores);
      res.json(snapshot);
    } catch (err) {
      console.error('[monitor] GET /api/overview error:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Queue list
  app.get('/api/queue', (req, res) => {
    try {
      const limitParsed = parseBoundedLimit(req.query.limit);
      if (!limitParsed.ok) {
        res.status(400).json({ error: limitParsed.error });
        return;
      }
      const filters = {
        lane: req.query.lane as RoutingLane | undefined,
        status: req.query.status as string | undefined,
        claimed: req.query.claimed !== undefined
          ? req.query.claimed === 'true'
          : undefined,
        hasOutcome: req.query.hasOutcome !== undefined
          ? req.query.hasOutcome === 'true'
          : undefined,
        limit: limitParsed.value,
      };
      const items = queryQueueList(stores, filters);
      res.json(items);
    } catch (err) {
      console.error('[monitor] GET /api/queue error:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Item detail
  app.get('/api/items/:queueItemId', (req, res) => {
    try {
      const detail = queryItemDetail(stores, req.params.queueItemId!);
      if (!detail) {
        res.status(404).json({ error: 'Item not found' });
        return;
      }
      res.json(detail);
    } catch (err) {
      console.error('[monitor] GET /api/items/:queueItemId error:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Lane health — all lanes
  app.get('/api/lanes', (_req, res) => {
    try {
      const lanes = queryAllLaneHealth(stores);
      res.json(lanes);
    } catch (err) {
      console.error('[monitor] GET /api/lanes error:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Lane health — single lane
  app.get('/api/lanes/:lane', (req, res) => {
    try {
      const lane = req.params.lane as RoutingLane;
      if (!ALL_LANES.includes(lane)) {
        res.status(400).json({ error: `Invalid lane: ${lane}` });
        return;
      }
      const health = queryLaneHealth(stores, lane);
      res.json(health);
    } catch (err) {
      console.error('[monitor] GET /api/lanes/:lane error:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Activity timeline
  app.get('/api/activity', (req, res) => {
    try {
      const limitParsed = parseBoundedLimit(req.query.limit);
      if (!limitParsed.ok) {
        res.status(400).json({ error: limitParsed.error });
        return;
      }
      const filters = {
        source: req.query.source as string | undefined,
        lane: req.query.lane as RoutingLane | undefined,
        limit: limitParsed.value,
        since: req.query.since as string | undefined,
      };
      const events = queryActivity(stores, filters as Parameters<typeof queryActivity>[1]);
      res.json(events);
    } catch (err) {
      console.error('[monitor] GET /api/activity error:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // ── Command routes (operator intents) ──────────────────────────

  // Claim
  app.post('/api/monitor/queue/:queueItemId/claim', (req, res) => {
    try {
      const body = req.body as ClaimItemRequest;
      if (!body?.operatorId) {
        res.status(400).json({ ok: false, error: { code: 'missing_field', message: 'operatorId is required' } });
        return;
      }
      const result = executeClaimItem(stores.queueStore, stores.supervisorStore, req.params.queueItemId!, body);
      res.status(result.ok ? 200 : 409).json(result);
    } catch (err) {
      console.error('[monitor] POST claim error:', err);
      res.status(500).json({ ok: false, error: { code: 'internal', message: 'Internal server error' } });
    }
  });

  // Release
  app.post('/api/monitor/queue/:queueItemId/release', (req, res) => {
    try {
      const body = req.body as ReleaseItemRequest;
      if (!body?.operatorId) {
        res.status(400).json({ ok: false, error: { code: 'missing_field', message: 'operatorId is required' } });
        return;
      }
      const result = executeReleaseItem(stores.queueStore, stores.supervisorStore, req.params.queueItemId!, body);
      res.status(result.ok ? 200 : 409).json(result);
    } catch (err) {
      console.error('[monitor] POST release error:', err);
      res.status(500).json({ ok: false, error: { code: 'internal', message: 'Internal server error' } });
    }
  });

  // Defer
  app.post('/api/monitor/queue/:queueItemId/defer', (req, res) => {
    try {
      const body = req.body as DeferItemRequest;
      if (!body?.operatorId || !body?.reason) {
        res.status(400).json({ ok: false, error: { code: 'missing_field', message: 'operatorId and reason are required' } });
        return;
      }
      const result = executeDeferItem(stores.supervisorStore, req.params.queueItemId!, body);
      res.status(result.ok ? 200 : 409).json(result);
    } catch (err) {
      console.error('[monitor] POST defer error:', err);
      res.status(500).json({ ok: false, error: { code: 'internal', message: 'Internal server error' } });
    }
  });

  // Requeue
  app.post('/api/monitor/queue/:queueItemId/requeue', (req, res) => {
    try {
      const body = req.body as RequeueItemRequest;
      if (!body?.operatorId) {
        res.status(400).json({ ok: false, error: { code: 'missing_field', message: 'operatorId is required' } });
        return;
      }
      const result = executeRequeueItem(stores.queueStore, stores.supervisorStore, req.params.queueItemId!, body);
      res.status(result.ok ? 200 : 409).json(result);
    } catch (err) {
      console.error('[monitor] POST requeue error:', err);
      res.status(500).json({ ok: false, error: { code: 'internal', message: 'Internal server error' } });
    }
  });

  // Escalate
  app.post('/api/monitor/queue/:queueItemId/escalate', (req, res) => {
    try {
      const body = req.body as EscalateItemRequest;
      if (!body?.operatorId || !body?.reason) {
        res.status(400).json({ ok: false, error: { code: 'missing_field', message: 'operatorId and reason are required' } });
        return;
      }
      const result = executeEscalateItem(stores.supervisorStore, req.params.queueItemId!, body);
      res.status(result.ok ? 200 : 409).json(result);
    } catch (err) {
      console.error('[monitor] POST escalate error:', err);
      res.status(500).json({ ok: false, error: { code: 'internal', message: 'Internal server error' } });
    }
  });

  // Decide (Phase 13C)
  app.post('/api/monitor/queue/:queueItemId/decide', (req, res) => {
    try {
      const body = req.body as DecisionRequest;
      if (!body?.operatorId || !body?.action || !body?.reason) {
        res.status(400).json({ ok: false, error: { code: 'missing_field', message: 'operatorId, action, and reason are required' } });
        return;
      }
      const result = executeDecision(
        stores.handoffStore, stores.queueStore, stores.supervisorStore,
        req.params.queueItemId!, body,
      );
      res.status(result.ok ? 200 : 409).json(result);
    } catch (err) {
      console.error('[monitor] POST decide error:', err);
      res.status(500).json({ ok: false, error: { code: 'internal', message: 'Internal server error' } });
    }
  });

  // ── Static files (for production build) ─────────────────────────

  if (opts.staticDir) {
    app.use(express.static(opts.staticDir));
    // SPA fallback
    app.get('*', (_req, res) => {
      res.sendFile(path.join(opts.staticDir!, 'index.html'));
    });
  }

  return app;
}

export function startMonitorServer(opts: MonitorServerOptions): MonitorServerHandle {
  const host = opts.host ?? DEFAULT_MONITOR_HOST;
  const readOnly = opts.readOnly === true;

  if (!isLoopbackHost(host)) {
    console.warn(`[monitor] WARNING: Binding Control Plane Monitor to non-loopback host '${host}'. This exposes the monitor API beyond localhost.`);
  }

  const app = createMonitorServer({ ...opts, host, readOnly });
  const authToken = app.locals.authToken as string;
  const closeStores = app.locals.closeStores as (() => void) | undefined;

  const server = app.listen(opts.port, host, () => {
    const addr = server.address();
    const boundPort = typeof addr === 'object' && addr ? addr.port : opts.port;
    const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
    const modeLabel = readOnly ? 'read-only' : 'read-write';
    console.log(`Control Plane Monitor (${modeLabel}) running at http://${displayHost}:${boundPort}/#token=${authToken}`);
    console.log(`  DB: ${opts.dbPath}`);
    console.log(`  API: http://${displayHost}:${boundPort}/api/overview (Authorization: Bearer <token>)`);
  });

  const handle: MonitorServerHandle = {
    server,
    app,
    host,
    get port(): number {
      const addr = server.address();
      return typeof addr === 'object' && addr ? addr.port : opts.port;
    },
    authToken,
    readOnly,
    close: () => new Promise<void>((resolveClose, rejectClose) => {
      server.close((err) => {
        closeStores?.();
        if (err) rejectClose(err);
        else resolveClose();
      });
    }),
  };

  return handle;
}
