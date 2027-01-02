import './src/server/loadDevEnv.ts';
import crypto from 'crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import http from 'http';
import net from 'net';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  generateWindows11Artifacts,
  toStructuredWindows11Artifacts,
} from './src/server/mintlayerRpc.ts';
import {
  buildColdDecommissionDeepLink,
  hasReverseProxyForwardingHeaders,
  isAllowedCompanionHostHeader,
  isAllowedCompanionRemoteAddress,
  type PoolOpsCompanionService,
  registerPoolOpsCompanionRoutes,
  renderQrDataUrlSafe,
  sanitizeCompanionBaseUrl,
  validateCompanionReverseProxyHeaders,
} from './src/server/companionInterop.ts';
import { OrchestratorEngine } from './src/server/orchestratorEngine.ts';
import { parseStrictStableAppSemver } from './src/shared/appUpdateNotice.ts';
import {
  MAX_GLOBAL_FLEET_POOLS,
  type DesktopPowerEventPayload,
  type DesktopPowerEventType,
  type HoldDurationOption,
  type PersistedSafeguardsPreferences,
  type ResourceGuardScalingTier,
  type ShutdownMode,
  type UpsPowerGuardConfig,
  type WatchdogConfig,
} from './src/shared/types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
// Hardcode strict 127.0.0.1 loopback binding for main desktop HUD (GEMINI.md Invariant #1).
// Never allow ML_DESKTOP_BIND_HOST to expose the desktop HUD or vault routes on 0.0.0.0.
const REQUESTED_BIND_HOST = (process.env.ML_DESKTOP_BIND_HOST || '').trim();
if (REQUESTED_BIND_HOST && REQUESTED_BIND_HOST !== '127.0.0.1') {
  console.warn(
    `[ML-PoolOps] Ignoring non-loopback ML_DESKTOP_BIND_HOST="${REQUESTED_BIND_HOST}"; enforcing strict 127.0.0.1 bind.`
  );
}
const BIND_HOST = '127.0.0.1';

// Capture per-boot Electron session secret into private memory and scrub process.env immediately
// so child processes (powershell, w32tm, tailscale) never inherit the desktop session token.
// Fail closed on short tokens (<32 chars); if unset in standalone/dev mode, auto-generate an
// ephemeral 256-bit random boot token instead of disabling desktop API authentication.
const RAW_DESKTOP_SESSION_TOKEN = (process.env.ML_DESKTOP_SESSION_TOKEN || '').trim();
delete process.env.ML_DESKTOP_SESSION_TOKEN;
if (RAW_DESKTOP_SESSION_TOKEN.length > 0 && RAW_DESKTOP_SESSION_TOKEN.length < 32) {
  console.error(
    '[ML-PoolOps] Fatal: ML_DESKTOP_SESSION_TOKEN must be at least 32 characters. Refusing fail-open startup.'
  );
  process.exit(1);
}
const DESKTOP_SESSION_TOKEN =
  RAW_DESKTOP_SESSION_TOKEN.length >= 32
    ? RAW_DESKTOP_SESSION_TOKEN
    : crypto.randomBytes(32).toString('hex');

const LOOPBACK_HOST_HEADER_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
const ALLOWED_DESKTOP_ORIGINS = new Set([
  new URL(`http://127.0.0.1:${PORT}`).origin,
  new URL(`http://localhost:${PORT}`).origin,
  new URL(`http://[::1]:${PORT}`).origin,
]);
const MAX_SIGNED_TX_HEX_LEN = 200_000;

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

process.on('unhandledRejection', (reason) => {
  console.error('[ML-PoolOps] Unhandled promise rejection:', reason);
});
const PRODUCTION_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

function createRouteRateLimiter(opts: {
  maxRequests: number;
  windowMs: number;
  label: string;
}): (req: Request, res: Response, next: NextFunction) => void {
  const buckets = new Map<string, { count: number; resetAtMs: number }>();
  const MAX_BUCKETS = 256;
  return (req: Request, res: Response, next: NextFunction): void => {
    // H19: Normalize route path to lowercase and collapse parameterized pool IDs so Express 4's
    // case-insensitive router and per-ID paths cannot bypass rate limits or exhaust memory.
    const rawRoutePath =
      req.route && typeof req.route.path === 'string'
        ? `${req.baseUrl || ''}${req.route.path}`
        : `${req.baseUrl || ''}${req.path || '/'}`;
    const normalizedPath = rawRoutePath
      .toLowerCase()
      .replace(/\/+$/, '')
      .replace(
        /\/api\/pools\/[^/]+\/(action|policy|top-up-self-delegation|unstake-self-delegation)$/,
        '/api/pools/:poolid/$1'
      );
    const key = `${req.socket.remoteAddress || 'local'}:${opts.label}:${normalizedPath || '/'}`;
    const now = Date.now();
    if (buckets.size >= MAX_BUCKETS) {
      for (const [k, b] of buckets) {
        if (now >= b.resetAtMs) buckets.delete(k);
      }
      // Hard LRU/FIFO eviction even if all buckets are still unexpired
      while (buckets.size >= MAX_BUCKETS) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey === undefined) break;
        buckets.delete(oldestKey);
      }
    }
    const bucket = buckets.get(key);
    if (!bucket || now >= bucket.resetAtMs) {
      buckets.set(key, { count: 1, resetAtMs: now + opts.windowMs });
      next();
      return;
    }
    bucket.count += 1;
    if (bucket.count > opts.maxRequests) {
      const retrySec = Math.max(1, Math.ceil((bucket.resetAtMs - now) / 1000));
      res.setHeader('Retry-After', String(retrySec));
      res.status(429).json({
        error: `Too many ${opts.label} requests. Please wait ${retrySec}s before trying again.`,
      });
      return;
    }
    next();
  };
}

const enforceVaultActionRateLimit = createRouteRateLimiter({
  maxRequests: 12,
  windowMs: 60_000,
  label: 'vault security',
});

const enforcePoolCreationRateLimit = createRouteRateLimiter({
  maxRequests: 5,
  windowMs: 60_000,
  label: 'pool creation',
});

const enforceColdDecommRateLimit = createRouteRateLimiter({
  maxRequests: 6,
  windowMs: 60_000,
  label: 'cold decommission',
});

const enforcePoolDecommActionRateLimit = createRouteRateLimiter({
  maxRequests: 6,
  windowMs: 60_000,
  label: 'permanent pool decommission',
});

const enforceTopUpRateLimit = createRouteRateLimiter({
  maxRequests: 10,
  windowMs: 60_000,
  label: 'self-delegation top-up',
});

const enforceUnstakeRateLimit = createRouteRateLimiter({
  maxRequests: 10,
  windowMs: 60_000,
  label: 'self-delegation unstake',
});

const enforceFleetStakingRateLimit = createRouteRateLimiter({
  maxRequests: 12,
  windowMs: 60_000,
  label: 'fleet staking',
});

// Rate limiter for OS-process-spawning & external-probe routes (M16)
const enforceOsProbeRateLimit = createRouteRateLimiter({
  maxRequests: 10,
  windowMs: 60_000,
  label: 'system probe',
});

function timingSafeTokenMatch(expected: string, supplied: string): boolean {
  if (!expected || !supplied) return false;
  const expectedBuf = Buffer.from(expected, 'utf8');
  const suppliedBuf = Buffer.from(supplied, 'utf8');
  if (expectedBuf.length !== suppliedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, suppliedBuf);
}

