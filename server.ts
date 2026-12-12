import 'dotenv/config';
import crypto from 'crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import http from 'http';
import net from 'net';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  generateWindows11Artifacts,
  toStructuredWindows11Artifacts,
  validateLoopbackProxyHostPort,
} from './src/server/mintlayerRpc.ts';
import {
  buildColdDecommissionDeepLink,
  isAllowedCompanionHostHeader,
  registerPoolOpsCompanionRoutes,
  renderQrDataUrlSafe,
  sanitizeCompanionBaseUrl,
} from './src/server/companionInterop.ts';
import { validateBackupGuardConfigPartial } from './src/server/backupGuard.ts';
import { validateBinaryIntegrityConfigPartial } from './src/server/binaryIntegrityGuard.ts';
import { OrchestratorEngine } from './src/server/orchestratorEngine.ts';
import { validateWalletSpendCanaryConfigPartial } from './src/server/walletSpendCanaryGuard.ts';
import {
  MAX_GLOBAL_FLEET_POOLS,
  type AlertNotifierConfigUpdatePayload,
  type AlertNotifierProvider,
  type DesktopPowerEventPayload,
  type DesktopPowerEventType,
  type HoldDurationOption,
  type HudSecurityConfig,
  type OperatingMode,
  type OutboundProxyConfig,
  type OutboundProxyMode,
  type PersistedSafeguardsPreferences,
  type ResourceGuardScalingTier,
  type ShutdownMode,
  type SimSpeed,
  type SsdSmartGuardConfig,
  type ThermalGuardConfig,
  type UpsPowerGuardConfig,
  type VpnNetworkGuardConfig,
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
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = `${req.socket.remoteAddress || 'local'}:${opts.label}:${req.path}`;
    const now = Date.now();
    if (buckets.size > 256) {
      for (const [k, b] of buckets) {
        if (now >= b.resetAtMs) buckets.delete(k);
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

const enforceFreshVaultResetRateLimit = createRouteRateLimiter({
  maxRequests: 3,
  windowMs: 60_000,
  label: 'fresh vault reset',
});

const enforcePoolDecommActionRateLimit = createRouteRateLimiter({
  maxRequests: 6,
  windowMs: 60_000,
  label: 'permanent pool decommission',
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

function rejectDrillIfMainnet(res: Response): boolean {
  if (engine.getState().mode === 'mainnet') {
    res.status(409).json({
      error:
        'Simulation fault-injection drills are locked while Live Mainnet mode is active. Switch to Simulation / Test Run Mode to run drills.',
    });
    return true;
  }
  return false;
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

  // 1. Loopback Socket & Anti-DNS-Rebinding Host Header Lockdown for all routes
  app.use((req, res, next) => {
    const isCompanionPath =
      req.path === '/api/poolops/v1' || req.path.startsWith('/api/poolops/v1/');
    if (isCompanionPath) {
      if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
        res.status(403).json({
          schema_version: 1,
          ok: false,
          error: 'Browser Origin / Sec-Fetch-Site requests are forbidden on companion API routes.',
        });
        return;
      }
      if (!isAllowedCompanionHostHeader(req.headers.host)) {
        res.status(403).json({
          schema_version: 1,
          error: 'Forbidden Host header on companion API route.',
        });
        return;
      }
      next();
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

  const companionService = registerPoolOpsCompanionRoutes(app, engine, PORT);
  engine.setCompanionCallbackBaseUrlResolver(() => companionService.getPreferredExternalBaseUrl());
  engine.setOperationalEventPublisher((ev) => companionService.publishOperationalEvent(ev));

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

  // 3. Operating Mode & Autopilot & Simulation Speed
  app.post('/api/mode', (req, res) => {
    const mode = req.body?.mode as OperatingMode;
    if (mode !== 'simulation' && mode !== 'mainnet') {
      res.status(400).json({ error: 'Invalid mode. Use "simulation" or "mainnet".' });
      return;
    }
    const result = engine.setMode(mode);
    if (!result.ok) {
      res.status(409).json({ error: result.error, state: engine.getState() });
      return;
    }
    res.json(engine.getState());
  });

  app.post('/api/autopilot', (req, res) => {
    const enabled = Boolean(req.body?.enabled);
    engine.setAutopilot(enabled);
    res.json(engine.getState());
  });

  app.post('/api/sim-speed', (req, res) => {
    const speed = Number(req.body?.speed) as SimSpeed;
    if (speed !== 1 && speed !== 100 && speed !== 1000) {
      res.status(400).json({ error: 'Invalid simulation speed. Allowed: 1, 100, 1000.' });
      return;
    }
    engine.setSimSpeed(speed);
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
      if (engine.getState().mode !== 'mainnet') {
        res.status(409).json({
          error:
            'Confirmed Mainnet pool deployment is only available while Live Mainnet mode is active.',
        });
        return;
      }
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
    const body = req.body || {};
    const partial: {
      mode?: 'sweep_to_wallet' | 'hold_and_accumulate';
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
      autoAdjustWithPrice?: boolean;
      baseMlUsdPrice?: number;
      simPriceMultiplier?: number;
    } = {};

    if (body.mode !== undefined) {
      if (body.mode !== 'sweep_to_wallet' && body.mode !== 'hold_and_accumulate') {
        res.status(400).json({
          error: 'Invalid reward strategy mode. Allowed: "sweep_to_wallet" or "hold_and_accumulate".',
        });
        return;
      }
      partial.mode = body.mode;
    }

    if (body.maxPoolCap !== undefined) {
      const cap = Number(body.maxPoolCap);
      if (!Number.isFinite(cap) || cap < 1 || cap > MAX_GLOBAL_FLEET_POOLS) {
        res
          .status(400)
          .json({ error: `maxPoolCap must be a number between 1 and ${MAX_GLOBAL_FLEET_POOLS}.` });
        return;
      }
      partial.maxPoolCap = Math.round(cap);
    }

    if (body.sweepThresholdMl !== undefined) {
      const thr = Number(body.sweepThresholdMl);
      if (!Number.isFinite(thr) || thr < 0.5) {
        res.status(400).json({ error: 'sweepThresholdMl must be a finite number >= 0.5 ML.' });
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
      const hthr = Number(body.harvestThresholdMl);
      if (!Number.isFinite(hthr) || hthr < 1) {
        res.status(400).json({ error: 'harvestThresholdMl must be at least 1 ML.' });
        return;
      }
      partial.harvestThresholdMl = hthr;
    }

    if (body.harvestThresholdUsd !== undefined) {
      const husd = Number(body.harvestThresholdUsd);
      if (!Number.isFinite(husd) || husd <= 0) {
        res.status(400).json({ error: 'harvestThresholdUsd must be greater than $0.' });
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
      const lthr = Number(body.customLaunchThresholdMl);
      if (!Number.isFinite(lthr) || lthr < 40_000) {
        res.status(400).json({
          error: 'customLaunchThresholdMl must be at least Mintlayer’s 40,000 ML protocol pledge floor.',
        });
        return;
      }
      partial.customLaunchThresholdMl = lthr;
    }

    if (body.customLaunchThresholdUsd !== undefined) {
      const lusd = Number(body.customLaunchThresholdUsd);
      if (!Number.isFinite(lusd) || lusd <= 0) {
        res.status(400).json({ error: 'customLaunchThresholdUsd must be greater than $0.' });
        return;
      }
      partial.customLaunchThresholdUsd = lusd;
    }

    if (body.launchSelfDelegationMl !== undefined) {
      const selfMl = Number(body.launchSelfDelegationMl);
      if (!Number.isFinite(selfMl) || selfMl < 0) {
        res.status(400).json({ error: 'launchSelfDelegationMl must be 0 ML or higher.' });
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

    if (body.autoAdjustWithPrice !== undefined) {
      partial.autoAdjustWithPrice = Boolean(body.autoAdjustWithPrice);
    }

    if (body.baseMlUsdPrice !== undefined) {
      const p = Number(body.baseMlUsdPrice);
      if (!Number.isFinite(p) || p < 0.0001 || p > 100_000) {
        res.status(400).json({ error: 'baseMlUsdPrice must be a valid positive USD price.' });
        return;
      }
      partial.baseMlUsdPrice = p;
    }

    if (body.simPriceMultiplier !== undefined) {
      const mult = Number(body.simPriceMultiplier);
      if (!Number.isFinite(mult) || mult < 0.1 || mult > 1000) {
        res.status(400).json({ error: 'simPriceMultiplier must be between 0.1x and 1,000x.' });
        return;
      }
      partial.simPriceMultiplier = mult;
    }

    const result = engine.updateRewardStrategy(partial);
    if (!result.ok) {
      res.status(400).json({ error: result.error });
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
        'simulate_surge',
        'simulate_outflow',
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
      const encryptionPassword =
        typeof req.body?.encryptionPassword === 'string' ? req.body.encryptionPassword : undefined;
      const result = await engine.createOrRecoverDaemonHotWallet({
        action: 'create',
        encryptionPassword,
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
      const mnemonic = typeof req.body?.mnemonic === 'string' ? req.body.mnemonic : '';
      const encryptionPassword =
        typeof req.body?.encryptionPassword === 'string' ? req.body.encryptionPassword : undefined;
      const result = await engine.createOrRecoverDaemonHotWallet({
        action: 'recover',
        mnemonic,
        encryptionPassword,
      });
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
      const result = await engine.purgeDaemonHotWalletSeed();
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
        });
        if (sanitized && sanitized.startsWith('https://') && !isLoopbackUrl(sanitized)) {
          cleanCallbackOrigin = sanitized;
        }
      }
      if (!cleanCallbackOrigin) {
        const preferred = companionService.getPreferredExternalBaseUrl();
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

      const resolvedCallbackUrl = result.callbackUrl || callbackUrl;
      const deepLinkUri = buildColdDecommissionDeepLink({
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
      const deepLinkQrDataUrl = await renderQrDataUrlSafe(deepLinkUri);
      if (result.poolId && resolvedCallbackUrl) {
        await engine.setPendingColdDecommissionCallback(result.poolId, resolvedCallbackUrl);
      }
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
      if (engine.getState().mode !== 'mainnet') {
        res.status(409).json({
          ok: false,
          error:
            'Broadcasting signed Mainnet transactions is blocked while Simulation Mode is active. Switch to Live Mainnet first.',
        });
        return;
      }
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

  app.post('/api/vault/deposit', (req, res) => {
    const amountMl = Number(req.body?.amountMl);
    const result = engine.depositToStagingVault(amountMl);
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json(engine.getState());
  });

  app.post('/api/vault/reveal-for-backup', enforceVaultActionRateLimit, (req, res) => {
    if (req.body?.confirmReveal !== true) {
      res.status(400).json({
        error: 'Explicit user backup confirmation (confirmReveal: true) is required to view the 24-word recovery phrase.',
      });
      return;
    }
    res.json(engine.vaultCrypto.revealBackupPayloadForUser());
  });

  app.post(
    '/api/vault/export-bundle',
    enforceVaultActionRateLimit,
    asyncHandler(async (req, res) => {
      const passphrase = String(req.body?.passphrase || '');
      const includeRecoverySheet = Boolean(req.body?.includeRecoverySheet);
      if (passphrase.length < 10) {
        res.status(400).json({ error: 'Passphrase must be at least 10 characters long.' });
        return;
      }
      try {
        const state = engine.getState();
        const registeredPoolsSummary = state.poolWalletRegistry.pools.map((p) => ({
          label: p.label,
          poolAddress: p.poolAddress,
          status: p.status,
          pledgeMl: p.pledgeMl,
          selfDelegationMl: p.selfDelegationMl,
          coldDecommissionAddress: p.coldDecommissionAddress,
        }));
        const bundle = await engine.vaultCrypto.createEncryptedBundleAsync(
          passphrase,
          state.vault.coldDecommissionAddress,
          state.vault.mainWalletDepositAddress,
          includeRecoverySheet,
          registeredPoolsSummary
        );
        engine.markBackupExported();
        res.json({ bundle, state: engine.getState() });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Export failed.' });
      }
    })
  );

  app.post('/api/vault/verify-integrity', (_req, res) => {
    const report = engine.runVaultIntegrityCheck();
    res.json({ report, state: engine.getState() });
  });

  app.post(
    '/api/vault/verify-bundle',
    enforceVaultActionRateLimit,
    asyncHandler(async (req, res) => {
      const bundleJson = typeof req.body?.bundleJson === 'string' ? req.body.bundleJson : '';
      const passphrase = typeof req.body?.passphrase === 'string' ? req.body.passphrase : '';
      if (!bundleJson || !passphrase) {
        res.status(400).json({ error: 'Provide both the .mlvault file contents and its passphrase.' });
        return;
      }
      const result = await engine.verifyExportedVaultBundleAsync(bundleJson, passphrase);
      if (!result.verified) {
        res.status(400).json({ ...result, state: engine.getState() });
        return;
      }
      res.json({ ...result, state: engine.getState() });
    })
  );

  app.post('/api/vault/spot-check', enforceVaultActionRateLimit, (req, res) => {
    const wordA = String(req.body?.wordA || '');
    const wordB = String(req.body?.wordB || '');
    const checksumPrefix = String(req.body?.checksumPrefix || '');
    const result = engine.verifyBackupSpotCheck(wordA, wordB, checksumPrefix);
    if (!result.verified) {
      res.status(400).json(result);
      return;
    }
    res.json({ ...result, state: engine.getState() });
  });

  app.post('/api/vault/generate-fresh', enforceFreshVaultResetRateLimit, (_req, res) => {
    engine.generateFreshLocalVault();
    res.json(engine.getState());
  });

  // 6b. 1-Click Tax & Accounting CSV Export + 24/7 Production Safeguards (persisted atomically under isolated user-data dir)
  const maintenanceWindow = engine.userDataStore.loadMaintenanceWindow() ?? {
    enabled: false,
    startHour: 2,
    endHour: 5,
    allowUrgentOverride: true,
  };

  function persistMaintenanceWindow(): void {
    engine.userDataStore.saveMaintenanceWindow(maintenanceWindow);
  }

  function isWithinMaintenanceWindow(now = new Date()): boolean {
    if (!maintenanceWindow.enabled) return true;
    const h = now.getHours();
    const start = maintenanceWindow.startHour;
    const end = maintenanceWindow.endHour;
    if (start === end) return true;
    if (start < end) return h >= start && h < end;
    return h >= start || h < end;
  }

  engine.setMaintenanceWindowProvider(() => ({ ...maintenanceWindow }));

  engine.fullStackUpdateEngine.setMaintenanceWindowChecker(() => ({
    enabled: maintenanceWindow.enabled,
    isOpenNow: isWithinMaintenanceWindow(),
    allowUrgentOverride: maintenanceWindow.allowUrgentOverride,
    startHour: maintenanceWindow.startHour,
    endHour: maintenanceWindow.endHour,
  }));

  app.get('/api/maintenance-window', (_req, res) => {
    res.json({
      ok: true,
      window: maintenanceWindow,
      isOpenNow: isWithinMaintenanceWindow(),
    });
  });

  app.post('/api/maintenance-window', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ ok: false, error: 'Maintenance window payload must be a JSON object.' });
      return;
    }

    let nextEnabled = maintenanceWindow.enabled;
    let nextStartHour = maintenanceWindow.startHour;
    let nextEndHour = maintenanceWindow.endHour;
    let nextUrgentOverride = maintenanceWindow.allowUrgentOverride;

    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') {
        res.status(400).json({ ok: false, error: 'enabled must be a boolean.' });
        return;
      }
      nextEnabled = body.enabled;
    }
    if (body.startHour !== undefined) {
      if (
        typeof body.startHour !== 'number' ||
        !Number.isInteger(body.startHour) ||
        body.startHour < 0 ||
        body.startHour > 23
      ) {
        res.status(400).json({
          ok: false,
          error: 'startHour must be an integer between 0 and 23.',
        });
        return;
      }
      nextStartHour = body.startHour;
    }
    if (body.endHour !== undefined) {
      if (
        typeof body.endHour !== 'number' ||
        !Number.isInteger(body.endHour) ||
        body.endHour < 0 ||
        body.endHour > 23
      ) {
        res.status(400).json({
          ok: false,
          error: 'endHour must be an integer between 0 and 23.',
        });
        return;
      }
      nextEndHour = body.endHour;
    }
    if (body.allowUrgentOverride !== undefined) {
      if (typeof body.allowUrgentOverride !== 'boolean') {
        res.status(400).json({ ok: false, error: 'allowUrgentOverride must be a boolean.' });
        return;
      }
      nextUrgentOverride = body.allowUrgentOverride;
    }

    maintenanceWindow.enabled = nextEnabled;
    maintenanceWindow.startHour = nextStartHour;
    maintenanceWindow.endHour = nextEndHour;
    maintenanceWindow.allowUrgentOverride = nextUrgentOverride;
    persistMaintenanceWindow();
    res.json({
      ok: true,
      window: maintenanceWindow,
      isOpenNow: isWithinMaintenanceWindow(),
    });
  });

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
    if (body.autoConsolidateEnabled !== undefined) {
      if (typeof body.autoConsolidateEnabled !== 'boolean') {
        res.status(400).json({ error: 'autoConsolidateEnabled must be a boolean.' });
        return;
      }
      partial.autoConsolidateEnabled = body.autoConsolidateEnabled;
    }
    if (body.fragmentThresholdCount !== undefined) {
      const v = Number(body.fragmentThresholdCount);
      if (!Number.isFinite(v)) {
        res.status(400).json({ error: 'fragmentThresholdCount must be a finite number (4–50).' });
        return;
      }
      partial.fragmentThresholdCount = Math.min(50, Math.max(4, Math.round(v)));
    }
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

  app.post('/api/safeguards/utxo-consolidate', (_req, res) => {
    const result = engine.triggerUtxoConsolidation();
    res.json({ ...result, state: engine.getState() });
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

  // 6c. Real VPN & Network Guard Routes (C1, H1, Tier 1 #1, Tier 2 #10)
  app.get('/api/vpn-guard/status', (_req, res) => {
    const snap = engine.getVpnGuardStatus();
    res.json({
      ok: true,
      config: snap.config,
      status: snap.status,
    });
  });

  app.post('/api/vpn-guard/config', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'VPN Guard config payload must be a JSON object.' });
      return;
    }
    const partial: Partial<VpnNetworkGuardConfig> = {};
    const boolKeys = [
      'requireVpnForStaking',
      'autoPauseStakingOnVpnDrop',
      'egressIpAlertEnabled',
      'egressIpProbeEnabled',
      'killSwitchPolicyInstalled',
      'manualResumeRequired',
      'routerVpnMode',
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
    if (body.pinnedAdapterName !== undefined) {
      if (body.pinnedAdapterName === null) {
        partial.pinnedAdapterName = null;
      } else if (typeof body.pinnedAdapterName === 'string') {
        const clean = body.pinnedAdapterName.trim().slice(0, 128);
        partial.pinnedAdapterName = clean.length > 0 ? clean : null;
      } else {
        res.status(400).json({ error: 'pinnedAdapterName must be a string or null.' });
        return;
      }
    }
    if (body.dropHysteresisSamples !== undefined) {
      const n = Number(body.dropHysteresisSamples);
      if (!Number.isFinite(n) || n < 1 || n > 20) {
        res.status(400).json({ error: 'dropHysteresisSamples must be a number between 1 and 20.' });
        return;
      }
      partial.dropHysteresisSamples = Math.round(n);
    }
    if (body.expectedRouterVpnEgressIp !== undefined) {
      if (body.expectedRouterVpnEgressIp === null) {
        partial.expectedRouterVpnEgressIp = null;
      } else if (typeof body.expectedRouterVpnEgressIp === 'string') {
        const cleanIp = body.expectedRouterVpnEgressIp.trim().slice(0, 64);
        if (!cleanIp) {
          partial.expectedRouterVpnEgressIp = null;
        } else if (net.isIP(cleanIp) === 0) {
          res.status(400).json({ error: 'expectedRouterVpnEgressIp must be a valid IPv4 or IPv6 address (or null).' });
          return;
        } else {
          partial.expectedRouterVpnEgressIp = cleanIp;
        }
      } else {
        res.status(400).json({ error: 'expectedRouterVpnEgressIp must be a string or null.' });
        return;
      }
    }
    res.json(engine.updateVpnGuardConfig(partial));
  });

  app.post(
    '/api/vpn-guard/probe',
    enforceOsProbeRateLimit,
    asyncHandler(async (req, res) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      if (body.checkEgressIp !== undefined && typeof body.checkEgressIp !== 'boolean') {
        res.status(400).json({ ok: false, error: 'checkEgressIp must be a boolean.' });
        return;
      }
      const result = await engine.probeVpnGuardNow({
        checkEgressIp: body.checkEgressIp === true,
      });
      res.json(result);
    })
  );

  app.post(
    '/api/vpn-guard/leak-check',
    enforceOsProbeRateLimit,
    asyncHandler(async (_req, res) => {
      const result = await engine.runVpnLeakDiagnostics();
      res.json(result);
    })
  );

  app.post(
    '/api/vpn-guard/resume-staking',
    asyncHandler(async (req, res) => {
      if (req.body?.confirmResume !== true) {
        res.status(400).json({
          ok: false,
          message: 'Explicit confirmation (confirmResume: true) is required.',
          error: 'Explicit confirmation (confirmResume: true) is required.',
          state: engine.getState(),
        });
        return;
      }
      const result = await engine.resumeVpnGuardStaking(true);
      res.json(result);
    })
  );

  // 6c-2. Tier 3 #15 Opt-In Outbound Tor / SOCKS5h Proxy Routes
  app.get('/api/vpn-guard/proxy', (_req, res) => {
    res.json({
      ok: true,
      config: engine.getOutboundProxyConfig(),
      status: engine.getOutboundProxyStatus(),
    });
  });

  app.post('/api/vpn-guard/proxy/config', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'Outbound proxy config payload must be a JSON object.' });
      return;
    }
    const partial: Partial<OutboundProxyConfig> = {};
    for (const key of [
      'enabled',
      'applyToIndexer',
      'applyToReleaseChecks',
      'failClosedWhenProxyDown',
    ] as const) {
      if (body[key] !== undefined) {
        if (typeof body[key] !== 'boolean') {
          res.status(400).json({ error: `${key} must be a boolean.` });
          return;
        }
        partial[key] = body[key];
      }
    }
    if (body.mode !== undefined) {
      if (body.mode !== 'direct' && body.mode !== 'socks5h') {
        res.status(400).json({ error: 'mode must be "direct" or "socks5h".' });
        return;
      }
      partial.mode = body.mode as OutboundProxyMode;
    }
    if (body.host !== undefined) {
      if (typeof body.host !== 'string') {
        res.status(400).json({ error: 'host must be a loopback IP string ("127.0.0.1" or "::1").' });
        return;
      }
      const hostCheck = validateLoopbackProxyHostPort(body.host, 9050);
      if (!hostCheck.ok || !hostCheck.host) {
        res.status(400).json({ error: hostCheck.error || 'Proxy host must be loopback ("127.0.0.1" or "::1").' });
        return;
      }
      partial.host = hostCheck.host;
    }
    if (body.port !== undefined) {
      if (
        typeof body.port !== 'number' ||
        !Number.isInteger(body.port) ||
        body.port < 1 ||
        body.port > 65535
      ) {
        res.status(400).json({ error: 'port must be an integer between 1 and 65535.' });
        return;
      }
      partial.port = body.port;
    }
    try {
      res.json(engine.updateOutboundProxyConfig(partial));
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Invalid outbound proxy configuration.',
      });
    }
  });

  app.post(
    '/api/vpn-guard/proxy/test',
    enforceOsProbeRateLimit,
    asyncHandler(async (req, res) => {
      const rawBody = req.body;
      if (
        rawBody !== undefined &&
        (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody))
      ) {
        res.status(400).json({ ok: false, error: 'Proxy test payload must be a JSON object.' });
        return;
      }
      const body = (rawBody ?? {}) as Record<string, unknown>;
      const override: { host?: '127.0.0.1' | '::1'; port?: number } = {};
      let hasOverride = false;

      if (body.host !== undefined) {
        if (typeof body.host !== 'string') {
          res.status(400).json({
            ok: false,
            error: 'host must be a loopback IP string ("127.0.0.1" or "::1").',
          });
          return;
        }
        const hostCheck = validateLoopbackProxyHostPort(body.host, 9050);
        if (!hostCheck.ok || !hostCheck.host) {
          res.status(400).json({
            ok: false,
            error: hostCheck.error || 'Proxy host must be loopback ("127.0.0.1" or "::1").',
          });
          return;
        }
        override.host = hostCheck.host;
        hasOverride = true;
      }

      if (body.port !== undefined) {
        if (
          typeof body.port !== 'number' ||
          !Number.isInteger(body.port) ||
          body.port < 1 ||
          body.port > 65535
        ) {
          res.status(400).json({
            ok: false,
            error: 'port must be an integer between 1 and 65535.',
          });
          return;
        }
        override.port = body.port;
        hasOverride = true;
      }

      const result = await engine.testOutboundProxyNow(hasOverride ? override : undefined);
      res.json(result);
    })
  );

  // 6d. Windows Update Guard, UPS/Battery Power Guard, Out-of-Band Alerting & HUD Security Routes
  app.get('/api/pc-guard/windows-update', (_req, res) => {
    res.json({
      ok: true,
      status: engine.getWindowsUpdateGuardStatus(),
    });
  });

  app.post(
    '/api/pc-guard/windows-update/check',
    enforceOsProbeRateLimit,
    asyncHandler(async (_req, res) => {
      const status = await engine.checkWindowsUpdateGuard();
      res.json({
        ok: !status.probeError,
        status,
        state: engine.getState(),
      });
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

  // 6d-2. Tier 3 #14 Thermal & CPU Throttling Guard Routes
  app.get('/api/pc-guard/thermal', (_req, res) => {
    res.json({
      ok: true,
      status: engine.getThermalGuardStatus(),
    });
  });

  app.post('/api/pc-guard/thermal/config', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'Thermal guard config payload must be a JSON object.' });
      return;
    }
    const partial: Partial<ThermalGuardConfig> = {};
    if (body.enabled !== undefined) partial.enabled = body.enabled;
    if (body.warnTempC !== undefined) partial.warnTempC = body.warnTempC;
    if (body.criticalTempC !== undefined) partial.criticalTempC = body.criticalTempC;
    if (body.autoEcoModeOnThermalWarn !== undefined) {
      partial.autoEcoModeOnThermalWarn = body.autoEcoModeOnThermalWarn;
    }
    try {
      res.json(engine.updateThermalGuardConfig(partial));
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Invalid thermal guard configuration.',
      });
    }
  });

  app.post(
    '/api/pc-guard/thermal/check',
    enforceOsProbeRateLimit,
    asyncHandler(async (_req, res) => {
      const status = await engine.checkThermalGuardNow();
      res.json({
        ok: !status.probeError,
        status,
        state: engine.getState(),
      });
    })
  );

  // 6d-2b. Tier 2 #11 SSD / NVMe SMART Health & Chain-Data Growth Forecasting Routes
  app.get('/api/pc-guard/ssd-smart', (_req, res) => {
    res.json({
      ok: true,
      status: engine.getSsdSmartForecastStatus(),
    });
  });

  app.post('/api/pc-guard/ssd-smart/config', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'SSD SMART guard config payload must be a JSON object.' });
      return;
    }
    const partial: Partial<SsdSmartGuardConfig> = {};
    if (body.enabled !== undefined) partial.enabled = body.enabled;
    if (body.wearWarnPct !== undefined) partial.wearWarnPct = body.wearWarnPct;
    if (body.forecastWarnDays !== undefined) partial.forecastWarnDays = body.forecastWarnDays;
    if (body.logBloatThresholdMb !== undefined) {
      partial.logBloatThresholdMb = body.logBloatThresholdMb;
    }
    try {
      res.json(engine.updateSsdSmartGuardConfig(partial));
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Invalid SSD SMART guard configuration.',
      });
    }
  });

  app.post(
    '/api/pc-guard/ssd-smart/check',
    enforceOsProbeRateLimit,
    asyncHandler(async (_req, res) => {
      const status = await engine.checkSsdSmartForecastNow();
      res.json({
        ok: !status.probeError,
        status,
        state: engine.getState(),
      });
    })
  );

  // 6d-3. Tier 3 #16 Out-of-Band Unauthorized Wallet Spend & Ransomware Canary Guard Routes
  app.get('/api/security/spend-canary', (_req, res) => {
    res.json({
      ok: true,
      status: engine.getWalletSpendCanaryStatus(),
    });
  });

  app.post('/api/security/spend-canary/config', (req, res) => {
    const validation = validateWalletSpendCanaryConfigPartial(req.body);
    if (!validation.ok || !validation.value) {
      res.status(400).json({
        error: validation.error || 'Invalid wallet spend & canary guard configuration.',
      });
      return;
    }
    res.json(engine.updateWalletSpendCanaryConfig(validation.value));
  });

  app.post(
    '/api/security/spend-canary/check',
    enforceOsProbeRateLimit,
    asyncHandler(async (_req, res) => {
      const status = await engine.checkWalletSpendCanaryNow();
      res.json({
        ok: true,
        status,
        state: engine.getState(),
      });
    })
  );

  app.post('/api/security/spend-canary/acknowledge', (req, res) => {
    const rawBody = req.body;
    if (
      rawBody !== undefined &&
      (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody))
    ) {
      res.status(400).json({ error: 'Acknowledge payload must be a JSON object.' });
      return;
    }
    const body = (rawBody ?? {}) as Record<string, unknown>;
    if (body.clearSpendAlert !== undefined && typeof body.clearSpendAlert !== 'boolean') {
      res.status(400).json({ error: 'clearSpendAlert must be a boolean.' });
      return;
    }
    if (body.reinitializeCanary !== undefined && typeof body.reinitializeCanary !== 'boolean') {
      res.status(400).json({ error: 'reinitializeCanary must be a boolean.' });
      return;
    }
    const result = engine.acknowledgeWalletSpendCanary({
      ...(body.clearSpendAlert !== undefined ? { clearSpendAlert: body.clearSpendAlert } : {}),
      ...(body.reinitializeCanary !== undefined
        ? { reinitializeCanary: body.reinitializeCanary }
        : {}),
    });
    res.json(result);
  });

  // 6d-4. Tier 2 #12 Continuous Runtime Binary Integrity Verification Routes
  app.get('/api/security/binary-integrity', (_req, res) => {
    res.json({
      ok: true,
      status: engine.getBinaryIntegrityStatus(),
    });
  });

  app.post('/api/security/binary-integrity/config', (req, res) => {
    const validation = validateBinaryIntegrityConfigPartial(req.body);
    if (!validation.ok || !validation.value) {
      res.status(400).json({
        error: validation.error || 'Invalid binary integrity configuration.',
      });
      return;
    }
    res.json(engine.updateBinaryIntegrityConfig(validation.value));
  });

  app.post(
    '/api/security/binary-integrity/verify',
    enforceOsProbeRateLimit,
    asyncHandler(async (_req, res) => {
      const status = await engine.verifyBinaryIntegrityNow();
      res.json({
        ok: status.status !== 'mismatch',
        status,
        state: engine.getState(),
      });
    })
  );

  app.post(
    '/api/security/binary-integrity/baseline',
    enforceOsProbeRateLimit,
    asyncHandler(async (req, res) => {
      const rawBody = req.body;
      if (
        rawBody !== undefined &&
        (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody))
      ) {
        res.status(400).json({
          error: 'Binary integrity baseline payload must be a JSON object.',
        });
        return;
      }
      const body = (rawBody ?? {}) as Record<string, unknown>;
      if (body.confirmOverwrite !== undefined && typeof body.confirmOverwrite !== 'boolean') {
        res.status(400).json({ error: 'confirmOverwrite must be a boolean.' });
        return;
      }
      const status = await engine.baselineBinaryIntegrityNow(
        body.confirmOverwrite !== undefined
          ? { confirmOverwrite: body.confirmOverwrite }
          : undefined
      );
      res.json({
        ok: status.status !== 'mismatch',
        status,
        state: engine.getState(),
      });
    })
  );

  // 6d-5. Tier 2 #13 Backup Drift Detection, Scheduled Integrity Checks & Config Snapshots Routes
  app.get('/api/security/backup-guard', (_req, res) => {
    res.json({
      ok: true,
      status: engine.getBackupGuardStatus(),
    });
  });

  app.post('/api/security/backup-guard/config', (req, res) => {
    const validation = validateBackupGuardConfigPartial(req.body);
    if (!validation.ok || !validation.value) {
      res.status(400).json({
        error: validation.error || 'Invalid backup guard configuration.',
      });
      return;
    }
    res.json(engine.updateBackupGuardConfig(validation.value));
  });

  app.post(
    '/api/security/backup-guard/check',
    enforceOsProbeRateLimit,
    asyncHandler(async (_req, res) => {
      const status = await engine.runBackupGuardCheckNow();
      res.json({
        ok: status.lastIntegrityOk !== false && !status.cloudScanError,
        status,
        state: engine.getState(),
      });
    })
  );

  app.post(
    '/api/security/backup-guard/snapshot',
    enforceOsProbeRateLimit,
    asyncHandler(async (_req, res) => {
      const snapshot = await engine.createBackupConfigSnapshotNow();
      const status = engine.getBackupGuardStatus();
      res.json({
        ok: snapshot !== null,
        snapshot,
        status,
        state: engine.getState(),
      });
    })
  );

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
      const payload: DesktopPowerEventPayload = {
        event: body.event as DesktopPowerEventType,
        ...(typeof body.timestampIso === 'string' ? { timestampIso: body.timestampIso } : {}),
        ...(typeof body.onBattery === 'boolean' ? { onBattery: body.onBattery } : {}),
        ...(body.batteryPercent === null ||
        (typeof body.batteryPercent === 'number' && Number.isFinite(body.batteryPercent))
          ? { batteryPercent: body.batteryPercent }
          : {}),
        ...(body.estimatedRuntimeMinutes === null ||
        (typeof body.estimatedRuntimeMinutes === 'number' &&
          Number.isFinite(body.estimatedRuntimeMinutes))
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
    for (const key of [
      'powerBlockerActive',
      'openAtLogin',
      'trayActive',
      'webRtcHardened',
    ] as const) {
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

  app.get('/api/alerts/config', (_req, res) => {
    res.json({
      ok: true,
      status: engine.getAlertNotifierStatus(),
    });
  });

  app.post('/api/alerts/config', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ ok: false, error: 'Alert config payload must be a JSON object.' });
      return;
    }
    const payload: AlertNotifierConfigUpdatePayload = {};
    const validProviders = new Set<AlertNotifierProvider>(['none', 'webhook', 'telegram', 'discord']);

    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') {
        res.status(400).json({ ok: false, error: 'enabled must be a boolean.' });
        return;
      }
      payload.enabled = body.enabled;
    }
    if (body.provider !== undefined) {
      if (typeof body.provider !== 'string' || !validProviders.has(body.provider as AlertNotifierProvider)) {
        res.status(400).json({
          ok: false,
          error: 'provider must be one of none, webhook, telegram, or discord.',
        });
        return;
      }
      payload.provider = body.provider as AlertNotifierProvider;
    }
    if (body.secretUrlOrToken !== undefined) {
      if (typeof body.secretUrlOrToken !== 'string' || body.secretUrlOrToken.length > 2048) {
        res.status(400).json({
          ok: false,
          error: 'secretUrlOrToken must be a string (<= 2048 chars).',
        });
        return;
      }
      payload.secretUrlOrToken = body.secretUrlOrToken;
    }
    if (body.clearSecret !== undefined) {
      if (typeof body.clearSecret !== 'boolean') {
        res.status(400).json({ ok: false, error: 'clearSecret must be a boolean.' });
        return;
      }
      payload.clearSecret = body.clearSecret;
    }
    if (body.telegramChatId !== undefined) {
      if (typeof body.telegramChatId !== 'string' || body.telegramChatId.length > 64) {
        res.status(400).json({ ok: false, error: 'telegramChatId must be a string (<= 64 chars).' });
        return;
      }
      payload.telegramChatId = body.telegramChatId;
    }
    if (body.cooldownSeconds !== undefined) {
      const cd = Number(body.cooldownSeconds);
      if (!Number.isFinite(cd) || cd < 0 || cd > 86_400) {
        res.status(400).json({
          ok: false,
          error: 'cooldownSeconds must be a number between 0 and 86400.',
        });
        return;
      }
      payload.cooldownSeconds = Math.round(cd);
    }
    for (const bKey of [
      'respectQuietHours',
      'urgentOverrideQuietHours',
      'redactAddressesAndBalances',
    ] as const) {
      if (body[bKey] !== undefined) {
        if (typeof body[bKey] !== 'boolean') {
          res.status(400).json({ ok: false, error: `${bKey} must be a boolean.` });
          return;
        }
        payload[bKey] = body[bKey];
      }
    }
    if (body.subscribedEvents !== undefined) {
      if (!Array.isArray(body.subscribedEvents)) {
        res.status(400).json({ ok: false, error: 'subscribedEvents must be an array of strings.' });
        return;
      }
      payload.subscribedEvents = body.subscribedEvents.map((e: unknown) => String(e));
    }

    const result = engine.updateAlertNotifierConfig(payload);
    if (!result.ok) {
      res.status(400).json({
        ok: false,
        error: result.error || 'Failed to update alert configuration.',
        status: result.status,
        state: result.state,
      });
      return;
    }
    res.json({
      ok: true,
      status: result.status,
      state: result.state,
    });
  });

  app.post(
    '/api/alerts/test',
    enforceOsProbeRateLimit,
    asyncHandler(async (_req, res) => {
      const result = await engine.sendTestAlert();
      res.json(result);
    })
  );

  app.post('/api/hud-security/config', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'HUD security config payload must be a JSON object.' });
      return;
    }
    const partial: Partial<HudSecurityConfig> = {};
    for (const key of [
      'contentProtectionEnabled',
      'lockOnWindowsLockScreen',
      'closeToTrayOnClose',
    ] as const) {
      if (body[key] !== undefined) {
        if (typeof body[key] !== 'boolean') {
          res.status(400).json({ error: `${key} must be a boolean.` });
          return;
        }
        partial[key] = body[key];
      }
    }
    if (body.idleLockMinutes !== undefined) {
      const mins = Number(body.idleLockMinutes);
      if (!Number.isFinite(mins) || mins < 0 || mins > 1440) {
        res.status(400).json({ error: 'idleLockMinutes must be a number between 0 and 1440.' });
        return;
      }
      partial.idleLockMinutes = Math.round(mins);
    }
    res.json(engine.updateHudSecurityConfig(partial));
  });

  app.post('/api/safeguards/drill', (req, res) => {
    if (rejectDrillIfMainnet(res)) return;
    const drill = req.body?.drill;
    if (drill !== 'fragmented_utxos' && drill !== 'low_peers' && drill !== 'clock_drift') {
      res.status(400).json({ error: 'Invalid safeguard drill type.' });
      return;
    }
    engine.triggerSafeguardDrill(drill);
    res.json(engine.getState());
  });

  // 7. PC Watchdog, VPN Drop Guard (Any VPN) & Windows 11 Deployment Artifacts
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
      'expressVpnDropGuard',
      'vpnDropGuard',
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
    if (body.vpnCheckupCompleted !== undefined) {
      if (
        !body.vpnCheckupCompleted ||
        typeof body.vpnCheckupCompleted !== 'object' ||
        Array.isArray(body.vpnCheckupCompleted)
      ) {
        res.status(400).json({ error: 'vpnCheckupCompleted must be a plain object.' });
        return;
      }
      const existingCheckup = engine.getState().watchdogConfig.vpnCheckupCompleted;
      const checkup: WatchdogConfig['vpnCheckupCompleted'] = {
        launchAndConnectOnStartup: existingCheckup.launchAndConnectOnStartup,
        pinnedSingleNearbyCity: existingCheckup.pinnedSingleNearbyCity,
        matchedSplitTunneling: existingCheckup.matchedSplitTunneling,
      };
      for (const k of [
        'launchAndConnectOnStartup',
        'pinnedSingleNearbyCity',
        'matchedSplitTunneling',
      ] as const) {
        if (body.vpnCheckupCompleted[k] !== undefined) {
          if (typeof body.vpnCheckupCompleted[k] !== 'boolean') {
            res.status(400).json({ error: `vpnCheckupCompleted.${k} must be a boolean.` });
            return;
          }
          checkup[k] = body.vpnCheckupCompleted[k];
        }
      }
      clean.vpnCheckupCompleted = checkup;
    }
    engine.updateWatchdogConfig(clean);
    res.json(engine.getState());
  });

  app.post('/api/watchdog/drill', (req, res) => {
    if (rejectDrillIfMainnet(res)) return;
    const drill = req.body?.drill;
    if (drill !== 'windows_reboot' && drill !== 'vpn_drop' && drill !== 'expressvpn_drop') {
      res.status(400).json({ error: 'Invalid drill type.' });
      return;
    }
    engine.triggerResilienceDrill(drill);
    res.json(engine.getState());
  });

  app.get('/api/windows-artifacts', (_req, res) => {
    const state = engine.getState();
    const coreUpdater = state.configSync.coreUpdater;
    const artifacts = generateWindows11Artifacts({
      autoResumeAfterReboot: state.watchdogConfig.autoResumeAfterReboot,
      keepPcAwakeWhileStaking: state.watchdogConfig.keepPcAwakeWhileStaking,
      expressVpnDropGuard: state.watchdogConfig.expressVpnDropGuard,
      vpnDropGuard: state.watchdogConfig.vpnDropGuard ?? state.watchdogConfig.expressVpnDropGuard,
      nodeRpcBind: state.sharedNodeDaemon.rpcBindAddress,
      walletRpcBind: state.sharedNodeDaemon.walletRpcBindAddress,
      hudBindAddress: `${BIND_HOST}:${PORT}`,
      hudPort: PORT,
      authMode: state.startupController.walletPhase.authMode,
      autoInstallUpdates: state.fullStackUpdater.autoInstallEnabled,
      autoRollbackOnFailure: state.fullStackUpdater.autoRollbackOnFailure,
      belowNormalDuringSync: state.resourceGuard.config.belowNormalDuringSync,
      installedCoreVersion: coreUpdater.installedVersion,
      minSupportedCoreVersion: coreUpdater.coreCompatibility?.minSupportedVersion,
      maxTestedCoreVersionExclusive: coreUpdater.coreCompatibility?.maxTestedVersionExclusive,
      supportedCoreRangeLabel: coreUpdater.supportedCoreRangeLabel,
      pinnedVpnAdapterName: state.vpnGuardConfig?.pinnedAdapterName ?? null,
      maintenanceWindow: {
        enabled: maintenanceWindow.enabled,
        startHour: maintenanceWindow.startHour,
        endHour: maintenanceWindow.endHour,
      },
    });
    const structured = toStructuredWindows11Artifacts(artifacts);
    res.json({ artifacts, structured });
  });

  // 7b. PC Resource Guard Routes (Live Telemetry, Tiered Scaling, 3D Eco Mode & Low-Disk Emergency Brake)
  app.post('/api/resource-guard/config', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'Resource guard config payload must be a JSON object.' });
      return;
    }
    const partial: {
      ecoModeEnabled?: boolean;
      belowNormalDuringSync?: boolean;
      autoEnforceHardwareLimit?: boolean;
      scalingTier?: ResourceGuardScalingTier;
      customPoolCap?: number;
      lowDiskBrakeEnabled?: boolean;
      autoQuiesceOnCriticalDisk?: boolean;
    } = {};

    const boolKeys = [
      'ecoModeEnabled',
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

  app.post('/api/resource-guard/drill', (req, res) => {
    const drill = req.body?.drill;
    if (drill !== 'normal' && rejectDrillIfMainnet(res)) return;
    const allowed = new Set([
      'normal',
      'high_ram_warning',
      'low_disk_warning',
      'low_disk_emergency_brake',
      'critical_disk_quiesce',
      'heavy_initial_sync',
      'simulate_8gb_pc',
    ]);
    if (typeof drill !== 'string' || !allowed.has(drill)) {
      res.status(400).json({ error: 'Invalid PC Resource Guard drill scenario.' });
      return;
    }
    engine.pcResourceGuard.triggerDrill(drill as never);
    res.json(engine.getState());
  });

  // 8. Autonomous Config, Endpoint & Mintlayer Core Update Engine Routes
  app.post(
    '/api/config-sync/redetect',
    enforceOsProbeRateLimit,
    asyncHandler(async (_req, res) => {
      await engine.configUpdateEngine.runFullRedetectAndSync(true);
      res.json(engine.getState());
    })
  );

  app.post(
    '/api/config-sync/simulate',
    asyncHandler(async (req, res) => {
      if (rejectDrillIfMainnet(res)) return;
      const scenario = req.body?.scenario;
      const allowed = new Set([
        'port_conflict',
        'indexer_failover',
        'routine_update',
        'mandatory_hard_fork',
      ]);
      if (typeof scenario !== 'string' || !allowed.has(scenario)) {
        res.status(400).json({ error: 'Invalid config-sync scenario.' });
        return;
      }
      await engine.configUpdateEngine.triggerScenarioDrill(scenario as never);
      res.json(engine.getState());
    })
  );

  // 9. Strict Sync-Order Startup, SHA-256 Binary Verification & Crash Recovery Routes
  app.post('/api/startup/retry-download', (_req, res) => {
    if (rejectDrillIfMainnet(res)) return;
    engine.startupController.runFullStartupSequence(
      'Retrying official Windows binary download & SHA-256 verification'
    );
    res.json(engine.getState());
  });

  app.post('/api/startup/graceful-restart', (_req, res) => {
    if (rejectDrillIfMainnet(res)) return;
    engine.startupController.triggerGracefulRestart();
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

  app.post('/api/startup/simulate-hash-mismatch', (_req, res) => {
    if (rejectDrillIfMainnet(res)) return;
    engine.startupController.simulateHashMismatchAbort();
    res.json(engine.getState());
  });

  app.post('/api/startup/simulate-node-crash', (_req, res) => {
    if (rejectDrillIfMainnet(res)) return;
    engine.startupController.simulateNodeCrashRecovery();
    res.json(engine.getState());
  });

  // 10. Autonomous Full-Stack Update Engine Routes (Core Binary Swap, Auto-Rollback & App Self-Update)
  app.post('/api/updates/settings', (req, res) => {
    const body = req.body || {};
    const partial: { autoInstallEnabled?: boolean; autoRollbackOnFailure?: boolean } = {};
    if (body.autoInstallEnabled !== undefined) {
      if (typeof body.autoInstallEnabled !== 'boolean') {
        res.status(400).json({ error: 'autoInstallEnabled must be a boolean.' });
        return;
      }
      partial.autoInstallEnabled = body.autoInstallEnabled;
    }
    if (body.autoRollbackOnFailure !== undefined) {
      if (typeof body.autoRollbackOnFailure !== 'boolean') {
        res.status(400).json({ error: 'autoRollbackOnFailure must be a boolean.' });
        return;
      }
      partial.autoRollbackOnFailure = body.autoRollbackOnFailure;
    }
    engine.updateFullStackUpdateSettings(partial);
    res.json(engine.getState());
  });

  app.post(
    '/api/updates/check-and-apply',
    asyncHandler(async (_req, res) => {
      await engine.fullStackUpdateEngine.checkAndApplyUpdatesNow();
      res.json(engine.getState());
    })
  );

  app.post('/api/updates/apply-core', (_req, res) => {
    if (rejectDrillIfMainnet(res)) return;
    const fu = engine.fullStackUpdateEngine.getState();
    const target = fu.coreBinaryUpdate.stagedVersion || fu.coreBinaryUpdate.latestVersion;
    engine.fullStackUpdateEngine.executeSafeCoreBinarySwap(target, {
      simulateHealthTimeout: false,
      reason: 'Operator approved Mintlayer Core binary swap',
    });
    res.json(engine.getState());
  });

  app.post('/api/updates/apply-app', (_req, res) => {
    if (rejectDrillIfMainnet(res)) return;
    engine.fullStackUpdateEngine.applyAppSelfUpdate();
    res.json(engine.getState());
  });

  app.post('/api/updates/rollback-now', (_req, res) => {
    if (rejectDrillIfMainnet(res)) return;
    const fu = engine.fullStackUpdateEngine.getState();
    const prev = fu.coreBinaryUpdate.previousVersion || 'v1.5.0';
    engine.fullStackUpdateEngine.performRollbackToPrevious(
      `Manual operator rollback requested — restoring verified Mintlayer Core ${prev} from preserved binary folder.`
    );
    res.json(engine.getState());
  });

  app.post('/api/updates/drill', (req, res) => {
    if (rejectDrillIfMainnet(res)) return;
    const drill = req.body?.drill;
    const allowed = new Set([
      'routine_core_swap',
      'failed_health_rollback',
      'hard_fork_pause',
      'app_self_update',
      'staged_sha_mismatch',
    ]);
    if (typeof drill !== 'string' || !allowed.has(drill)) {
      res.status(400).json({ error: 'Invalid update drill type.' });
      return;
    }
    engine.fullStackUpdateEngine.triggerDrill(drill as never);
    res.json(engine.getState());
  });

  let server: http.Server | null = null;
  let shutdownInitiated = false;

  const finalizeServerShutdown = () => {
    if (shutdownInitiated) return;
    shutdownInitiated = true;
    try {
      companionService.dispose();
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
      const forceExitTimer = setTimeout(() => process.exit(0), 5_000);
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

  // 11. Windows 11 Electron Desktop Honest Safe Shutdown Hook (C2, M16)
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
      const shutdownResult = await engine.executeGracefulShutdown(mode);
      try {
        companionService.dispose();
      } catch {
        // Non-fatal
      }
      res.once('finish', () => {
        setTimeout(() => finalizeServerShutdown(), 150).unref?.();
      });
      res.json(shutdownResult);
    })
  );

  // Fail closed on unknown or removed /api/* routes so they never fall through to the SPA catch-all without CSP
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  // Mount Vite dev middleware or serve static build (used by Electron packaged desktop app)
  if (process.env.NODE_ENV === 'production') {
    const distPath = process.env.ML_DESKTOP_DIST_DIR
      ? path.resolve(process.env.ML_DESKTOP_DIST_DIR)
      : path.resolve(__dirname, 'dist');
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
    void engine
      .executeGracefulShutdown('hud_only')
      .catch(() => undefined)
      .finally(() => finalizeServerShutdown());
  };

  process.once('SIGINT', handleSignalShutdown);
  process.once('SIGTERM', handleSignalShutdown);
}

startServer().catch((err) => {
  console.error('Failed to start ML-PoolOps server:', err);
  process.exit(1);
});