const engine = new OrchestratorEngine();

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));

  // Hardened HTTP security headers for local desktop HUD
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    if (process.env.NODE_ENV === 'production' && !req.path.startsWith('/api/')) {
      res.setHeader('Content-Security-Policy', PRODUCTION_CSP);
    }
    next();
  });

  let companionService: PoolOpsCompanionService | null = null;

  // 1. Loopback Socket & Anti-DNS-Rebinding Host Header Lockdown for all routes
  app.use((req, res, next) => {
    const isCompanionPath =
      req.path === '/api/poolops/v1' || req.path.startsWith('/api/poolops/v1/');
    if (isCompanionPath) {
      if (!isAllowedCompanionRemoteAddress(req.socket?.remoteAddress)) {
        res.status(403).json({
          schema_version: 1,
          ok: false,
          error: 'Forbidden client IP address on companion API route.',
        });
        return;
      }
      if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
        res.status(403).json({
          schema_version: 1,
          ok: false,
          error: 'Browser Origin / Sec-Fetch-Site requests are forbidden on companion API routes.',
        });
        return;
      }
      const allowedHost = companionService
        ? companionService.isAllowedHostHeader(req.headers.host)
        : isAllowedCompanionHostHeader(req.headers.host);
      if (!allowedHost) {
        res.status(403).json({
          schema_version: 1,
          error: 'Forbidden Host header on companion API route.',
        });
        return;
      }
      const proxyCheck = validateCompanionReverseProxyHeaders(
        req.headers.host,
        req.headers,
        companionService ? companionService.getCustomTunnelUrl() : null
      );
      if (!proxyCheck.ok) {
        res.status(403).json({
          schema_version: 1,
          ok: false,
          error: proxyCheck.error,
        });
        return;
      }
      next();
      return;
    }

    // M6: Reject any request carrying reverse-proxy forwarding headers on desktop HUD routes
    // so a Host-rewriting reverse proxy targeting port 3000 can NEVER serve static HUD HTML/JS.
    if (hasReverseProxyForwardingHeaders(req.headers)) {
      res.status(403).json({
        error: 'Reverse-proxied requests are forbidden on desktop HUD routes.',
      });
      return;
    }

    // Never trust X-Forwarded-Host; strictly enforce loopback Host to defeat browser DNS-rebinding attacks
    const rawHost = String(req.headers.host || '').trim();
    if (!rawHost || !LOOPBACK_HOST_HEADER_RE.test(rawHost)) {
      res.status(403).json({
        error: 'Forbidden Host header (anti-DNS-rebinding protection).',
      });
      return;
    }

    next();
  });

  // 2. Global Desktop API Authentication, Same-Origin, Fetch-Metadata & CSRF Header Guard
  app.use('/api', (req, res, next) => {
    if (req.path === '/poolops/v1' || req.path.startsWith('/poolops/v1/')) {
      next();
      return;
    }

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');

    // Restrict ALL desktop /api/* requests (including GET) strictly to same-origin / none / non-browser
    const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    if (secFetchSite !== '' && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      res.status(403).json({ error: 'Cross-site or cross-port browser request rejected for security.' });
      return;
    }

    const origin = req.headers.origin;
    if (origin) {
      try {
        const parsedOrigin = new URL(origin);
        if (parsedOrigin.protocol !== 'http:' || !ALLOWED_DESKTOP_ORIGINS.has(parsedOrigin.origin)) {
          res.status(403).json({ error: 'Cross-origin desktop API request rejected for security.' });
          return;
        }
      } catch {
        res.status(403).json({ error: 'Invalid request origin header.' });
        return;
      }
    }

    // Always enforce the ephemeral 256-bit desktop session token (fail closed — never disabled)
    const suppliedToken = String(req.headers['x-poolops-desktop-token'] || '').trim();
    if (!timingSafeTokenMatch(DESKTOP_SESSION_TOKEN, suppliedToken)) {
      res.status(401).json({
        error: 'Unauthorized desktop session. Access is restricted to the active ML-PoolOps window.',
      });
      return;
    }

    // Require custom X-PoolOps-HUD header on all mutating desktop routes to block simple HTML/fetch CSRF
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
      if (String(req.headers['x-poolops-hud'] || '').trim() !== '1') {
        res.status(403).json({
          error: 'Missing required X-PoolOps-HUD anti-CSRF header.',
        });
        return;
      }
    }

    next();
  });

  companionService = registerPoolOpsCompanionRoutes(app, engine, PORT);
  const activeCompanionService = companionService;
  engine.setCompanionCallbackBaseUrlResolver(() => activeCompanionService.getPreferredExternalBaseUrl());
  engine.setOperationalEventPublisher((ev) => activeCompanionService.publishOperationalEvent(ev));
  engine.setCompanionPairedChecker(() => activeCompanionService.getPairedDeviceCount() > 0);

  // 1. Full Orchestrator State Snapshot
  app.get('/api/state', (_req, res) => {
    res.json(engine.getState());
  });

  // 2. Refresh Mintlayer Mainnet Indexer Probe
  app.post(
    '/api/indexer/refresh',
    asyncHandler(async (_req, res) => {
      await engine.refreshMainnetIndexer();
      res.json(engine.getState());
    })
  );

  // 3. Autopilot Toggle & In-App Mintlayer Core DaemonManager
  app.post('/api/autopilot', (req, res) => {
    const enabled = Boolean(req.body?.enabled);
    const result = engine.setAutopilot(enabled);
    if (!result.ok) {
      res.status(409).json({ error: result.error, state: engine.getState() });
      return;
    }
    res.json(engine.getState());
  });

  app.get('/api/daemons/status', (_req, res) => {
    res.json({ ok: true, daemonManager: engine.daemonManager.getState() });
  });

  app.post('/api/daemons/install', (req, res) => {
    if (engine.daemonManager.isBusy()) {
      res.status(409).json({
        error: 'Another Mintlayer Core operation is already in progress.',
        state: engine.getState(),
      });
      return;
    }
    const dmState = engine.daemonManager.getState();
    if (!dmState.installSupported) {
      res.status(400).json({
        error: '1-click Mintlayer Core installation is supported on Windows 11 hosts.',
        state: engine.getState(),
      });
      return;
    }
    if (
      dmState.adoptedExternalNode ||
      dmState.adoptedExternalWallet ||
      dmState.externalWatchdogDetected
    ) {
      res.status(409).json({
        error:
          'Stop your external Mintlayer daemon or PowerShell watchdog before installing or updating binaries in-app.',
        state: engine.getState(),
      });
      return;
    }
    const autoStart = req.body?.autoStart !== false;
    void engine.daemonManager.installCore({ autoStart }).catch(() => undefined);
    res.json(engine.getState());
  });

  app.post('/api/daemons/start', (_req, res) => {
    if (engine.daemonManager.isBusy()) {
      res.status(409).json({
        error: 'Another Mintlayer Core operation is already in progress.',
        state: engine.getState(),
      });
      return;
    }
    // M24: Perform synchronous live disk probe before checking emergency brake so a full SSD
    // cannot slip past an 8-second post-boot hysteresis window.
    engine.pcResourceGuard.refreshDiskProbeSyncIfPending();
    if (engine.pcResourceGuard.getState().lowDiskBrake.emergencyBrakeActive) {
      res.status(409).json({
        error:
          'Cannot start Mintlayer Node: less than 5 GB SSD free space (Low-Disk Emergency Brake active).',
        state: engine.getState(),
      });
      return;
    }
    if (engine.startupController.getAuthMode() === 'user_pass') {
      res.status(409).json({
        error:
          'In-app managed daemons require cookie_file RPC auth. Switch Wallet RPC Auth to cookie_file in Advanced settings.',
        state: engine.getState(),
      });
      return;
    }
    void engine.daemonManager.start().catch(() => undefined);
    res.json(engine.getState());
  });

  app.post('/api/daemons/stop', (_req, res) => {
    void engine.daemonManager
      .stop({ clearDesiredRunning: true, reason: 'Operator clicked Stop Node' })
      .catch(() => undefined);
    res.json(engine.getState());
  });

  app.post('/api/daemons/restart', (_req, res) => {
    const dmState = engine.daemonManager.getState();
    if (
      dmState.status === 'downloading' ||
      dmState.status === 'verifying' ||
      dmState.status === 'extracting' ||
      dmState.status === 'stopping'
    ) {
      res.status(409).json({
        error: 'Wait for the current Mintlayer Core install or shutdown operation to finish first.',
        state: engine.getState(),
      });
      return;
    }
    if (!dmState.installed) {
      res.status(409).json({
        error: 'Mintlayer Core is not installed yet.',
        state: engine.getState(),
      });
      return;
    }
    if (dmState.externalWatchdogDetected) {
      res.status(409).json({
        error:
          'External PowerShell watchdog is active. Stop the external watchdog before restarting daemons in-app.',
        state: engine.getState(),
      });
      return;
    }
    engine.pcResourceGuard.refreshDiskProbeSyncIfPending();
    if (engine.pcResourceGuard.getState().lowDiskBrake.emergencyBrakeActive) {
      res.status(409).json({
        error:
          'Cannot restart Mintlayer Node: less than 5 GB SSD free space (Low-Disk Emergency Brake active).',
        state: engine.getState(),
      });
      return;
    }
    if (engine.startupController.getAuthMode() === 'user_pass') {
      res.status(409).json({
        error:
          'In-app managed daemons require cookie_file RPC auth. Switch Wallet RPC Auth to cookie_file in Advanced settings.',
        state: engine.getState(),
      });
      return;
    }
    void engine.daemonManager
      .restart({ reason: 'Operator clicked Restart Node Safely' })
      .catch(() => undefined);
    res.json(engine.getState());
  });

  app.post('/api/daemons/dismiss-unlock-notice', (_req, res) => {
    engine.daemonManager.dismissWalletUnlockNotice();
    res.json(engine.getState());
  });

  // 4. Global Fleet & Profit Optimizer Config
  app.post(
    '/api/config',
    asyncHandler(async (req, res) => {
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ error: 'Request body must be a JSON object.' });
        return;
      }
      const validated: Partial<{
        targetPoolCount: number;
        defaultPledgeMl: number;
        defaultSelfDelegationMl: number;
        defaultCostPerBlockMl: number;
        defaultMarginRatioPct: number;
        defaultOversaturationThresholdPct: number;
        defaultHoldPolicy: HoldDurationOption;
        referenceMlUsdPrice: number;
        priceSourceNote: string;
        targetMonthlyProfitMl: number;
        targetMonthlyProfitUsd: number;
      }> = {};

      if (body.targetPoolCount !== undefined) {
        const v = Number(body.targetPoolCount);
        if (!Number.isFinite(v) || v < 0 || v > MAX_GLOBAL_FLEET_POOLS) {
          res.status(400).json({
            error: `targetPoolCount must be a finite number between 0 and ${MAX_GLOBAL_FLEET_POOLS}.`,
          });
          return;
        }
        validated.targetPoolCount = Math.round(v);
      }
      if (body.defaultPledgeMl !== undefined) {
        const v = Number(body.defaultPledgeMl);
        if (!Number.isFinite(v) || v < 40_000 || v > 100_000_000) {
          res.status(400).json({
            error: 'defaultPledgeMl must be a finite number >= 40,000 ML.',
          });
          return;
        }
        validated.defaultPledgeMl = Math.round(v);
      }
      if (body.defaultSelfDelegationMl !== undefined) {
        const v = Number(body.defaultSelfDelegationMl);
        if (!Number.isFinite(v) || v < 0 || v > 100_000_000) {
          res.status(400).json({
            error: 'defaultSelfDelegationMl must be a finite number >= 0 ML.',
          });
          return;
        }
        validated.defaultSelfDelegationMl = v;
      }
      if (body.defaultCostPerBlockMl !== undefined) {
        const v = Number(body.defaultCostPerBlockMl);
        if (!Number.isFinite(v) || v < 0 || v > 100) {
          res.status(400).json({
            error: 'defaultCostPerBlockMl must be a finite number between 0 and 100 ML.',
          });
          return;
        }
        validated.defaultCostPerBlockMl = v;
      }
      if (body.defaultMarginRatioPct !== undefined) {
        const v = Number(body.defaultMarginRatioPct);
        if (!Number.isFinite(v) || v < 0 || v > 100) {
          res.status(400).json({
            error: 'defaultMarginRatioPct must be a finite number between 0 and 100%.',
          });
          return;
        }
        validated.defaultMarginRatioPct = v;
      }
      if (body.defaultOversaturationThresholdPct !== undefined) {
        const v = Number(body.defaultOversaturationThresholdPct);
        if (!Number.isFinite(v) || v < 80 || v > 200) {
          res.status(400).json({
            error: 'defaultOversaturationThresholdPct must be a finite number between 80 and 200%.',
          });
          return;
        }
        validated.defaultOversaturationThresholdPct = v;
      }
      if (body.referenceMlUsdPrice !== undefined) {
        const v = Number(body.referenceMlUsdPrice);
        if (!Number.isFinite(v) || v < 0.0001 || v > 100_000) {
          res.status(400).json({
            error: 'referenceMlUsdPrice must be a valid positive USD price.',
          });
          return;
        }
        validated.referenceMlUsdPrice = v;
      }
      if (body.targetMonthlyProfitMl !== undefined) {
        const v = Number(body.targetMonthlyProfitMl);
        if (!Number.isFinite(v) || v < 0 || v > 100_000_000) {
          res.status(400).json({
            error: 'targetMonthlyProfitMl must be a finite number >= 0 ML.',
          });
          return;
        }
        validated.targetMonthlyProfitMl = v;
      }
      if (body.targetMonthlyProfitUsd !== undefined) {
        const v = Number(body.targetMonthlyProfitUsd);
        if (!Number.isFinite(v) || v < 0 || v > 1_000_000_000) {
          res.status(400).json({
            error: 'targetMonthlyProfitUsd must be a finite number between 0 and 1,000,000,000 USD.',
          });
          return;
        }
        validated.targetMonthlyProfitUsd = v;
      }
      if (body.priceSourceNote !== undefined) {
        if (typeof body.priceSourceNote !== 'string') {
          res.status(400).json({
            error: 'priceSourceNote must be a string.',
          });
          return;
        }
        const trimmedNote = body.priceSourceNote.trim();
        if (trimmedNote.length > 0) {
          validated.priceSourceNote = trimmedNote.slice(0, 240);
        }
      }
      if (body.defaultHoldPolicy !== undefined) {
        const hp = body.defaultHoldPolicy;
        if (!hp || typeof hp !== 'object' || Array.isArray(hp)) {
          res.status(400).json({ error: 'defaultHoldPolicy must be a valid hold policy object.' });
          return;
        }
        if (hp.type === 'indefinite') {
          validated.defaultHoldPolicy = { type: 'indefinite' };
        } else if (hp.type === 'days') {
          const days = Number(hp.days);
          if (!Number.isFinite(days) || days < 1 || days > 365) {
            res.status(400).json({
              error: 'defaultHoldPolicy.days must be a finite number between 1 and 365.',
            });
            return;
          }
          validated.defaultHoldPolicy = { type: 'days', days: Math.round(days) };
        } else {
          res.status(400).json({
            error: 'defaultHoldPolicy.type must be "indefinite" or "days".',
          });
          return;
        }
      }

      const result = await engine.updateGlobalConfig(validated);
      if (!result.ok) {
        res.status(409).json({ error: result.error, state: engine.getState() });
        return;
      }
      res.json(engine.getState());
    })
  );

  app.post(
    '/api/config/apply-optimal',
    asyncHandler(async (_req, res) => {
      await engine.applyOptimalPreset();
      res.json(engine.getState());
    })
  );

  app.post(
    '/api/config/apply-fair-market',
    asyncHandler(async (_req, res) => {
      await engine.applyFairMarketPreset();
      res.json(engine.getState());
    })
  );

  // 4a. Confirmed Explicit Mainnet Pool Creation (decoupled from /api/config parameter sync)
  app.post(
    '/api/mainnet/create-pool',
    enforcePoolCreationRateLimit,
    asyncHandler(async (req, res) => {
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body) || body.confirmMainnetCreate !== true) {
        res.status(400).json({
          error:
            'Explicit Mainnet deployment confirmation (confirmMainnetCreate: true) is required before locking real ML.',
        });
        return;
      }

      const opts: {
        count?: number;
        pledgeMl?: number;
        selfDelegationMl?: number;
        costPerBlockMl?: number;
        marginRatioPct?: number;
      } = {};

      if (body.count !== undefined) {
        const v = Number(body.count);
        if (!Number.isFinite(v) || !Number.isInteger(v) || v < 1 || v > 25) {
          res.status(400).json({
            error: 'count must be an integer between 1 and 25.',
          });
          return;
        }
        opts.count = v;
      }
      if (body.pledgeMl !== undefined) {
        const v = Number(body.pledgeMl);
        if (!Number.isFinite(v) || v < 40_000 || v > 100_000_000) {
          res.status(400).json({
            error: 'pledgeMl must be a finite number >= 40,000 ML.',
          });
          return;
        }
        opts.pledgeMl = v;
      }
      if (body.selfDelegationMl !== undefined) {
        const v = Number(body.selfDelegationMl);
        if (!Number.isFinite(v) || v < 0 || v > 100_000_000) {
          res.status(400).json({
            error: 'selfDelegationMl must be a finite number >= 0 ML.',
          });
          return;
        }
        opts.selfDelegationMl = v;
      }
      if (body.costPerBlockMl !== undefined) {
        const v = Number(body.costPerBlockMl);
        if (!Number.isFinite(v) || v < 0 || v > 100) {
          res.status(400).json({
            error: 'costPerBlockMl must be a finite number between 0 and 100 ML.',
          });
          return;
        }
        opts.costPerBlockMl = v;
      }
      if (body.marginRatioPct !== undefined) {
        const v = Number(body.marginRatioPct);
        if (!Number.isFinite(v) || v < 0 || v > 100) {
          res.status(400).json({
            error: 'marginRatioPct must be a finite number between 0 and 100%.',
          });
          return;
        }
        opts.marginRatioPct = v;
      }

      const result = await engine.createMainnetPoolConfirmed(opts);
      if (!result.ok) {
        const statusCode =
          result.error && /guard|limit|brake|busy|locked|already|mode/i.test(result.error)
            ? 409
            : 400;
        res.status(statusCode).json({
          error: result.error || 'Mainnet pool creation failed.',
          state: result.state,
        });
        return;
      }
      res.json(result.state);
    })
  );

  // 4b. Reward Strategy Mode Switcher (Sweep to Main Wallet vs Hold & Accumulate Auto-Grow)
  app.post('/api/reward-strategy', (req, res) => {
    const body = req.body;
    // M13: Strictly reject non-objects / arrays and enforce finite upper bounds on all numeric thresholds
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'Reward strategy payload must be a JSON object.' });
      return;
    }
    const parseStrictNumeric = (raw: unknown): number | null => {
      if (
        raw === null ||
        raw === '' ||
        typeof raw === 'boolean' ||
        Array.isArray(raw) ||
        typeof raw === 'object'
      ) {
        return null;
      }
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    };
    const partial: {
      mode?: 'sweep_to_wallet' | 'hold_and_accumulate' | 'auto_fill_pools';
      maxPoolCap?: number;
      sweepThresholdMl?: number;
      harvestThresholdMl?: number;
      harvestThresholdUsd?: number;
      harvestPreset?: 'frequent_25_usd' | 'balanced_100_usd' | 'batch_500_usd' | 'custom';
      customLaunchThresholdMl?: number;
      customLaunchThresholdUsd?: number;
      launchSelfDelegationMl?: number;
      launchPreset?: 'fastest_25_usd' | 'balanced_1000_usd' | 'peak_match_40k' | 'custom';
      launchBehavior?: 'auto_launch' | 'manual_hold';
      confirmAutoLaunch?: boolean;
      autoAdjustWithPrice?: boolean;
      baseMlUsdPrice?: number;
      autoFillTargetSaturationPct?: number;
      autoFillPoolSelection?: 'lowest_saturation' | 'selected_pool';
      autoFillTargetPoolId?: string | null;
      autoFillMinBatchMl?: number;
      autoTrimExcessSelfDelegationEnabled?: boolean;
      autoTrimThresholdMl?: number;
    } = {};

    if (body.mode !== undefined) {
      if (
        body.mode !== 'sweep_to_wallet' &&
        body.mode !== 'hold_and_accumulate' &&
        body.mode !== 'auto_fill_pools'
      ) {
        res.status(400).json({
          error:
            'Invalid reward strategy mode. Allowed: "sweep_to_wallet", "hold_and_accumulate", or "auto_fill_pools".',
        });
        return;
      }
      partial.mode = body.mode;
    }

    if (body.maxPoolCap !== undefined) {
      const cap = parseStrictNumeric(body.maxPoolCap);
      if (cap === null || cap < 1 || cap > MAX_GLOBAL_FLEET_POOLS) {
        res
          .status(400)
          .json({ error: `maxPoolCap must be a number between 1 and ${MAX_GLOBAL_FLEET_POOLS}.` });
        return;
      }
      partial.maxPoolCap = Math.round(cap);
    }

    if (body.sweepThresholdMl !== undefined) {
      const thr = parseStrictNumeric(body.sweepThresholdMl);
      if (thr === null || thr < 0.5 || thr > 10_000_000) {
        res.status(400).json({ error: 'sweepThresholdMl must be between 0.5 and 10,000,000 ML.' });
        return;
      }
      partial.sweepThresholdMl = thr;
    }

    if (body.harvestPreset !== undefined) {
      const validHarvestPresets = [
        'frequent_25_usd',
        'balanced_100_usd',
        'batch_500_usd',
        'custom',
      ];
      if (!validHarvestPresets.includes(body.harvestPreset)) {
        res.status(400).json({ error: 'Invalid harvestPreset.' });
        return;
      }
      partial.harvestPreset = body.harvestPreset;
    }

    if (body.harvestThresholdMl !== undefined) {
      const hthr = parseStrictNumeric(body.harvestThresholdMl);
      if (hthr === null || hthr < 1 || hthr > 10_000_000) {
        res.status(400).json({ error: 'harvestThresholdMl must be between 1 and 10,000,000 ML.' });
        return;
      }
      partial.harvestThresholdMl = hthr;
    }

    if (body.harvestThresholdUsd !== undefined) {
      const husd = parseStrictNumeric(body.harvestThresholdUsd);
      if (husd === null || husd <= 0 || husd > 10_000_000) {
        res.status(400).json({ error: 'harvestThresholdUsd must be between $0.01 and $10,000,000.' });
        return;
      }
      partial.harvestThresholdUsd = husd;
    }

    if (body.launchPreset !== undefined) {
      const validLaunchPresets = [
        'fastest_25_usd',
        'balanced_1000_usd',
        'peak_match_40k',
        'custom',
      ];
      if (!validLaunchPresets.includes(body.launchPreset)) {
        res.status(400).json({ error: 'Invalid launchPreset.' });
        return;
      }
      partial.launchPreset = body.launchPreset;
    }

    if (body.customLaunchThresholdMl !== undefined) {
      const lthr = parseStrictNumeric(body.customLaunchThresholdMl);
      if (lthr === null || lthr < 40_000 || lthr > 100_000_000) {
        res.status(400).json({
          error:
            'customLaunchThresholdMl must be between 40,000 ML (Mintlayer pledge floor) and 100,000,000 ML.',
        });
        return;
      }
      partial.customLaunchThresholdMl = lthr;
    }

    if (body.customLaunchThresholdUsd !== undefined) {
      const lusd = parseStrictNumeric(body.customLaunchThresholdUsd);
      if (lusd === null || lusd <= 0 || lusd > 100_000_000) {
        res.status(400).json({ error: 'customLaunchThresholdUsd must be between $0.01 and $100,000,000.' });
        return;
      }
      partial.customLaunchThresholdUsd = lusd;
    }

    if (body.launchSelfDelegationMl !== undefined) {
      const selfMl = parseStrictNumeric(body.launchSelfDelegationMl);
      if (selfMl === null || selfMl < 0 || selfMl > 100_000_000) {
        res.status(400).json({ error: 'launchSelfDelegationMl must be between 0 and 100,000,000 ML.' });
        return;
      }
      partial.launchSelfDelegationMl = selfMl;
    }

    if (body.launchBehavior !== undefined) {
      if (body.launchBehavior !== 'auto_launch' && body.launchBehavior !== 'manual_hold') {
        res.status(400).json({
          error: 'Invalid launchBehavior. Allowed: "auto_launch" or "manual_hold".',
        });
        return;
      }
      partial.launchBehavior = body.launchBehavior;
    }

    if (body.confirmAutoLaunch !== undefined) {
      if (typeof body.confirmAutoLaunch !== 'boolean') {
        res.status(400).json({
          error: 'confirmAutoLaunch must be a boolean.',
        });
        return;
      }
      partial.confirmAutoLaunch = body.confirmAutoLaunch;
    }

    if (body.autoAdjustWithPrice !== undefined) {
      partial.autoAdjustWithPrice = Boolean(body.autoAdjustWithPrice);
    }

    if (body.baseMlUsdPrice !== undefined) {
      const p = parseStrictNumeric(body.baseMlUsdPrice);
      if (p === null || p < 0.0001 || p > 100_000) {
        res.status(400).json({ error: 'baseMlUsdPrice must be a valid positive USD price.' });
        return;
      }
      partial.baseMlUsdPrice = p;
    }

    if (body.autoFillTargetSaturationPct !== undefined) {
      const sat = parseStrictNumeric(body.autoFillTargetSaturationPct);
      if (sat === null || sat < 50 || sat > 100) {
        res.status(400).json({
          error: 'autoFillTargetSaturationPct must be a finite number between 50 and 100%.',
        });
        return;
      }
      partial.autoFillTargetSaturationPct = sat;
    }

    if (body.autoFillPoolSelection !== undefined) {
      if (
        body.autoFillPoolSelection !== 'lowest_saturation' &&
        body.autoFillPoolSelection !== 'selected_pool'
      ) {
        res.status(400).json({
          error: 'autoFillPoolSelection must be "lowest_saturation" or "selected_pool".',
        });
        return;
      }
      partial.autoFillPoolSelection = body.autoFillPoolSelection;
    }

    if (body.autoFillTargetPoolId !== undefined) {
      if (body.autoFillTargetPoolId === null || body.autoFillTargetPoolId === '') {
        partial.autoFillTargetPoolId = null;
      } else if (
        typeof body.autoFillTargetPoolId === 'string' &&
        body.autoFillTargetPoolId.trim().length <= 128 &&
        !/[\x00-\x1f\x7f]/.test(body.autoFillTargetPoolId)
      ) {
        partial.autoFillTargetPoolId = body.autoFillTargetPoolId.trim();
      } else {
        res.status(400).json({ error: 'autoFillTargetPoolId must be a valid pool ID string or null.' });
        return;
      }
    }

    if (body.autoFillMinBatchMl !== undefined) {
      const batch = parseStrictNumeric(body.autoFillMinBatchMl);
      if (batch === null || batch < 1 || batch > 599_990) {
        res.status(400).json({
          error: 'autoFillMinBatchMl must be a finite number between 1 and 599,990 ML.',
        });
        return;
      }
      partial.autoFillMinBatchMl = batch;
    }

    if (body.autoTrimExcessSelfDelegationEnabled !== undefined) {
      if (typeof body.autoTrimExcessSelfDelegationEnabled !== 'boolean') {
        res.status(400).json({
          error: 'autoTrimExcessSelfDelegationEnabled must be a boolean.',
        });
        return;
      }
      partial.autoTrimExcessSelfDelegationEnabled = body.autoTrimExcessSelfDelegationEnabled;
    }

    if (body.autoTrimThresholdMl !== undefined) {
      const trimThr = parseStrictNumeric(body.autoTrimThresholdMl);
      if (trimThr === null || trimThr < 1 || trimThr > 599_990) {
        res.status(400).json({
          error: 'autoTrimThresholdMl must be a finite number between 1 and 599,990 ML.',
        });
        return;
      }
      partial.autoTrimThresholdMl = trimThr;
    }

    const result = engine.updateRewardStrategy(partial);
    if (!result.ok) {
      res.status(result.statusCode ?? 400).json({ error: result.error });
      return;
    }
    res.json(engine.getState());
  });

  app.post(
    '/api/reward-strategy/launch-ready',
    enforcePoolCreationRateLimit,
    asyncHandler(async (_req, res) => {
      const result = await engine.launchReadyPools();
      if (!result.ok) {
        res.status(400).json({ error: result.error });
        return;
      }
      res.json(engine.getState());
    })
  );

  app.post(
    '/api/reward-strategy/refresh-price',
    asyncHandler(async (_req, res) => {
      await engine.refreshLiveMlPrice(true);
      res.json(engine.getState());
    })
  );

  // 5. Pool Policy & Lifecycle Actions
  app.post(
    '/api/pools/:poolId/policy',
    asyncHandler(async (req, res) => {
      const { poolId } = req.params;
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ error: 'Request body must be a JSON object.' });
        return;
      }
      const { oversaturationThresholdPct, holdPolicy, selfDelegationMl } = body;

      let validatedThreshold: number | undefined;
      if (oversaturationThresholdPct !== undefined) {
        const v = Number(oversaturationThresholdPct);
        if (!Number.isFinite(v) || v < 80 || v > 200) {
          res.status(400).json({
            error: 'oversaturationThresholdPct must be a finite number between 80 and 200%.',
          });
          return;
        }
        validatedThreshold = v;
      }

      let validatedSelfDelegation: number | undefined;
      if (selfDelegationMl !== undefined) {
        const v = Number(selfDelegationMl);
        if (!Number.isFinite(v) || v < 0 || v > 100_000_000) {
          res.status(400).json({
            error: 'selfDelegationMl must be a finite number >= 0 ML.',
          });
          return;
        }
        validatedSelfDelegation = v;
      }

      let validHold: HoldDurationOption | undefined;
      if (holdPolicy !== undefined) {
        if (!holdPolicy || typeof holdPolicy !== 'object' || Array.isArray(holdPolicy)) {
          res.status(400).json({ error: 'holdPolicy must be a valid hold policy object.' });
          return;
        }
        if (holdPolicy.type === 'indefinite') {
          validHold = { type: 'indefinite' };
        } else if (holdPolicy.type === 'days') {
          const days = Number(holdPolicy.days);
          if (!Number.isFinite(days) || days < 1 || days > 365) {
            res.status(400).json({
              error: 'holdPolicy.days must be a finite number between 1 and 365.',
            });
            return;
          }
          validHold = { type: 'days', days: Math.round(days) };
        } else {
          res.status(400).json({ error: 'holdPolicy.type must be "indefinite" or "days".' });
          return;
        }
      }

      const result = await engine.updatePoolPolicy(poolId, {
        oversaturationThresholdPct: validatedThreshold,
        holdPolicy: validHold,
        selfDelegationMl: validatedSelfDelegation,
      });
      if (!result.ok) {
        res.status(400).json({ error: result.error });
        return;
      }
      res.json(engine.getState());
    })
  );

  app.post(
    '/api/fleet/staking',
    enforceFleetStakingRateLimit,
    asyncHandler(async (req, res) => {
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ error: 'Request body must be a JSON object.' });
        return;
      }
      const action = body.action;
      if (action !== 'pause_maintenance' && action !== 'resume_staking') {
        res.status(400).json({ error: 'Unsupported fleet staking action.' });
        return;
      }
      const result = await engine.performFleetStakingAction(action);
      if (!result.ok) {
        res.status(400).json({ error: result.error });
        return;
      }
      res.json(engine.getState());
    })
  );

  app.post(
    '/api/pools/:poolId/action',
    (req, res, next) => {
      if (req.body?.action === 'decommission_permanent') {
        enforcePoolDecommActionRateLimit(req, res, next);
        return;
      }
      next();
    },
    asyncHandler(async (req, res) => {
      const { poolId } = req.params;
      const action = req.body?.action;
      const allowed = new Set([
        'pause_maintenance',
        'resume_staking',
        'decommission_permanent',
        'harvest_now',
        'extend_hold_3d',
        'cancel_hold_indefinite',
      ]);
      if (typeof action !== 'string' || !allowed.has(action)) {
        res.status(400).json({ error: 'Unsupported pool action.' });
        return;
      }
      const result = await engine.performPoolAction(poolId, action as never);
      if (!result.ok) {
        res.status(400).json({ error: result.error });
        return;
      }
      res.json(engine.getState());
    })
  );

  app.post(
    '/api/pools/:poolId/top-up-self-delegation',
    enforceTopUpRateLimit,
    asyncHandler(async (req, res) => {
      const { poolId } = req.params;
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ error: 'Request body must be a JSON object.' });
        return;
      }
      if (body.confirmTopUp !== true) {
        res.status(400).json({
          error:
            'Explicit operator confirmation (confirmTopUp: true) is required to stake self-delegation on Live Mainnet.',
        });
        return;
      }
      const rawAmt = body.amountMl;
      if (
        rawAmt === null ||
        rawAmt === '' ||
        typeof rawAmt === 'boolean' ||
        Array.isArray(rawAmt) ||
        typeof rawAmt === 'object'
      ) {
        res.status(400).json({ error: 'amountMl must be a finite number >= 1 ML.' });
        return;
      }
      const amountMl = Number(rawAmt);
      if (!Number.isFinite(amountMl) || amountMl < 1 || amountMl > 599_990_800) {
        res.status(400).json({
          error: 'amountMl must be a finite number between 1 and 599,990,800 ML.',
        });
        return;
      }

      const result = await engine.topUpPoolSelfDelegation(poolId, amountMl);
      if (!result.ok) {
        const statusCode =
          result.error &&
          /locked|mempool|confirming|pending confirmation|awaiting wallet balance sync|timed out|queued|hold-off|in state|already in progress|busy/i.test(
            result.error
          )
            ? 409
            : 400;
        res.status(statusCode).json({
          ok: false,
          error: result.error || 'Self-delegation top-up failed.',
          state: result.state,
        });
        return;
      }
      res.json({
        ok: true,
        txId: result.txId ?? null,
        deferred: Boolean(result.deferred),
        message: result.message ?? null,
        state: result.state,
      });
    })
  );

  app.post(
    '/api/pools/:poolId/unstake-self-delegation',
    enforceUnstakeRateLimit,
    asyncHandler(async (req, res) => {
      const { poolId } = req.params;
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ error: 'Request body must be a JSON object.' });
        return;
      }
      if (body.confirmUnstake !== true) {
        res.status(400).json({
          error:
            'Explicit operator confirmation (confirmUnstake: true) is required to unstake or sweep self-delegation on Live Mainnet.',
        });
        return;
      }
      const mode = body.mode;
      if (mode !== 'partial' && mode !== 'full') {
        res.status(400).json({ error: 'mode must be "partial" or "full".' });
        return;
      }
      const destination = body.destination === undefined ? 'main_wallet' : body.destination;
      if (destination !== 'main_wallet' && destination !== 'staging_wallet') {
        res.status(400).json({
          error: 'destination must be "main_wallet" or "staging_wallet".',
        });
        return;
      }
      let amountMl: number | undefined;
      if (mode === 'partial') {
        const rawAmt = body.amountMl;
        if (
          rawAmt === null ||
          rawAmt === undefined ||
          rawAmt === '' ||
          typeof rawAmt === 'boolean' ||
          Array.isArray(rawAmt) ||
          typeof rawAmt === 'object'
        ) {
          res.status(400).json({
            error: 'amountMl must be a finite number >= 1 ML for partial unstaking.',
          });
          return;
        }
        const parsed = Number(rawAmt);
        if (!Number.isFinite(parsed) || parsed < 1 || parsed > 599_990_800) {
          res.status(400).json({
            error: 'amountMl must be a finite number between 1 and 599,990,800 ML.',
          });
          return;
        }
        amountMl = parsed;
      }

      const result = await engine.unstakePoolSelfDelegation(poolId, {
        mode,
        amountMl,
        destination,
      });
      if (!result.ok) {
        const statusCode =
          result.error &&
          /locked|unreachable|no hot wallet|mempool|confirming|pending confirmation|timed out|queued|hold-off|in state|already in progress|busy/i.test(
            result.error
          )
            ? 409
            : 400;
        res.status(statusCode).json({
          ok: false,
          error: result.error || 'Self-delegation unstake failed.',
          state: result.state,
        });
        return;
      }
      res.json({
        ok: true,
        txId: result.txId ?? null,
        mode: result.mode ?? mode,
        rpcMethod: result.rpcMethod ?? null,
        unstakedMl: result.unstakedMl ?? 0,
        withdrawnPrincipalMl: result.withdrawnPrincipalMl ?? 0,
        withdrawnRewardsMl: result.withdrawnRewardsMl ?? 0,
        destinationAddress: result.destinationAddress ?? null,
        state: result.state,
      });
    })
  );

  // 6. Wallets, Bech32 Validation & Cryptographic Vault
  app.post('/api/vault/addresses', (req, res) => {
    const mainAddr = String(req.body?.mainWalletDepositAddress || '');
    const coldAddr = String(req.body?.coldDecommissionAddress || '');
    const result = engine.updateWalletAddresses(mainAddr, coldAddr);
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json(engine.getState());
  });

  app.post(
    '/api/mainnet/sync',
    asyncHandler(async (_req, res) => {
      const result = await engine.syncLiveMainnetFromWalletRpc();
      if (!result.ok) {
        res.status(400).json(result);
        return;
      }
      res.json(result);
    })
  );

  // Live 127.0.0.1 wallet-rpc-daemon Hot Staking & Harvester Wallet Lifecycle Routes (localhost-only)
  app.get(
    '/api/mainnet/wallet/status',
    asyncHandler(async (_req, res) => {
      const result = await engine.probeLiveDaemonWallet();
      res.json(result);
    })
  );

  app.post(
    '/api/mainnet/wallet/create',
    enforceVaultActionRateLimit,
    asyncHandler(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const encryptionPassword =
        typeof req.body?.encryptionPassword === 'string' ? req.body.encryptionPassword : undefined;
      const passphrase = typeof req.body?.passphrase === 'string' ? req.body.passphrase : undefined;
      const result = await engine.createOrRecoverDaemonHotWallet({
        action: 'create',
        encryptionPassword,
        passphrase,
      });
      if (!result.ok) {
        res.status(400).json(result);
        return;
      }
      res.json(result);
    })
  );

  app.post(
    '/api/mainnet/wallet/recover',
    enforceVaultActionRateLimit,
    asyncHandler(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const mnemonic = typeof req.body?.mnemonic === 'string' ? req.body.mnemonic : '';
      const encryptionPassword =
        typeof req.body?.encryptionPassword === 'string' ? req.body.encryptionPassword : undefined;
      const passphrase = typeof req.body?.passphrase === 'string' ? req.body.passphrase : undefined;
      const result = await engine.createOrRecoverDaemonHotWallet({
        action: 'recover',
        mnemonic,
        encryptionPassword,
        passphrase,
      });
      if (!result.ok) {
        res.status(400).json(result);
        return;
      }
      res.json(result);
    })
  );

  app.post(
    '/api/mainnet/wallet/encrypt',
    enforceVaultActionRateLimit,
    asyncHandler(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const encryptionPassword =
        typeof req.body?.encryptionPassword === 'string' ? req.body.encryptionPassword : '';
      const result = await engine.encryptDaemonHotWallet(encryptionPassword);
      if (!result.ok) {
        res.status(400).json(result);
        return;
      }
      res.json(result);
    })
  );

  app.post(
    '/api/mainnet/wallet/open',
    enforceVaultActionRateLimit,
    asyncHandler(async (req, res) => {
      const password = typeof req.body?.password === 'string' ? req.body.password : undefined;
      const result = await engine.openDaemonHotWallet({ password });
      if (!result.ok) {
        res.status(400).json(result);
        return;
      }
      res.json(result);
    })
  );

  app.post(
    '/api/mainnet/wallet/unlock',
    enforceVaultActionRateLimit,
    asyncHandler(async (req, res) => {
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const result = await engine.unlockDaemonHotWallet(password);
      if (!result.ok) {
        res.status(400).json(result);
        return;
      }
      res.json(result);
    })
  );

  app.post(
    '/api/mainnet/wallet/lock',
    enforceVaultActionRateLimit,
    asyncHandler(async (_req, res) => {
      const result = await engine.lockDaemonHotWallet();
      if (!result.ok) {
        res.status(400).json(result);
        return;
      }
      res.json(result);
    })
  );

  app.post(
    '/api/mainnet/wallet/new-address',
    asyncHandler(async (_req, res) => {
      const result = await engine.newDaemonDepositAddress();
      if (!result.ok) {
        res.status(400).json(result);
        return;
      }
      res.json(result);
    })
  );

  app.post(
    '/api/mainnet/wallet/reveal-seed',
    enforceVaultActionRateLimit,
    asyncHandler(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      if (req.body?.confirmReveal !== true) {
        res.status(400).json({ ok: false, error: 'Explicit reveal confirmation is required.' });
        return;
      }
      const password = typeof req.body?.password === 'string' ? req.body.password : undefined;
      const result = await engine.revealDaemonHotWalletSeed({
        confirmReveal: true,
        password,
      });
      if (!result.ok) {
        res.status(400).json(result);
        return;
      }
      res.json(result);
    })
  );

  app.post(
    '/api/mainnet/wallet/purge-seed',
    enforceVaultActionRateLimit,
    asyncHandler(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      if (req.body?.confirmPurge !== true) {
        res.status(400).json({ ok: false, error: 'Explicit purge confirmation is required.' });
        return;
      }
      const password = typeof req.body?.password === 'string' ? req.body.password : undefined;
      const result = await engine.purgeDaemonHotWalletSeed({
        confirmPurge: true,
        password,
      });
      if (!result.ok) {
        res.status(400).json(result);
        return;
      }
      res.json(result);
    })
  );

  app.post(
    '/api/mainnet/cold-decommission-request',
    enforceColdDecommRateLimit,
    asyncHandler(async (req, res) => {
      const { poolId, outputAddress, callbackBaseUrl } = req.body ?? {};
      const cleanPoolId = String(poolId ?? '').trim();
      const rawCallbackInput = typeof callbackBaseUrl === 'string' ? callbackBaseUrl.trim() : '';
      const isLoopbackUrl = (u: string): boolean => {
        try {
          const host = new URL(u).hostname.toLowerCase();
          return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
        } catch {
          return true;
        }
      };
      let cleanCallbackOrigin: string | null = null;
      if (rawCallbackInput && !isLoopbackUrl(rawCallbackInput)) {
        const sanitized = sanitizeCompanionBaseUrl(rawCallbackInput, '', {
          requireHttpsNonLoopback: true,
          allowedCustomTunnelUrl: activeCompanionService.getCustomTunnelUrl(),
        });
        if (sanitized && sanitized.startsWith('https://') && !isLoopbackUrl(sanitized)) {
          cleanCallbackOrigin = sanitized;
        }
      }
      if (!cleanCallbackOrigin) {
        const preferred = activeCompanionService.getPreferredExternalBaseUrl();
        if (preferred && preferred.startsWith('https://')) {
          cleanCallbackOrigin = preferred;
        }
      }
      const callbackUrl = cleanCallbackOrigin
        ? `${cleanCallbackOrigin}/api/poolops/v1/cold-decommission/broadcast`
        : undefined;

      // Reject arbitrary caller-supplied outputAddress overrides; destination is anchored strictly
      // to the pool's verified on-chain decommission_destination (or saved vault Cold Decommission address).
      const callerOutput = typeof outputAddress === 'string' ? outputAddress.trim() : '';
      if (callerOutput) {
        const stateSnapshot = engine.getState();
        const matchedPool = stateSnapshot.pools.find(
          (p) => p.poolAddress === cleanPoolId || p.id === cleanPoolId
        );
        const authoritativeDest = (
          matchedPool?.coldDecommissionAddress ||
          stateSnapshot.vault.coldDecommissionAddress ||
          ''
        ).trim();
        if (!authoritativeDest || callerOutput.toLowerCase() !== authoritativeDest.toLowerCase()) {
          res.status(400).json({
            ok: false,
            error:
              'Arbitrary outputAddress overrides are rejected. Cold Decommission output is locked to the pool’s verified Cold Decommission Vault address.',
          });
          return;
        }
      }

      const result = await engine.requestColdDecommissionHex(cleanPoolId, { callbackUrl });
      if (!result.ok) {
        res.status(400).json(result);
        return;
      }

      // H15: NEVER fall back to an untrusted/rejected caller `callbackUrl` when engine rejected it,
      // and reuse the single QR + deep link + pending store write already produced by requestColdDecommissionHex.
      const resolvedCallbackUrl = result.callbackUrl;
      const deepLinkUri =
        result.deepLinkUri ||
        buildColdDecommissionDeepLink({
          scheme: 'mintlayeraio',
          poolId: result.poolId || cleanPoolId,
          outputAddress: result.outputAddress || '',
          unsignedHex: result.unsignedHex || '',
          callbackUrl: resolvedCallbackUrl,
          broadcastNonce: result.broadcastNonce,
        });
      const legacyDeepLinkUri = buildColdDecommissionDeepLink({
        scheme: 'mlsurveillance',
        poolId: result.poolId || cleanPoolId,
        outputAddress: result.outputAddress || '',
        unsignedHex: result.unsignedHex || '',
        callbackUrl: resolvedCallbackUrl,
        broadcastNonce: result.broadcastNonce,
      });
      const deepLinkQrDataUrl =
        result.deepLinkQrDataUrl !== undefined
          ? result.deepLinkQrDataUrl
          : await renderQrDataUrlSafe(deepLinkUri);
      res.json({
        ...result,
        callbackUrl: resolvedCallbackUrl,
        deepLinkUri,
        legacyDeepLinkUri,
        deepLinkQrDataUrl,
      });
    })
  );

  app.post(
    '/api/mainnet/broadcast-tx',
    enforceColdDecommRateLimit,
    asyncHandler(async (req, res) => {
      const body = (req.body ?? {}) as {
        signedTxHex?: unknown;
        signed_tx_hex?: unknown;
        expectedPoolId?: unknown;
        expected_pool_id?: unknown;
        poolId?: unknown;
        pool_id?: unknown;
      };
      const signedHex = String(body.signedTxHex ?? body.signed_tx_hex ?? '')
        .trim()
        .replace(/^0x/i, '');
      if (
        signedHex.length < 20 ||
        signedHex.length > MAX_SIGNED_TX_HEX_LEN ||
        signedHex.length % 2 !== 0 ||
        !/^[0-9a-fA-F]+$/.test(signedHex)
      ) {
        res.status(400).json({
          ok: false,
          error:
            'Signed transaction must be an even-length hexadecimal string (20 to 200,000 chars).',
        });
        return;
      }
      const expectedPoolIdRaw =
        body.expectedPoolId ?? body.expected_pool_id ?? body.poolId ?? body.pool_id;
      const expectedPoolId =
        typeof expectedPoolIdRaw === 'string' && expectedPoolIdRaw.trim()
          ? expectedPoolIdRaw.trim()
          : undefined;
      const result = await engine.broadcastSignedTransaction(signedHex, {
        expectedPoolId,
        requirePendingMatch: true,
      });
      if (!result.ok) {
        res.status(400).json(result);
        return;
      }
      res.json(result);
    })
  );

  app.get('/api/ledger/export', (req, res) => {
    const rawFmt = typeof req.query.format === 'string' ? req.query.format.toLowerCase() : 'csv';
    const format: 'csv' | 'json' = rawFmt === 'json' ? 'json' : 'csv';
    const from =
      typeof req.query.from === 'string' && req.query.from.trim() ? req.query.from.trim() : undefined;
    const to =
      typeof req.query.to === 'string' && req.query.to.trim() ? req.query.to.trim() : undefined;
    const exported = engine.getFilteredTaxLedgerExport({ format, from, to });
    const stamp = new Date().toISOString().slice(0, 10);
    if (exported.format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="ml-poolops-reward-ledger-${stamp}.json"`
      );
      res.send(exported.content);
      return;
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="ml-poolops-reward-ledger-${stamp}.csv"`
    );
    res.send(exported.content);
  });

  app.get('/api/tax-export/csv', (_req, res) => {
    const csv = engine.getTaxLedgerCsv();
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="ml-poolops-tax-rewards-${stamp}.csv"`
    );
    res.send(csv);
  });

  app.get('/api/safeguards/exposure-audit', (_req, res) => {
    res.json({
      ok: true,
      audit: engine.getHostExposureAudit(),
    });
  });

  app.post(
    '/api/safeguards/exposure-audit',
    enforceOsProbeRateLimit,
    asyncHandler(async (_req, res) => {
      const audit = await engine.runHostExposureAudit();
      res.json({
        ok: !audit.probeError,
        audit,
        state: engine.getState(),
      });
    })
  );

  app.post('/api/safeguards/config', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'Safeguards config payload must be a JSON object.' });
      return;
    }
    const partial: PersistedSafeguardsPreferences = {};
    if (body.clockAutoSyncEnabled !== undefined) {
      if (typeof body.clockAutoSyncEnabled !== 'boolean') {
        res.status(400).json({ error: 'clockAutoSyncEnabled must be a boolean.' });
        return;
      }
      partial.clockAutoSyncEnabled = body.clockAutoSyncEnabled;
    }
    engine.updateSafeguardsConfig(partial);
    res.json(engine.getState());
  });

  app.post(
    '/api/safeguards/clock-check',
    enforceOsProbeRateLimit,
    asyncHandler(async (_req, res) => {
      await engine.checkClockDriftNow();
      res.json(engine.getState());
    })
  );

  app.post(
    '/api/safeguards/clock-sync',
    enforceOsProbeRateLimit,
    asyncHandler(async (_req, res) => {
      const result = await engine.syncWindowsClockNow();
      res.json({
        ok: result.ok,
        message: result.message,
        requiresElevation: result.requiresElevation,
        remediationCommand: result.remediationCommand ?? null,
        state: engine.getState(),
      });
    })
  );

  app.post(
    '/api/safeguards/firewall-check',
    enforceOsProbeRateLimit,
    asyncHandler(async (_req, res) => {
      await engine.verifyPeerFirewallNow();
      res.json(engine.getState());
    })
  );

  app.get('/api/pc-guard/ups-power', (_req, res) => {
    res.json({
      ok: true,
      status: engine.getUpsPowerStatus(),
    });
  });

  app.post('/api/pc-guard/ups-power/config', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'UPS power config payload must be a JSON object.' });
      return;
    }
    const partial: Partial<UpsPowerGuardConfig> = {};
    if (body.criticalPowerThresholdPct !== undefined) {
      const pct = Number(body.criticalPowerThresholdPct);
      if (!Number.isFinite(pct) || pct < 5 || pct > 50) {
        res.status(400).json({
          error: 'criticalPowerThresholdPct must be a number between 5 and 50.',
        });
        return;
      }
      partial.criticalPowerThresholdPct = Math.round(pct);
    }
    if (body.criticalRuntimeMinutes !== undefined) {
      const mins = Number(body.criticalRuntimeMinutes);
      if (!Number.isFinite(mins) || mins < 1 || mins > 60) {
        res.status(400).json({
          error: 'criticalRuntimeMinutes must be a number between 1 and 60.',
        });
        return;
      }
      partial.criticalRuntimeMinutes = Math.round(mins);
    }
    if (body.autoQuiesceOnCriticalPower !== undefined) {
      if (typeof body.autoQuiesceOnCriticalPower !== 'boolean') {
        res.status(400).json({ error: 'autoQuiesceOnCriticalPower must be a boolean.' });
        return;
      }
      partial.autoQuiesceOnCriticalPower = body.autoQuiesceOnCriticalPower;
    }
    res.json(engine.updateUpsPowerConfig(partial));
  });

  app.post(
    '/api/desktop/power-event',
    asyncHandler(async (req, res) => {
      const body = req.body;
      const validEvents = new Set<DesktopPowerEventType>([
        'on-battery',
        'on-ac',
        'suspend',
        'resume',
        'shutdown',
        'lock-screen',
        'unlock-screen',
      ]);
      if (
        !body ||
        typeof body !== 'object' ||
        Array.isArray(body) ||
        typeof body.event !== 'string' ||
        !validEvents.has(body.event as DesktopPowerEventType)
      ) {
        res.status(400).json({
          ok: false,
          error:
            'Invalid power event. Expected one of on-battery, on-ac, suspend, resume, shutdown, lock-screen, unlock-screen.',
        });
        return;
      }
      // H26: Strictly reject out-of-range batteryPercent (<0 or >100) or negative runtime
      if (body.batteryPercent !== undefined && body.batteryPercent !== null) {
        if (
          typeof body.batteryPercent !== 'number' ||
          !Number.isFinite(body.batteryPercent) ||
          body.batteryPercent < 0 ||
          body.batteryPercent > 100
        ) {
          res.status(400).json({
            ok: false,
            error: 'batteryPercent must be null or a finite number between 0 and 100.',
          });
          return;
        }
      }
      if (body.estimatedRuntimeMinutes !== undefined && body.estimatedRuntimeMinutes !== null) {
        if (
          typeof body.estimatedRuntimeMinutes !== 'number' ||
          !Number.isFinite(body.estimatedRuntimeMinutes) ||
          body.estimatedRuntimeMinutes < 0 ||
          body.estimatedRuntimeMinutes > 10_080
        ) {
          res.status(400).json({
            ok: false,
            error: 'estimatedRuntimeMinutes must be null or a finite number between 0 and 10080.',
          });
          return;
        }
      }
      const payload: DesktopPowerEventPayload = {
        event: body.event as DesktopPowerEventType,
        ...(typeof body.timestampIso === 'string' ? { timestampIso: body.timestampIso } : {}),
        ...(typeof body.onBattery === 'boolean' ? { onBattery: body.onBattery } : {}),
        ...(body.batteryPercent === null || typeof body.batteryPercent === 'number'
          ? { batteryPercent: body.batteryPercent }
          : {}),
        ...(body.estimatedRuntimeMinutes === null || typeof body.estimatedRuntimeMinutes === 'number'
          ? { estimatedRuntimeMinutes: body.estimatedRuntimeMinutes }
          : {}),
      };
      const result = await engine.handleDesktopPowerEvent(payload);
      res.json(result);
    })
  );

  app.post('/api/desktop/runtime-status', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ ok: false, error: 'Desktop runtime status payload must be a JSON object.' });
      return;
    }
    const clean: {
      powerBlockerActive?: boolean | null;
      openAtLogin?: boolean | null;
      trayActive?: boolean | null;
      webRtcHardened?: boolean | null;
    } = {};
    for (const key of ['powerBlockerActive', 'openAtLogin', 'trayActive', 'webRtcHardened'] as const) {
      if (body[key] !== undefined) {
        if (typeof body[key] !== 'boolean' && body[key] !== null) {
          res.status(400).json({ ok: false, error: `${key} must be a boolean or null.` });
          return;
        }
        clean[key] = body[key];
      }
    }
    const watchdogStatus = engine.syncDesktopRuntimeTelemetry(clean);
    res.json({ ok: true, watchdogStatus, state: engine.getState() });
  });

  // 7. PC Watchdog & Windows 11 Deployment Artifacts
  app.post('/api/watchdog/config', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'Watchdog config payload must be a JSON object.' });
      return;
    }
    const clean: Partial<WatchdogConfig> = {};
    const boolKeys = [
      'autoResumeAfterReboot',
      'keepPcAwakeWhileStaking',
      'minimizeToTrayOnClose',
    ] as const;
    for (const key of boolKeys) {
      if (body[key] !== undefined) {
        if (typeof body[key] !== 'boolean') {
          res.status(400).json({ error: `${key} must be a boolean.` });
          return;
        }
        clean[key] = body[key];
      }
    }
    engine.updateWatchdogConfig(clean);
    res.json(engine.getState());
  });

  app.get('/api/windows-artifacts', (_req, res) => {
    const state = engine.getState();
    const coreUpdater = state.configSync.coreUpdater;
    const artifacts = generateWindows11Artifacts({
      autoResumeAfterReboot: state.watchdogConfig.autoResumeAfterReboot,
      keepPcAwakeWhileStaking: state.watchdogConfig.keepPcAwakeWhileStaking,
      nodeRpcBind: state.sharedNodeDaemon.rpcBindAddress,
      walletRpcBind: state.sharedNodeDaemon.walletRpcBindAddress,
      hudBindAddress: `${BIND_HOST}:${PORT}`,
      hudPort: PORT,
      authMode: state.startupController.walletPhase.authMode,
      belowNormalDuringSync: state.resourceGuard.config.belowNormalDuringSync,
      installedCoreVersion: coreUpdater.installedVersion,
      minSupportedCoreVersion: coreUpdater.coreCompatibility?.minSupportedVersion,
      maxAuditedCoreVersion: coreUpdater.coreCompatibility?.maxAuditedVersion,
      maxTestedCoreVersionExclusive: coreUpdater.coreCompatibility?.maxTestedVersionExclusive,
      supportedCoreRangeLabel: coreUpdater.supportedCoreRangeLabel,
    });
    const structured = toStructuredWindows11Artifacts(artifacts);
    res.json({ artifacts, structured });
  });

  // 7b. PC Resource Guard Routes (Live Telemetry, Tiered Scaling & Low-Disk Emergency Brake)
  app.post('/api/resource-guard/config', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'Resource guard config payload must be a JSON object.' });
      return;
    }
    const partial: {
      belowNormalDuringSync?: boolean;
      autoEnforceHardwareLimit?: boolean;
      scalingTier?: ResourceGuardScalingTier;
      customPoolCap?: number;
      lowDiskBrakeEnabled?: boolean;
      autoQuiesceOnCriticalDisk?: boolean;
    } = {};

    const boolKeys = [
      'belowNormalDuringSync',
      'autoEnforceHardwareLimit',
      'lowDiskBrakeEnabled',
      'autoQuiesceOnCriticalDisk',
    ] as const;

    for (const key of boolKeys) {
      if (body[key] !== undefined) {
        if (typeof body[key] !== 'boolean') {
          res.status(400).json({ error: `${key} must be a boolean.` });
          return;
        }
        partial[key] = body[key];
      }
    }

    if (body.scalingTier !== undefined) {
      const validTiers: ResourceGuardScalingTier[] = [
        'conservative',
        'balanced',
        'high_capacity',
        'unrestricted',
      ];
      if (
        typeof body.scalingTier !== 'string' ||
        !validTiers.includes(body.scalingTier as ResourceGuardScalingTier)
      ) {
        res.status(400).json({
          error:
            'scalingTier must be one of conservative, balanced, high_capacity, or unrestricted.',
        });
        return;
      }
      partial.scalingTier = body.scalingTier as ResourceGuardScalingTier;
    }

    if (body.customPoolCap !== undefined) {
      const cap = Number(body.customPoolCap);
      if (!Number.isFinite(cap) || cap < 1 || cap > MAX_GLOBAL_FLEET_POOLS) {
        res.status(400).json({
          error: `customPoolCap must be a number between 1 and ${MAX_GLOBAL_FLEET_POOLS}.`,
        });
        return;
      }
      partial.customPoolCap = Math.round(cap);
    }

    // L6: Enforce Unrestricted tier Low-Disk Emergency Brake lock cleanly server-side
    const currentTier = engine.getState().resourceGuard.config.scalingTier;
    const effectiveTier = partial.scalingTier ?? currentTier;
    if (effectiveTier === 'unrestricted' && partial.lowDiskBrakeEnabled === false) {
      if (partial.scalingTier === undefined) {
        res.status(400).json({
          error:
            'Low-Disk Emergency Brake (< 5 GB) is locked ON while Unrestricted scaling tier is active.',
        });
        return;
      }
      partial.lowDiskBrakeEnabled = true;
    }

    engine.updateResourceGuardConfig(partial);
    res.json(engine.getState());
  });

  // 8. Autonomous Config, Endpoint & Mintlayer Core / ML-PoolOps Release Watcher Routes
  app.post(
    '/api/config-sync/redetect',
    enforceOsProbeRateLimit,
    asyncHandler(async (_req, res) => {
      await engine.configUpdateEngine.runFullRedetectAndSync(true);
      res.json(engine.getState());
    })
  );

  app.post(
    '/api/app-update/check',
    enforceOsProbeRateLimit,
    asyncHandler(async (req, res) => {
      const body = req.body;
      if (body !== undefined && (typeof body !== 'object' || body === null || Array.isArray(body))) {
        res.status(400).json({ error: 'App update check payload must be a JSON object.' });
        return;
      }
      if (body?.clearDismissed !== undefined && typeof body.clearDismissed !== 'boolean') {
        res.status(400).json({ error: 'clearDismissed must be a boolean.' });
        return;
      }
      const clearDismissed = body?.clearDismissed !== false;
      await engine.configUpdateEngine.checkAppGitHubReleases(true, {
        force: true,
        clearDismissed,
      });
      res.json(engine.getState());
    })
  );

  app.post('/api/app-update/dismiss', (req, res) => {
    const body = req.body;
    if (body !== undefined && (typeof body !== 'object' || body === null || Array.isArray(body))) {
      res.status(400).json({ error: 'Dismiss app update payload must be a JSON object.' });
      return;
    }
    let versionTag: string | undefined;
    if (body?.version !== undefined) {
      if (typeof body.version !== 'string' || !parseStrictStableAppSemver(body.version)) {
        res.status(400).json({
          error: 'Invalid version tag. Expected strict stable semver (e.g. "v1.6.2").',
        });
        return;
      }
      versionTag = body.version.trim();
    }
    const ok = engine.configUpdateEngine.dismissAppUpdateNotice(versionTag);
    if (!ok) {
      res.status(400).json({ error: 'No valid ML-PoolOps release version available to dismiss.' });
      return;
    }
    res.json(engine.getState());
  });

  app.post('/api/startup/auth-mode', (req, res) => {
    const authMode = req.body?.authMode;
    if (authMode !== 'cookie_file' && authMode !== 'user_pass') {
      res.status(400).json({ error: 'Invalid authMode. Allowed: "cookie_file" or "user_pass".' });
      return;
    }
    engine.setStartupAuthMode(authMode);
    res.json(engine.getState());
  });

  let server: http.Server | null = null;
  let shutdownInitiated = false;
  let activeGracefulShutdownInFlight = false;
  let activeGracefulShutdownPromise: Promise<import('./src/shared/types.ts').SafeShutdownResult> | null = null;
  let ibdFlushProtectedActive = false;

  const finalizeServerShutdown = () => {
    if (shutdownInitiated) return;
    shutdownInitiated = true;
    try {
      activeCompanionService.dispose();
    } catch {
      // Non-fatal
    }
    try {
      engine.dispose();
    } catch {
      // Non-fatal
    }
    if (server) {
      const srv = server;
      const forceExitTimer = setTimeout(() => process.exit(0), 2_500);
      forceExitTimer.unref?.();
      try {
        srv.closeAllConnections?.();
      } catch {
        // Non-fatal
      }
      srv.close(() => {
        clearTimeout(forceExitTimer);
        process.exit(0);
      });
    } else {
      process.exit(0);
    }
  };

  // 11. Windows 11 Electron Desktop Honest Safe Shutdown Hook (C2, M16, H7)
  app.post(
    '/api/desktop/graceful-shutdown',
    asyncHandler(async (req, res) => {
      const rawMode = req.body?.mode;
      if (
        rawMode !== undefined &&
        rawMode !== 'hud_only' &&
        rawMode !== 'stop_staking_and_daemons'
      ) {
        res.status(400).json({
          ok: false,
          error: 'Invalid shutdown mode. Expected "hud_only" or "stop_staking_and_daemons".',
        });
        return;
      }
      const mode: ShutdownMode =
        rawMode === 'stop_staking_and_daemons' ? 'stop_staking_and_daemons' : 'hud_only';

      // H7: Coalesce concurrent graceful-shutdown requests & guard against SIGINT/SIGTERM mid-IBD flush
      if (activeGracefulShutdownInFlight && activeGracefulShutdownPromise) {
        const sharedResult = await activeGracefulShutdownPromise;
        res.json(sharedResult);
        return;
      }

      activeGracefulShutdownInFlight = true;
      ibdFlushProtectedActive = false;
      const runPromise = engine.executeGracefulShutdown(mode);
      activeGracefulShutdownPromise = runPromise;
      try {
        const shutdownResult = await runPromise;
        if (shutdownResult.ibdFlushStillInProgress) {
          ibdFlushProtectedActive = true;
          // Keep embedded server & Mobile Companion alive so Electron can abort quit and monitor LMDB flush
          res.json(shutdownResult);
          return;
        }
        try {
          activeCompanionService.dispose();
        } catch {
          // Non-fatal
        }
        res.once('finish', () => {
          setTimeout(() => finalizeServerShutdown(), 150).unref?.();
        });
        res.json(shutdownResult);
      } finally {
        activeGracefulShutdownInFlight = false;
        if (activeGracefulShutdownPromise === runPromise) {
          activeGracefulShutdownPromise = null;
        }
      }
    })
  );

  // Fail closed on unknown or removed /api/* routes so they never fall through to the SPA catch-all without CSP
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  // Mount Vite dev middleware or serve static build (used by Electron packaged desktop app)
  if (process.env.NODE_ENV === 'production') {
    // L2: Compiled standalone server lives in dist-server/server.cjs while Vite builds to ../dist
    const candidateLocalDist = path.resolve(__dirname, 'dist');
    const candidateParentDist = path.resolve(__dirname, '..', 'dist');
    const distPath = process.env.ML_DESKTOP_DIST_DIR
      ? path.resolve(process.env.ML_DESKTOP_DIST_DIR)
      : fs.existsSync(path.join(candidateLocalDist, 'index.html'))
        ? candidateLocalDist
        : candidateParentDist;
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  // 4-arg Express JSON error handler (catches malformed JSON, payload limit, and asyncHandler rejections)
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    const errObj = err as { type?: string; status?: number; message?: string } | null;
    if (errObj?.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Malformed JSON request body.' });
      return;
    }
    if (errObj?.type === 'entity.too.large' || errObj?.status === 413) {
      res.status(413).json({ error: 'Request payload exceeds 256 KB limit.' });
      return;
    }
    console.error('[ML-PoolOps] Route error:', err);
    res.status(500).json({ error: 'Internal server error.' });
  });

  server = app.listen(PORT, BIND_HOST, () => {
    console.log(`ML-PoolOps Orchestrator listening on http://${BIND_HOST}:${PORT}`);
  });
  server.on('error', (err) => {
    console.error(`[ML-PoolOps] HTTP server listen error on ${BIND_HOST}:${PORT}:`, err);
    process.exit(1);
  });

  const handleSignalShutdown = () => {
    if (shutdownInitiated) return;
    if (activeGracefulShutdownInFlight && activeGracefulShutdownPromise) {
      // H7: Wait for in-flight HTTP graceful shutdown (including up to 180s IBD LMDB flush)
      // instead of abruptly running hud_only + process.exit(0) mid-flush.
      void activeGracefulShutdownPromise.finally(() => {
        const ibdStillActive = Boolean(engine.getState().daemonManager?.ibdShutdownInProgress);
        if (!shutdownInitiated && !ibdFlushProtectedActive && !ibdStillActive) {
          finalizeServerShutdown();
        }
      });
      return;
    }
    // H7: Refuse abrupt signal exit while node-daemon is still actively flushing LMDB during IBD
    if (engine.getState().daemonManager?.ibdShutdownInProgress) {
      console.warn(
        '[ML-PoolOps] Ignoring SIGINT/SIGTERM while node-daemon.exe is actively flushing LMDB during IBD.'
      );
      return;
    }
    shutdownInitiated = true;
    void engine
      .executeGracefulShutdown('hud_only')
      .catch(() => undefined)
      .finally(() => {
        shutdownInitiated = false;
        finalizeServerShutdown();
      });
  };

  process.on('SIGINT', handleSignalShutdown);
  process.on('SIGTERM', handleSignalShutdown);
}

startServer().catch((err) => {
  console.error('Failed to start ML-PoolOps server:', err);
  process.exit(1);
});
