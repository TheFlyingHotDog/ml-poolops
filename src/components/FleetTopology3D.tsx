import {
  AlertTriangle,
  ArrowDownToLine,
  ChevronDown,
  ChevronUp,
  CircleDot,
  Eye,
  GitBranch,
  LayoutGrid,
  Leaf,
  Maximize2,
  Minimize2,
  Minus,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Tag,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { formatBlocksToEta, formatCountdownSeconds, formatMl, formatUsd } from '../lib/api';
import { formatAddressPreviewEnds } from '../shared/clipboardSecurity';
import {
  MAX_GLOBAL_FLEET_POOLS,
  type OrchestratorState,
  type SimSpeed,
  type StakingPool,
  type WalletRpcAuthMode,
} from '../shared/types';
import { ConfigSyncCard } from './ConfigSyncCard';
import { NoviceTerm } from './NoviceTerm';
import { StartupControllerCard } from './StartupControllerCard';

type CameraPreset = 'overview' | 'core' | 'selected' | 'top';
type LayoutMode = 'rings' | 'grid';
type ConduitMode = 'clean' | 'all';

interface PoolPlacement {
  pool: StakingPool;
  index: number;
  position: THREE.Vector3;
  ringIndex: number;
  ringRadius: number;
  angle: number;
  crownY: number;
}

interface FleetLayoutResult {
  placements: PoolPlacement[];
  ringRadii: number[];
  outerExtent: number;
  pylonX: number;
  mainWalletPos: THREE.Vector3;
  coldVaultPos: THREE.Vector3;
  towerScale: number;
  ringCount: number;
}

interface FleetTopology3DProps {
  state: OrchestratorState;
  noviceMode: boolean;
  onSetSimSpeed: (speed: SimSpeed) => void;
  onSetPoolCount: (count: number) => void;
  onCreateMainnetPoolConfirmed: (opts?: {
    count?: number;
    pledgeMl?: number;
    selfDelegationMl?: number;
    costPerBlockMl?: number;
    marginRatioPct?: number;
    coldDecommissionAddress?: string;
    label?: string;
  }) => Promise<boolean | void>;
  onPoolAction: (
    poolId: string,
    action:
      | 'pause_maintenance'
      | 'resume_staking'
      | 'decommission_permanent'
      | 'harvest_now'
      | 'extend_hold_3d'
      | 'cancel_hold_indefinite'
      | 'simulate_surge'
      | 'simulate_outflow'
  ) => Promise<boolean | void> | void;
  onRedetectConfigSync: () => Promise<void>;
  onApplyCoreUpdate: () => Promise<void>;
  onOpenProtectionTab: () => void;
  onRetryBinaryDownload: () => Promise<void>;
  onGracefulRestart: () => Promise<void>;
  onSetAuthMode: (mode: WalletRpcAuthMode) => Promise<void>;
  onSimulateHashMismatch: () => Promise<void>;
  onSimulateNodeCrash: () => Promise<void>;
  onToggleEcoMode: (enabled: boolean) => Promise<void>;
}

const _camTargetPos = new THREE.Vector3();
const _camLookAt = new THREE.Vector3();
const _tmpVec = new THREE.Vector3();
const _projVec = new THREE.Vector3();

function getPoolPledgeHeight(pledgeMl: number): number {
  return THREE.MathUtils.clamp(1.2 + (pledgeMl / 120_000) * 1.6, 1.3, 3.1);
}

/**
 * Computes spacious, collision-free 3D positions for 1 to 50+ pools
 * using either staggered concentric orbital rings or a clean data-center grid.
 */
function computeFleetLayout(pools: StakingPool[], layoutMode: LayoutMode): FleetLayoutResult {
  const count = pools.length;
  const towerScale = count > 100 ? 0.72 : count > 50 ? 0.78 : count > 26 ? 0.84 : count > 14 ? 0.92 : 1.0;

  if (count === 0) {
    const outerExtent = 6.2;
    const pylonX = outerExtent + 5.2;
    return {
      placements: [],
      ringRadii: [6.2],
      outerExtent,
      pylonX,
      mainWalletPos: new THREE.Vector3(pylonX, 0, -1.8),
      coldVaultPos: new THREE.Vector3(-pylonX, 0, -1.8),
      towerScale: 1.0,
      ringCount: 1,
    };
  }

  if (layoutMode === 'grid') {
    const step = count > 24 ? 4.35 : 4.65;
    const candidateCoords: Array<{ gx: number; gz: number; dist: number; shell: number }> = [];
    let shell = 1;
    while (candidateCoords.length < count) {
      for (let gz = -shell; gz <= shell; gz++) {
        for (let gx = -shell; gx <= shell; gx++) {
          if (Math.max(Math.abs(gx), Math.abs(gz)) !== shell) continue;
          const wx = gx * step;
          const wz = gz * step;
          const dist = Math.hypot(wx, wz);
          if (dist < 4.2) continue;
          candidateCoords.push({ gx, gz, dist, shell });
        }
      }
      shell++;
    }

    // Pick the most compact balanced shell cells, then order cleanly left-to-right, back-to-front
    candidateCoords.sort((a, b) => a.shell - b.shell || a.dist - b.dist || a.gz - b.gz || a.gx - b.gx);
    const chosen = candidateCoords.slice(0, count);
    chosen.sort((a, b) => a.gz - b.gz || a.gx - b.gx);

    let maxRadius = 6.2;
    let maxAbsX = 6.2;
    const placements: PoolPlacement[] = pools.map((pool, idx) => {
      const slot = chosen[idx];
      const x = slot.gx * step;
      const z = slot.gz * step;
      const r = Math.hypot(x, z);
      maxRadius = Math.max(maxRadius, r);
      maxAbsX = Math.max(maxAbsX, Math.abs(x));
      const pledgeH = getPoolPledgeHeight(pool.pledgeMl);
      return {
        pool,
        index: idx,
        position: new THREE.Vector3(x, 0, z),
        ringIndex: slot.shell - 1,
        ringRadius: r,
        angle: Math.atan2(z, x),
        crownY: (0.88 + pledgeH) * towerScale,
      };
    });

    const pylonX = Math.max(10.8, maxAbsX + 5.6);
    return {
      placements,
      ringRadii: [],
      outerExtent: Math.max(maxRadius, maxAbsX),
      pylonX,
      mainWalletPos: new THREE.Vector3(pylonX, 0, 0),
      coldVaultPos: new THREE.Vector3(-pylonX, 0, 0),
      towerScale,
      ringCount: 0,
    };
  }

  // Concentric staggered orbital rings (dynamically expands beyond 100 pools up to 250+ with clean clearance)
  const ringSpecs: Array<{ radius: number; capacity: number }> =
    count <= 8
      ? [{ radius: count <= 4 ? 5.6 : count <= 6 ? 6.2 : 6.8, capacity: 8 }]
      : [
          { radius: 6.4, capacity: 8 },
          { radius: 11.2, capacity: 14 },
          { radius: 15.8, capacity: 20 },
          { radius: 20.4, capacity: 26 },
          { radius: 25.0, capacity: 32 },
        ];
  let ringTotalCapacity = ringSpecs.reduce((acc, r) => acc + r.capacity, 0);
  while (ringTotalCapacity < count) {
    const prev = ringSpecs[ringSpecs.length - 1];
    const nextSpec = { radius: Number((prev.radius + 4.6).toFixed(1)), capacity: prev.capacity + 6 };
    ringSpecs.push(nextSpec);
    ringTotalCapacity += nextSpec.capacity;
  }

  const placements: PoolPlacement[] = [];
  const ringRadii: number[] = [];
  let remaining = count;
  let poolCursor = 0;

  for (let rIdx = 0; rIdx < ringSpecs.length && remaining > 0; rIdx++) {
    const spec = ringSpecs[rIdx];
    const inThisRing = Math.min(spec.capacity, remaining);
    ringRadii.push(spec.radius);

    // Half-step angular stagger between consecutive rings for clear visual sightlines
    const baseAngleOffset = Math.PI / 6 + (rIdx % 2 === 1 ? Math.PI / Math.max(inThisRing, 6) : 0);

    for (let slot = 0; slot < inThisRing; slot++) {
      const pool = pools[poolCursor];
      const angle = (slot / inThisRing) * Math.PI * 2 + baseAngleOffset;
      const x = Math.cos(angle) * spec.radius;
      const z = Math.sin(angle) * spec.radius;
      const pledgeH = getPoolPledgeHeight(pool.pledgeMl);

      placements.push({
        pool,
        index: poolCursor,
        position: new THREE.Vector3(x, 0, z),
        ringIndex: rIdx,
        ringRadius: spec.radius,
        angle,
        crownY: (0.88 + pledgeH) * towerScale,
      });
      poolCursor++;
    }
    remaining -= inThisRing;
  }

  const outerExtent = ringRadii[ringRadii.length - 1] ?? 6.2;
  const pylonX = outerExtent + 5.2;

  return {
    placements,
    ringRadii,
    outerExtent,
    pylonX,
    mainWalletPos: new THREE.Vector3(pylonX, 0, -1.8),
    coldVaultPos: new THREE.Vector3(-pylonX, 0, -1.8),
    towerScale,
    ringCount: ringRadii.length,
  };
}

function getPoolStateColor(state: StakingPool['state']): number {
  switch (state) {
    case 'CREATING_POOL':
      return 0x38bdf8; // Sky (confirming)
    case 'STAKING_ACTIVE':
      return 0x10b981; // Emerald
    case 'OVERSATURATED_HOLD':
      return 0xf59e0b; // Amber
    case 'PAUSED_MAINTENANCE':
      return 0x38bdf8; // Sky
    case 'DECOMMISSIONING':
    case 'UNBONDING_LOCK':
      return 0xef4444; // Crimson
    case 'SWEPT_COMPLETE':
      return 0x64748b; // Slate
    default:
      return 0x94a3b8;
  }
}

function getPoolStateLabel(state: StakingPool['state']): { text: string; tone: string } {
  switch (state) {
    case 'CREATING_POOL':
      return { text: 'Confirming on Chain (Mempool)', tone: 'text-sky-300' };
    case 'STAKING_ACTIVE':
      return { text: 'Active · Signing Blocks', tone: 'text-emerald-400' };
    case 'OVERSATURATED_HOLD':
      return { text: 'Oversaturated · Hold Timer Active', tone: 'text-amber-400' };
    case 'PAUSED_MAINTENANCE':
      return { text: 'Maintenance Pause (No Lockup)', tone: 'text-sky-400' };
    case 'DECOMMISSIONING':
      return { text: 'Decommissioning · Awaiting Cold QR Sign', tone: 'text-amber-300' };
    case 'UNBONDING_LOCK':
      return { text: 'Unbonding Lock (7,200 Blocks)', tone: 'text-rose-400' };
    case 'SWEPT_COMPLETE':
      return { text: 'Decommissioned · Swept to Cold', tone: 'text-slate-400' };
    default:
      return { text: state.replace(/_/g, ' '), tone: 'text-slate-300' };
  }
}

function createRadialContactTexture(): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const grad = ctx.createRadialGradient(size / 2, size / 2, 4, size / 2, size / 2, size / 2);
    grad.addColorStop(0, 'rgba(0,0,0,0.65)');
    grad.addColorStop(0.55, 'rgba(0,0,0,0.22)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createFloorGridTexture(): THREE.CanvasTexture {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#0b1220';
    ctx.fillRect(0, 0, size, size);

    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 1;
    const step = 64;
    for (let i = 0; i <= size; i += step) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i, size);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(0, i);
      ctx.lineTo(size, i);
      ctx.stroke();
    }

    ctx.strokeStyle = 'rgba(56, 189, 248, 0.2)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(32, 32);
  return tex;
}

/**
 * Builds the 7-part composite Shared Mintlayer `node-daemon` Core Spire at (0, 0, 0).
 */
function buildSharedNodeSpire(contactTex: THREE.CanvasTexture): THREE.Group {
  const group = new THREE.Group();
  group.name = 'shared-node-daemon';

  // 1. Contact shadow disc grounded at y=0.01
  const shadowPlane = new THREE.Mesh(
    new THREE.PlaneGeometry(4.6, 4.6),
    new THREE.MeshBasicMaterial({
      map: contactTex,
      transparent: true,
      depthWrite: false,
      opacity: 0.55,
    })
  );
  shadowPlane.rotation.x = -Math.PI / 2;
  shadowPlane.position.y = 0.015;
  group.add(shadowPlane);

  // 2. Heavy octagonal base plinth
  const baseMat = new THREE.MeshStandardMaterial({
    color: 0x1e293b,
    metalness: 0.75,
    roughness: 0.35,
  });
  const basePlinth = new THREE.Mesh(new THREE.CylinderGeometry(1.45, 1.75, 0.42, 8), baseMat);
  basePlinth.position.y = 0.21;
  basePlinth.castShadow = true;
  basePlinth.receiveShadow = true;
  group.add(basePlinth);

  // 3. Brushed titanium mid-column
  const midMat = new THREE.MeshPhysicalMaterial({
    color: 0x334155,
    metalness: 0.9,
    roughness: 0.22,
    clearcoat: 0.4,
  });
  const column = new THREE.Mesh(new THREE.CylinderGeometry(0.88, 1.12, 2.3, 8), midMat);
  column.position.y = 1.56;
  column.castShadow = true;
  group.add(column);

  // 4. Synced chain-state glowing inner core ring
  const coreGlowMat = new THREE.MeshStandardMaterial({
    color: 0x10b981,
    emissive: 0x10b981,
    emissiveIntensity: 0.85,
    metalness: 0.2,
    roughness: 0.4,
  });
  const coreBand = new THREE.Mesh(new THREE.CylinderGeometry(0.96, 0.96, 0.34, 24), coreGlowMat);
  coreBand.position.y = 1.85;
  group.add(coreBand);

  // 5. Outer orbital data ring (rotates slowly)
  const ringMat = new THREE.MeshStandardMaterial({
    color: 0x38bdf8,
    emissive: 0x0284c7,
    emissiveIntensity: 0.55,
    metalness: 0.85,
    roughness: 0.2,
  });
  const orbitRing = new THREE.Mesh(new THREE.TorusGeometry(1.55, 0.055, 12, 48), ringMat);
  orbitRing.rotation.x = Math.PI / 2;
  orbitRing.position.y = 1.85;
  orbitRing.name = 'node-orbit-ring';
  group.add(orbitRing);

  // 6. Upper crown cap
  const crown = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.92, 0.58, 8), baseMat);
  crown.position.y = 2.98;
  crown.castShadow = true;
  group.add(crown);

  // 7. Beacon mast & tip
  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.1, 0.95, 12), midMat);
  mast.position.y = 3.68;
  group.add(mast);

  const beaconTip = new THREE.Mesh(new THREE.OctahedronGeometry(0.24, 0), coreGlowMat);
  beaconTip.position.y = 4.25;
  beaconTip.name = 'node-beacon-tip';
  group.add(beaconTip);

  return group;
}

/**
 * Builds an orbital external wallet pylon (Main Wallet Harvest Destination or Cold Decommission Vault).
 */
function buildVaultPylon(
  colorHex: number,
  contactTex: THREE.CanvasTexture,
  name: string
): THREE.Group {
  const group = new THREE.Group();
  group.name = name;

  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(2.6, 2.6),
    new THREE.MeshBasicMaterial({
      map: contactTex,
      transparent: true,
      depthWrite: false,
      opacity: 0.45,
    })
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = 0.015;
  group.add(shadow);

  const plinth = new THREE.Mesh(
    new THREE.BoxGeometry(1.35, 0.28, 1.35),
    new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.72, roughness: 0.35 })
  );
  plinth.position.y = 0.14;
  plinth.castShadow = true;
  group.add(plinth);

  const body = new THREE.Mesh(
    new THREE.CylinderGeometry(0.46, 0.56, 1.35, 6),
    new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.85, roughness: 0.25 })
  );
  body.position.y = 0.95;
  body.castShadow = true;
  group.add(body);

  const gem = new THREE.Mesh(
    new THREE.OctahedronGeometry(0.32, 0),
    new THREE.MeshStandardMaterial({
      color: colorHex,
      emissive: colorHex,
      emissiveIntensity: 0.7,
      metalness: 0.35,
      roughness: 0.2,
    })
  );
  gem.position.y = 1.95;
  gem.name = 'vault-gem';
  group.add(gem);

  return group;
}

/**
 * Builds an 8-part composite Staking Pool Tower scaled to pledge & saturation.
 */
function buildPoolTower(
  pool: StakingPool,
  isSelected: boolean,
  contactTex: THREE.CanvasTexture,
  towerScale: number,
  isCrowdedFleet: boolean
): THREE.Group {
  const group = new THREE.Group();
  const animRefs: {
    selfOrbit?: THREE.Object3D;
    poolBeacon?: THREE.Object3D;
    selectedHalo?: THREE.Object3D;
  } = {};
  group.userData = { poolId: pool.id, animRefs };
  group.scale.setScalar(towerScale);

  const stateColor = getPoolStateColor(pool.state);
  const isAlert = pool.state === 'OVERSATURATED_HOLD' || pool.state === 'UNBONDING_LOCK';
  const dimFactor = isCrowdedFleet && !isSelected && !isAlert ? 0.72 : 1.0;

  // 1. Contact shadow
  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(2.85, 2.85),
    new THREE.MeshBasicMaterial({
      map: contactTex,
      transparent: true,
      depthWrite: false,
      opacity: 0.45,
    })
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = 0.015;
  group.add(shadow);

  // 2. Hexagonal base pad
  const padMat = new THREE.MeshStandardMaterial({
    color: isSelected ? 0x2c4263 : 0x182234,
    emissive: isSelected ? 0x0c4a6e : 0x000000,
    emissiveIntensity: isSelected ? 0.45 : 0,
    metalness: 0.7,
    roughness: 0.36,
  });
  const pad = new THREE.Mesh(new THREE.CylinderGeometry(0.98, 1.12, 0.26, 6), padMat);
  pad.position.y = 0.13;
  pad.castShadow = true;
  pad.receiveShadow = true;
  group.add(pad);

  // 3. Selection halo ring on floor
  if (isSelected) {
    const selRing = new THREE.Mesh(
      new THREE.RingGeometry(1.2, 1.38, 32),
      new THREE.MeshBasicMaterial({
        color: 0x38bdf8,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.9,
      })
    );
    selRing.rotation.x = -Math.PI / 2;
    selRing.position.y = 0.032;
    selRing.name = 'selected-halo-ring';
    animRefs.selectedHalo = selRing;
    group.add(selRing);
  }

  // 4. Inner pledge pillar (height proportional to pledge ML above 40,000 ML)
  const pledgeHeight = getPoolPledgeHeight(pool.pledgeMl);
  const coreMat = new THREE.MeshPhysicalMaterial({
    color: isSelected ? 0x64748b : 0x475569,
    metalness: 0.88,
    roughness: 0.22,
    clearcoat: 0.5,
  });
  const pledgePillar = new THREE.Mesh(
    new THREE.CylinderGeometry(0.41, 0.49, pledgeHeight, 6),
    coreMat
  );
  pledgePillar.position.y = 0.26 + pledgeHeight / 2;
  pledgePillar.castShadow = true;
  group.add(pledgePillar);

  // 5. Saturation containment cylinder (fills up to 100% of 600,000 ML cap)
  const satFillRatio = THREE.MathUtils.clamp(pool.saturationPct / 100, 0.08, 1.25);
  const satHeight = Math.min(satFillRatio, 1.25) * 2.1;
  const satMat = new THREE.MeshStandardMaterial({
    color: stateColor,
    emissive: stateColor,
    emissiveIntensity: (pool.state === 'OVERSATURATED_HOLD' ? 0.85 : isSelected ? 0.62 : 0.4) * dimFactor,
    transparent: true,
    opacity: (isSelected ? 0.46 : 0.34) * dimFactor,
    metalness: 0.2,
    roughness: 0.35,
    depthWrite: false,
  });
  const satShell = new THREE.Mesh(
    new THREE.CylinderGeometry(0.74, 0.74, satHeight, 20, 1, true),
    satMat
  );
  satShell.position.y = 0.26 + satHeight / 2;
  satShell.renderOrder = 2;
  group.add(satShell);

  // 6. 600k ML Saturation Cap Threshold Rim (fixed height y = 2.36)
  const capRing = new THREE.Mesh(
    new THREE.TorusGeometry(0.78, 0.025, 8, 32),
    new THREE.MeshStandardMaterial({
      color: pool.saturationPct >= pool.oversaturationThresholdPct ? 0xf59e0b : 0x64748b,
      emissive: pool.saturationPct >= pool.oversaturationThresholdPct ? 0xd97706 : 0x000000,
      emissiveIntensity: 0.5,
      metalness: 0.8,
      roughness: 0.25,
    })
  );
  capRing.rotation.x = Math.PI / 2;
  capRing.position.y = 2.36;
  group.add(capRing);

  // 7. Orbiting Self-Delegation Slot Ring (visible when selfDelegation >= 1 ML)
  if (pool.selfDelegation.enabled) {
    const delgGroup = new THREE.Group();
    delgGroup.position.y = 0.26 + pledgeHeight * 0.65;
    delgGroup.name = 'self-delegation-orbit';

    const delgRing = new THREE.Mesh(
      new THREE.TorusGeometry(0.92, 0.024, 8, 32),
      new THREE.MeshStandardMaterial({
        color: 0x38bdf8,
        emissive: 0x0284c7,
        emissiveIntensity: 0.55 * dimFactor,
        transparent: isCrowdedFleet && !isSelected,
        opacity: isCrowdedFleet && !isSelected ? 0.55 : 1.0,
        metalness: 0.7,
        roughness: 0.25,
      })
    );
    delgRing.rotation.x = Math.PI / 2;
    delgGroup.add(delgRing);

    const satNode = new THREE.Mesh(
      new THREE.SphereGeometry(0.1, 10, 10),
      new THREE.MeshStandardMaterial({
        color: 0x7dd3fc,
        emissive: 0x38bdf8,
        emissiveIntensity: 0.85 * dimFactor,
      })
    );
    satNode.position.set(0.92, 0, 0);
    delgGroup.add(satNode);
    animRefs.selfOrbit = delgGroup;
    group.add(delgGroup);
  }

  // 8. Top status crown beacon
  const crownBeacon = new THREE.Mesh(
    new THREE.OctahedronGeometry(isSelected ? 0.25 : 0.21, 0),
    new THREE.MeshStandardMaterial({
      color: stateColor,
      emissive: stateColor,
      emissiveIntensity: isSelected ? 1.05 : 0.78 * dimFactor,
      metalness: 0.3,
      roughness: 0.25,
    })
  );
  crownBeacon.position.y = 0.56 + pledgeHeight;
  crownBeacon.name = 'pool-beacon';
  animRefs.poolBeacon = crownBeacon;
  group.add(crownBeacon);

  // Invisible raycast collision cylinder on Layer 1 for crisp click & hover picking
  const hitProxy = new THREE.Mesh(
    new THREE.CylinderGeometry(1.18, 1.18, 3.6, 8),
    new THREE.MeshBasicMaterial({ visible: false })
  );
  hitProxy.position.y = 1.8;
  hitProxy.layers.set(1);
  hitProxy.userData = { poolId: pool.id };
  group.add(hitProxy);

  return group;
}

export function FleetTopology3D({
  state,
  noviceMode,
  onSetSimSpeed,
  onSetPoolCount,
  onCreateMainnetPoolConfirmed,
  onPoolAction,
  onRedetectConfigSync,
  onApplyCoreUpdate,
  onOpenProtectionTab,
  onRetryBinaryDownload,
  onGracefulRestart,
  onSetAuthMode,
  onSimulateHashMismatch,
  onSimulateNodeCrash,
  onToggleEcoMode,
}: FleetTopology3DProps) {
  const canvasMountRef = useRef<HTMLDivElement | null>(null);
  const [selectedPoolId, setSelectedPoolId] = useState<string>(state.pools[0]?.id ?? '');
  const [hoveredPoolId, setHoveredPoolId] = useState<string | null>(null);
  const [cameraPreset, setCameraPreset] = useState<CameraPreset>('overview');
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('rings');
  const [conduitMode, setConduitMode] = useState<ConduitMode>('clean');
  const [showLabels, setShowLabels] = useState<boolean>(true);
  const [expandedViewport, setExpandedViewport] = useState<boolean>(false);
  const [dockOpen, setDockOpen] = useState(true);
  const [webglError, setWebglError] = useState<string | null>(null);
  const [confirmDecommissionPool, setConfirmDecommissionPool] = useState<StakingPool | null>(null);
  const [confirmLivePoolAction, setConfirmLivePoolAction] = useState<{
    pool: StakingPool;
    action: 'pause_maintenance' | 'resume_staking' | 'harvest_now';
  } | null>(null);
  const [showDeployMainnetModal, setShowDeployMainnetModal] = useState(false);
  const [reviewedMainnetDeploy, setReviewedMainnetDeploy] = useState<{
    count: number;
    pledgeMl: number;
    selfDelegationMl: number;
    costPerBlockMl: number;
    marginRatioPct: number;
    coldDecommissionAddress: string;
    label: string;
  } | null>(null);
  const [deployingMainnetPool, setDeployingMainnetPool] = useState(false);
  const [busyPoolIds, setBusyPoolIds] = useState<Record<string, boolean>>({});

  const openDeployMainnetModal = () => {
    const activeCount = state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE').length;
    setReviewedMainnetDeploy({
      count: 1,
      pledgeMl: state.globalConfig.defaultPledgeMl,
      selfDelegationMl: state.globalConfig.defaultSelfDelegationMl,
      costPerBlockMl: state.globalConfig.defaultCostPerBlockMl,
      marginRatioPct: state.globalConfig.defaultMarginRatioPct,
      coldDecommissionAddress: state.vault.coldDecommissionAddress,
      label: `Pool #${activeCount + 1}`,
    });
    setShowDeployMainnetModal(true);
  };

  const requestLivePoolAction = (
    pool: StakingPool,
    action: 'pause_maintenance' | 'resume_staking' | 'harvest_now'
  ) => {
    if (busyPoolIds[pool.id]) return;
    if (state.mode === 'mainnet') {
      setConfirmLivePoolAction({ pool, action });
      return;
    }
    void runGuardedPoolAction(pool.id, action);
  };

  const runGuardedPoolAction = async (
    poolId: string,
    action: Parameters<FleetTopology3DProps['onPoolAction']>[1]
  ) => {
    if (busyPoolIds[poolId]) return;
    setBusyPoolIds((prev) => ({ ...prev, [poolId]: true }));
    try {
      await onPoolAction(poolId, action);
    } finally {
      setBusyPoolIds((prev) => {
        const next = { ...prev };
        delete next[poolId];
        return next;
      });
    }
  };

  // Structural fingerprint so 2-second polling ticks with unchanged 3D geometry skip WebGL teardown/rebuild
  const poolTopologyKey =
    state.pools
      .map(
        (p) =>
          `${p.id}:${p.state}:${Math.round(p.pledgeMl)}:${Math.round(p.saturationPct)}:${p.selfDelegation.enabled ? 1 : 0}:${Math.round(p.oversaturationThresholdPct)}`
      )
      .join('|') + `|${selectedPoolId}|${layoutMode}|${conduitMode}`;

  // Keep latest props & controls in refs so React updates never tear down the WebGL context
  const poolsRef = useRef<StakingPool[]>(state.pools);
  const selectedPoolIdRef = useRef<string>(selectedPoolId);
  const hoveredPoolIdRef = useRef<string | null>(hoveredPoolId);
  const presetRef = useRef<CameraPreset>(cameraPreset);
  const layoutModeRef = useRef<LayoutMode>(layoutMode);
  const conduitModeRef = useRef<ConduitMode>(conduitMode);
  const showLabelsRef = useRef<boolean>(showLabels);
  const dockOpenRef = useRef<boolean>(dockOpen);
  const cameraTransitionActiveRef = useRef<boolean>(false);
  const poolPlacementsRef = useRef<Map<string, PoolPlacement>>(new Map());
  const latestTopologyKeyRef = useRef<string>(poolTopologyKey);
  const lastTopologyKeyRef = useRef<string>('');
  const fleetDirtyRef = useRef<boolean>(false);
  const fleetBoundsRef = useRef<{
    outerExtent: number;
    pylonX: number;
    mainWalletPos: THREE.Vector3;
    coldVaultPos: THREE.Vector3;
    towerScale: number;
    layoutKey: string;
  }>({
    outerExtent: 6.2,
    pylonX: 11.4,
    mainWalletPos: new THREE.Vector3(11.4, 0, -1.8),
    coldVaultPos: new THREE.Vector3(-11.4, 0, -1.8),
    towerScale: 1.0,
    layoutKey: '',
  });
  const rebuildFleetRef = useRef<(() => void) | null>(null);
  const ecoModeRef = useRef<boolean>(state.resourceGuard.config.ecoModeEnabled);
  const requestRenderRef = useRef<(() => void) | null>(null);

  // Projected HTML overlay DOM refs (mutated directly in WebGL tick — zero React frame churn)
  const coreLabelElRef = useRef<HTMLDivElement | null>(null);
  const mainWalletLabelElRef = useRef<HTMLDivElement | null>(null);
  const coldVaultLabelElRef = useRef<HTMLDivElement | null>(null);
  const hoverTooltipElRef = useRef<HTMLDivElement | null>(null);
  const poolLabelElsRef = useRef<Map<string, HTMLDivElement>>(new Map());

  poolsRef.current = state.pools;
  selectedPoolIdRef.current = selectedPoolId;
  hoveredPoolIdRef.current = hoveredPoolId;
  layoutModeRef.current = layoutMode;
  conduitModeRef.current = conduitMode;
  showLabelsRef.current = showLabels;
  dockOpenRef.current = dockOpen;
  ecoModeRef.current = state.resourceGuard.config.ecoModeEnabled;
  latestTopologyKeyRef.current = poolTopologyKey;

  // Ensure selectedPoolId stays valid when pool count changes
  useEffect(() => {
    if (!state.pools.some((p) => p.id === selectedPoolId) && state.pools.length > 0) {
      setSelectedPoolId(state.pools[0].id);
    }
  }, [state.pools, selectedPoolId]);

  // Trigger 3D pool topology sync ONLY when structural 3D topology changes (skip hidden Eco Mode windows)
  useEffect(() => {
    if (poolTopologyKey === lastTopologyKeyRef.current) return;
    if (document.hidden && ecoModeRef.current) {
      fleetDirtyRef.current = true;
      return;
    }
    lastTopologyKeyRef.current = poolTopologyKey;
    fleetDirtyRef.current = false;
    rebuildFleetRef.current?.();
    requestRenderRef.current?.();
  }, [poolTopologyKey]);

  // Re-render once when labels, dock, or Eco Mode toggle
  useEffect(() => {
    requestRenderRef.current?.();
  }, [state.resourceGuard.config.ecoModeEnabled, showLabels, dockOpen, hoveredPoolId]);

  // Trigger smooth camera preset glide when preset changes
  const selectPreset = (preset: CameraPreset) => {
    setCameraPreset(preset);
    presetRef.current = preset;
    cameraTransitionActiveRef.current = true;
    requestRenderRef.current?.();
  };

  // Mount Three.js WebGL scene ONCE
  useEffect(() => {
    const container = canvasMountRef.current;
    if (!container) return;

    // Detect software WebGL strictly from renderer string
    const isSoftwareGl = (() => {
      const probeCanvas = document.createElement('canvas');
      const gl = probeCanvas.getContext('webgl2') || probeCanvas.getContext('webgl');
      if (!gl) return true;
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
      const gpu = String(gl.getParameter(param));
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
    })();

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: !isSoftwareGl,
        powerPreference: 'high-performance',
      });
    } catch {
      setWebglError('WebGL is unavailable in this browser context. Using tabular fleet view below.');
      return;
    }

    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
    renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.setSize(container.clientWidth || 960, container.clientHeight || 520);

    container.replaceChildren(renderer.domElement);

    const onContextLost = (e: Event) => {
      e.preventDefault();
      setWebglError('WebGL context paused. Reload or click to restore 3D topology.');
    };
    const onContextRestored = () => {
      setWebglError(null);
    };
    renderer.domElement.addEventListener('webglcontextlost', onContextLost);
    renderer.domElement.addEventListener('webglcontextrestored', onContextRestored);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x090d16);
    const sceneFog = new THREE.FogExp2(0x090d16, 0.02);
    scene.fog = sceneFog;

    // Mandatory studio environment reflections (RoomEnvironment)
    const pmremGenerator = new THREE.PMREMGenerator(renderer);
    const envTex = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;
    pmremGenerator.dispose();

    const camera = new THREE.PerspectiveCamera(
      44,
      (container.clientWidth || 960) / (container.clientHeight || 520),
      0.1,
      280
    );
    camera.position.set(0, 11.2, 17.5);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = !isSoftwareGl;
    controls.dampingFactor = 0.06;
    controls.maxPolarAngle = Math.PI / 2 - 0.06;
    controls.minDistance = 5.5;
    controls.maxDistance = 48;
    controls.target.set(0, 1.1, 0);

    // Stop scripted camera transitions immediately if user drags camera
    const onControlsStart = () => {
      cameraTransitionActiveRef.current = false;
    };
    controls.addEventListener('start', onControlsStart);

    // Balanced 3-point warm/cool studio lighting rig
    const hemiLight = new THREE.HemisphereLight(0x93c5fd, 0x0f172a, 0.76);
    scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xfff1dc, 1.65);
    keyLight.position.set(14, 24, 14);
    if (!isSoftwareGl) {
      keyLight.castShadow = true;
      keyLight.shadow.mapSize.set(1024, 1024);
      keyLight.shadow.camera.left = -20;
      keyLight.shadow.camera.right = 20;
      keyLight.shadow.camera.top = 20;
      keyLight.shadow.camera.bottom = -20;
      keyLight.shadow.camera.far = 90;
      keyLight.shadow.bias = -0.0005;
      keyLight.shadow.normalBias = 0.02;
    }
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x38bdf8, 0.78);
    rimLight.position.set(-16, 12, -16);
    scene.add(rimLight);

    // Grounded architectural deck floor (sized generously for up to 50-pool fleets)
    const floorTex = createFloorGridTexture();
    floorTex.anisotropy = renderer.capabilities.getMaxAnisotropy();
    const floorMat = new THREE.MeshStandardMaterial({
      map: floorTex,
      roughness: 0.78,
      metalness: 0.25,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
    });
    const floor = new THREE.Mesh(new THREE.CircleGeometry(78, 72), floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    scene.add(floor);

    const contactTex = createRadialContactTexture();

    // Central Shared `node-daemon` Core Spire
    const coreSpire = buildSharedNodeSpire(contactTex);
    scene.add(coreSpire);
    const coreOrbitRing = coreSpire.getObjectByName('node-orbit-ring');
    const coreBeaconTip = coreSpire.getObjectByName('node-beacon-tip');

    // Main Wallet Harvest Node (+X outer pylon) & Cold Decommission Vault Node (-X outer pylon)
    const mainWalletPylon = buildVaultPylon(0x38bdf8, contactTex, 'main-wallet-pylon');
    scene.add(mainWalletPylon);
    const mainWalletGem = mainWalletPylon.getObjectByName('vault-gem');

    const coldVaultPylon = buildVaultPylon(0xf59e0b, contactTex, 'cold-vault-pylon');
    scene.add(coldVaultPylon);
    const coldVaultGem = coldVaultPylon.getObjectByName('vault-gem');

    // Reusable hover highlight ring (zero geometry rebuilds on mouse hover)
    const hoverRingGeo = new THREE.RingGeometry(1.24, 1.4, 32);
    const hoverRingMat = new THREE.MeshBasicMaterial({
      color: 0xe2e8f0,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.72,
    });
    const hoverRing = new THREE.Mesh(hoverRingGeo, hoverRingMat);
    hoverRing.rotation.x = -Math.PI / 2;
    hoverRing.position.y = 0.036;
    hoverRing.visible = false;
    scene.add(hoverRing);

    // Dynamic fleet container
    const fleetGroup = new THREE.Group();
    scene.add(fleetGroup);

    // Animated data pulses along conduits
    interface ConduitPulse {
      mesh: THREE.Mesh;
      curve: THREE.Curve<THREE.Vector3>;
      offset: number;
      speed: number;
    }
    let conduitPulses: ConduitPulse[] = [];
    const hitProxies: THREE.Object3D[] = [];
    let animatedTowers: Array<{
      selfOrbit?: THREE.Object3D;
      poolBeacon?: THREE.Object3D;
      selectedHalo?: THREE.Object3D;
    }> = [];

    const disposeGroupChildren = (grp: THREE.Group) => {
      grp.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          const m = obj as THREE.Mesh;
          m.geometry.dispose();
          if (Array.isArray(m.material)) {
            m.material.forEach((mat) => mat.dispose());
          } else {
            m.material.dispose();
          }
        }
      });
      while (grp.children.length > 0) {
        grp.remove(grp.children[0]);
      }
    };

    const computePresetCameraTargets = (
      preset: CameraPreset,
      outPos: THREE.Vector3,
      outLook: THREE.Vector3
    ) => {
      const bounds = fleetBoundsRef.current;
      const span = Math.max(10.5, bounds.pylonX);

      if (preset === 'overview') {
        const dist = Math.max(17.0, bounds.outerExtent * 1.38 + 8.6);
        outPos.set(0, dist * 0.62, dist * 1.04);
        outLook.set(0, 1.0, 0);
      } else if (preset === 'core') {
        outPos.set(4.8, 5.1, 6.2);
        outLook.set(0, 1.9, 0);
      } else if (preset === 'top') {
        const topHeight = Math.max(22, span * 1.82);
        outPos.set(0, topHeight, 0.8);
        outLook.set(0, 0, 0);
      } else if (preset === 'selected') {
        const placement = poolPlacementsRef.current.get(selectedPoolIdRef.current);
        if (placement) {
          const pPos = placement.position;
          const radialLen = Math.hypot(pPos.x, pPos.z) || 1;
          const rx = pPos.x / radialLen;
          const rz = pPos.z / radialLen;
          // Tangent vector for a crisp 3/4 architectural inspection angle at any distance
          const tx = -rz;
          const tz = rx;
          outPos.set(pPos.x + rx * 4.8 + tx * 2.5, 4.8, pPos.z + rz * 4.8 + tz * 2.5);
          outLook.set(pPos.x, 1.45, pPos.z);
        } else {
          const dist = Math.max(17.0, bounds.outerExtent * 1.38 + 8.6);
          outPos.set(0, dist * 0.62, dist * 1.04);
          outLook.set(0, 1.0, 0);
        }
      }
    };

    let hasInitializedCamera = false;

    const rebuildFleet = () => {
      disposeGroupChildren(fleetGroup);
      conduitPulses = [];
      animatedTowers = [];
      hitProxies.length = 0;
      poolPlacementsRef.current.clear();

      const pools = poolsRef.current;
      const currentLayout = layoutModeRef.current;
      const currentConduits = conduitModeRef.current;
      const layout = computeFleetLayout(pools, currentLayout);

      const prevLayoutKey = fleetBoundsRef.current.layoutKey;
      const nextLayoutKey = `${currentLayout}:${layout.ringCount}:${Math.round(layout.outerExtent)}`;

      fleetBoundsRef.current = {
        outerExtent: layout.outerExtent,
        pylonX: layout.pylonX,
        mainWalletPos: layout.mainWalletPos,
        coldVaultPos: layout.coldVaultPos,
        towerScale: layout.towerScale,
        layoutKey: nextLayoutKey,
      };

      // Position flanking external wallet pylons dynamically outside the fleet perimeter
      mainWalletPylon.position.copy(layout.mainWalletPos);
      coldVaultPylon.position.copy(layout.coldVaultPos);

      // Adapt camera zoom range, fog density, and shadow frustum to fleet span
      controls.maxDistance = Math.max(44, layout.pylonX * 3.1);
      sceneFog.density = THREE.MathUtils.clamp(
        0.02 * (11.4 / Math.max(11.4, layout.pylonX)),
        0.0055,
        0.02
      );
      if (!isSoftwareGl && keyLight.castShadow) {
        const shadowExtent = Math.max(18, layout.pylonX + 6);
        keyLight.shadow.camera.left = -shadowExtent;
        keyLight.shadow.camera.right = shadowExtent;
        keyLight.shadow.camera.top = shadowExtent;
        keyLight.shadow.camera.bottom = -shadowExtent;
        keyLight.shadow.camera.updateProjectionMatrix();
      }

      // Snap initial camera cleanly on first mount, or glide smoothly when fleet span changes
      if (!hasInitializedCamera) {
        hasInitializedCamera = true;
        computePresetCameraTargets(presetRef.current, _camTargetPos, _camLookAt);
        camera.position.copy(_camTargetPos);
        controls.target.copy(_camLookAt);
        controls.update();
      } else if (
        prevLayoutKey !== '' &&
        prevLayoutKey !== nextLayoutKey &&
        (presetRef.current === 'overview' ||
          presetRef.current === 'top' ||
          presetRef.current === 'selected')
      ) {
        cameraTransitionActiveRef.current = true;
      }

      const isCrowdedFleet = pools.length > 10;
      const useBusRouting = currentConduits === 'clean' && (layout.ringRadii.length > 1 || currentLayout === 'grid');
      const useHarvestCollector = currentConduits === 'clean' && pools.length > 6;

      // 1. Dynamic architectural floor tracks (concentric rings or data-center plaza rails)
      if (currentLayout === 'rings') {
        layout.ringRadii.forEach((r, rIdx) => {
          const trackRing = new THREE.Mesh(
            new THREE.RingGeometry(r - 0.045, r + 0.045, 72),
            new THREE.MeshBasicMaterial({
              color: rIdx === 0 ? 0x38bdf8 : 0x334155,
              side: THREE.DoubleSide,
              transparent: true,
              opacity: rIdx === 0 ? 0.32 : 0.42,
            })
          );
          trackRing.rotation.x = -Math.PI / 2;
          trackRing.position.y = 0.012;
          fleetGroup.add(trackRing);

          // Outer ring distribution bus in Clean Bus mode (replaces tangled radial spokes)
          if (useBusRouting && rIdx >= 1) {
            const busTorus = new THREE.Mesh(
              new THREE.TorusGeometry(r, 0.026, 8, 72),
              new THREE.MeshStandardMaterial({
                color: 0x10b981,
                emissive: 0x059669,
                emissiveIntensity: 0.45,
                transparent: true,
                opacity: 0.36,
              })
            );
            busTorus.rotation.x = Math.PI / 2;
            busTorus.position.y = 0.14;
            fleetGroup.add(busTorus);

            // 4 clean cardinal feeder bridges from previous ring to this ring
            const prevR = layout.ringRadii[rIdx - 1];
            for (let b = 0; b < 4; b++) {
              const bridgeAngle = (b * Math.PI) / 2 + Math.PI / 4;
              const startPt = new THREE.Vector3(
                Math.cos(bridgeAngle) * prevR,
                0.14,
                Math.sin(bridgeAngle) * prevR
              );
              const endPt = new THREE.Vector3(
                Math.cos(bridgeAngle) * r,
                0.14,
                Math.sin(bridgeAngle) * r
              );
              const midPt = startPt.clone().lerp(endPt, 0.5);
              midPt.y = 0.24;
              const bridgeCurve = new THREE.QuadraticBezierCurve3(startPt, midPt, endPt);
              fleetGroup.add(
                new THREE.Mesh(
                  new THREE.TubeGeometry(bridgeCurve, 10, 0.022, 6, false),
                  new THREE.MeshStandardMaterial({
                    color: 0x10b981,
                    emissive: 0x059669,
                    emissiveIntensity: 0.35,
                    transparent: true,
                    opacity: 0.34,
                  })
                )
              );
            }
          }
        });
      } else {
        // Grid mode: central core plaza ring + clean orthogonal row/spine floor bus channels
        const plazaRing = new THREE.Mesh(
          new THREE.RingGeometry(2.55, 2.66, 48),
          new THREE.MeshBasicMaterial({
            color: 0x38bdf8,
            side: THREE.DoubleSide,
            transparent: true,
            opacity: 0.38,
          })
        );
        plazaRing.rotation.x = -Math.PI / 2;
        plazaRing.position.y = 0.012;
        fleetGroup.add(plazaRing);

        if (useBusRouting && layout.placements.length > 0) {
          const rowExtents = new Map<number, { minX: number; maxX: number }>();
          let minZ = 0;
          let maxZ = 0;
          for (const pl of layout.placements) {
            const zKey = Math.round(pl.position.z * 10) / 10;
            minZ = Math.min(minZ, zKey);
            maxZ = Math.max(maxZ, zKey);
            const cur = rowExtents.get(zKey);
            if (cur) {
              cur.minX = Math.min(cur.minX, pl.position.x);
              cur.maxX = Math.max(cur.maxX, pl.position.x);
            } else {
              rowExtents.set(zKey, { minX: pl.position.x, maxX: pl.position.x });
            }
          }

          const railMat = () =>
            new THREE.MeshStandardMaterial({
              color: 0x10b981,
              emissive: 0x059669,
              emissiveIntensity: 0.35,
              transparent: true,
              opacity: 0.34,
            });

          // Central Z spine bus
          if (maxZ > minZ) {
            const spineCurve = new THREE.LineCurve3(
              new THREE.Vector3(0, 0.1, minZ),
              new THREE.Vector3(0, 0.1, maxZ)
            );
            fleetGroup.add(
              new THREE.Mesh(new THREE.TubeGeometry(spineCurve, 8, 0.028, 6, false), railMat())
            );
          }

          // Clean horizontal feeder rails per grid row
          rowExtents.forEach(({ minX, maxX }, zVal) => {
            const rMin = Math.min(minX, 0);
            const rMax = Math.max(maxX, 0);
            if (rMax > rMin) {
              const rowCurve = new THREE.LineCurve3(
                new THREE.Vector3(rMin, 0.1, zVal),
                new THREE.Vector3(rMax, 0.1, zVal)
              );
              fleetGroup.add(
                new THREE.Mesh(new THREE.TubeGeometry(rowCurve, 8, 0.02, 6, false), railMat())
              );
            }
          });
        }
      }

      // 2. Clean Harvest Collector Trunk (replaces blue spiderweb when fleet > 6 in Clean mode)
      const anySelfDelegationActive = pools.some(
        (p) => p.selfDelegation.enabled && p.state !== 'SWEPT_COMPLETE'
      );
      if (useHarvestCollector && anySelfDelegationActive) {
        const collectorRadius = layout.outerExtent + 1.85;
        if (currentLayout === 'rings') {
          const collectorHalo = new THREE.Mesh(
            new THREE.TorusGeometry(collectorRadius, 0.022, 8, 84),
            new THREE.MeshBasicMaterial({
              color: 0x38bdf8,
              transparent: true,
              opacity: 0.24,
            })
          );
          collectorHalo.rotation.x = Math.PI / 2;
          collectorHalo.position.y = 0.26;
          fleetGroup.add(collectorHalo);
        }

        const trunkStart = new THREE.Vector3(
          currentLayout === 'rings' ? collectorRadius : layout.pylonX - 4.2,
          0.28,
          currentLayout === 'rings' ? -0.6 : 0
        );
        const trunkEnd = new THREE.Vector3(
          layout.mainWalletPos.x,
          1.85,
          layout.mainWalletPos.z
        );
        const trunkMid = trunkStart.clone().lerp(trunkEnd, 0.5);
        trunkMid.y = 2.55;
        const trunkCurve = new THREE.QuadraticBezierCurve3(trunkStart, trunkMid, trunkEnd);

        fleetGroup.add(
          new THREE.Mesh(
            new THREE.TubeGeometry(trunkCurve, 22, 0.032, 8, false),
            new THREE.MeshStandardMaterial({
              color: 0x38bdf8,
              emissive: 0x0284c7,
              emissiveIntensity: 0.55,
              transparent: true,
              opacity: 0.65,
            })
          )
        );

        for (let k = 0; k < 3; k++) {
          const pulse = new THREE.Mesh(
            new THREE.SphereGeometry(0.085, 8, 8),
            new THREE.MeshBasicMaterial({ color: 0x7dd3fc })
          );
          fleetGroup.add(pulse);
          conduitPulses.push({
            mesh: pulse,
            curve: trunkCurve,
            offset: k / 3,
            speed: 0.28,
          });
        }
      }

      // 3. Build each pool tower & selective clean conduits
      const pulseStride = Math.max(1, Math.ceil(pools.length / 12));

      layout.placements.forEach((placement) => {
        const { pool, index: idx, position: pos, ringIndex } = placement;
        const isSelected = pool.id === selectedPoolIdRef.current;
        const isAlert = pool.state === 'OVERSATURATED_HOLD' || pool.state === 'UNBONDING_LOCK';

        poolPlacementsRef.current.set(pool.id, placement);

        const tower = buildPoolTower(pool, isSelected, contactTex, layout.towerScale, isCrowdedFleet);
        tower.position.copy(pos);
        fleetGroup.add(tower);
        const towerAnimRefs = tower.userData?.animRefs as
          | {
              selfOrbit?: THREE.Object3D;
              poolBeacon?: THREE.Object3D;
              selectedHalo?: THREE.Object3D;
            }
          | undefined;
        if (towerAnimRefs) {
          animatedTowers.push(towerAnimRefs);
        }

        // Collect raycast proxy
        tower.traverse((child) => {
          if (child.layers.isEnabled(1) && child.userData?.poolId) {
            hitProxies.push(child);
          }
        });

        // Core sync conduit:
        // - Always draw direct luminous conduit for selected & alert pools
        // - In single-ring or 'all' mode, draw sleek low floor conduits for every pool
        // - In multi-ring 'clean' mode, Ring 0 connects directly while outer rings ride the ring bus
        const drawDirectCoreConduit =
          isSelected ||
          isAlert ||
          !useBusRouting ||
          (currentLayout === 'rings' && ringIndex === 0);

        if (drawDirectCoreConduit) {
          const arcMidY = isSelected ? 1.45 : isAlert ? 1.15 : 0.62;
          const coreCurve = new THREE.QuadraticBezierCurve3(
            new THREE.Vector3(0, 0.32, 0),
            new THREE.Vector3(pos.x * 0.5, arcMidY, pos.z * 0.5),
            new THREE.Vector3(pos.x, 0.32, pos.z)
          );
          const tubeColor = isSelected ? 0x38bdf8 : getPoolStateColor(pool.state);
          const tubeRadius = isSelected ? 0.042 : isAlert ? 0.032 : pools.length > 10 ? 0.02 : 0.028;
          const tubeOpacity = isSelected ? 0.92 : isAlert ? 0.78 : pools.length > 10 ? 0.35 : 0.55;
          const tubeMat = new THREE.MeshStandardMaterial({
            color: tubeColor,
            emissive: tubeColor,
            emissiveIntensity: isSelected ? 0.8 : 0.38,
            transparent: true,
            opacity: tubeOpacity,
          });
          fleetGroup.add(new THREE.Mesh(new THREE.TubeGeometry(coreCurve, 20, tubeRadius, 6, false), tubeMat));

          const shouldPulse =
            (pool.state === 'STAKING_ACTIVE' || pool.state === 'OVERSATURATED_HOLD') &&
            (isSelected || isAlert || idx % pulseStride === 0);

          if (shouldPulse) {
            const pulseMesh = new THREE.Mesh(
              new THREE.SphereGeometry(isSelected ? 0.1 : 0.075, 10, 10),
              new THREE.MeshBasicMaterial({ color: tubeColor })
            );
            fleetGroup.add(pulseMesh);
            conduitPulses.push({
              mesh: pulseMesh,
              curve: coreCurve,
              offset: (idx * 0.27) % 1,
              speed: isSelected ? 0.42 : 0.3,
            });
          }
        }

        // Individual harvest conduit to Main Wallet:
        // - In Clean mode with > 6 pools: highlight ONLY the selected pool directly (all others flow via collector trunk)
        // - In All mode or <= 6 pools: show individual sleek harvest arcs
        const drawIndividualHarvest =
          pool.selfDelegation.enabled &&
          pool.state !== 'SWEPT_COMPLETE' &&
          (!useHarvestCollector || isSelected);

        if (drawIndividualHarvest) {
          const archHeight = isSelected ? 3.2 : 2.5;
          const harvestCurve = new THREE.QuadraticBezierCurve3(
            new THREE.Vector3(pos.x, 1.35 * layout.towerScale, pos.z),
            new THREE.Vector3(
              (pos.x + layout.mainWalletPos.x) * 0.5,
              archHeight,
              (pos.z + layout.mainWalletPos.z) * 0.5
            ),
            new THREE.Vector3(layout.mainWalletPos.x, 1.85, layout.mainWalletPos.z)
          );
          const hTube = new THREE.Mesh(
            new THREE.TubeGeometry(harvestCurve, 20, isSelected ? 0.026 : 0.015, 6, false),
            new THREE.MeshBasicMaterial({
              color: isSelected ? 0x7dd3fc : 0x38bdf8,
              transparent: true,
              opacity: isSelected ? 0.78 : pools.length > 8 ? 0.18 : 0.3,
            })
          );
          fleetGroup.add(hTube);

          if (isSelected || idx % pulseStride === 0) {
            const hPulse = new THREE.Mesh(
              new THREE.SphereGeometry(isSelected ? 0.085 : 0.065, 8, 8),
              new THREE.MeshBasicMaterial({ color: 0x7dd3fc })
            );
            fleetGroup.add(hPulse);
            conduitPulses.push({
              mesh: hPulse,
              curve: harvestCurve,
              offset: (idx * 0.41 + 0.15) % 1,
              speed: isSelected ? 0.32 : 0.22,
            });
          }
        }

        // Decommission conduit to Cold Vault if unbonding (always visible — critical event)
        if (pool.state === 'UNBONDING_LOCK') {
          const coldCurve = new THREE.QuadraticBezierCurve3(
            new THREE.Vector3(pos.x, 1.55 * layout.towerScale, pos.z),
            new THREE.Vector3(
              (pos.x + layout.coldVaultPos.x) * 0.5,
              3.4,
              (pos.z + layout.coldVaultPos.z) * 0.5
            ),
            new THREE.Vector3(layout.coldVaultPos.x, 1.9, layout.coldVaultPos.z)
          );
          const cTube = new THREE.Mesh(
            new THREE.TubeGeometry(coldCurve, 20, 0.03, 6, false),
            new THREE.MeshBasicMaterial({
              color: 0xf59e0b,
              transparent: true,
              opacity: 0.72,
            })
          );
          fleetGroup.add(cTube);

          const cPulse = new THREE.Mesh(
            new THREE.SphereGeometry(0.1, 8, 8),
            new THREE.MeshBasicMaterial({ color: 0xfbbf24 })
          );
          fleetGroup.add(cPulse);
          conduitPulses.push({
            mesh: cPulse,
            curve: coldCurve,
            offset: 0,
            speed: 0.28,
          });
        }
      });
    };

    rebuildFleetRef.current = rebuildFleet;
    lastTopologyKeyRef.current = latestTopologyKeyRef.current;
    fleetDirtyRef.current = false;
    rebuildFleet();

    // Raycasting for clicking & hovering 3D pool towers (restricted to layer 1 proxies)
    const raycaster = new THREE.Raycaster();
    raycaster.layers.set(1);
    const pointer = new THREE.Vector2();
    let pointerDownX = 0;
    let pointerDownY = 0;
    let isPointerDragging = false;

    const hitTestPoolAt = (clientX: number, clientY: number): string | null => {
      const rect = renderer.domElement.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const hits = raycaster.intersectObjects(hitProxies, false);
      if (hits.length > 0) {
        return (hits[0].object.userData?.poolId as string | undefined) ?? null;
      }
      return null;
    };

    const onPointerDown = (e: PointerEvent) => {
      pointerDownX = e.clientX;
      pointerDownY = e.clientY;
      isPointerDragging = true;
    };

    const onPointerMove = (e: PointerEvent) => {
      if (isPointerDragging) return;
      const hitPoolId = hitTestPoolAt(e.clientX, e.clientY);
      if (hitPoolId !== hoveredPoolIdRef.current) {
        hoveredPoolIdRef.current = hitPoolId;
        renderer.domElement.style.cursor = hitPoolId ? 'pointer' : '';
        setHoveredPoolId(hitPoolId);
        requestRenderRef.current?.();
      }
    };

    const onPointerLeave = () => {
      isPointerDragging = false;
      if (hoveredPoolIdRef.current !== null) {
        hoveredPoolIdRef.current = null;
        renderer.domElement.style.cursor = '';
        setHoveredPoolId(null);
        requestRenderRef.current?.();
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      isPointerDragging = false;
      // Ignore drags
      if (Math.hypot(e.clientX - pointerDownX, e.clientY - pointerDownY) > 6) return;
      const hitPoolId = hitTestPoolAt(e.clientX, e.clientY);
      if (hitPoolId) {
        setSelectedPoolId(hitPoolId);
        presetRef.current = 'selected';
        setCameraPreset('selected');
        cameraTransitionActiveRef.current = true;
        requestRenderRef.current?.();
      }
    };

    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    renderer.domElement.addEventListener('pointermove', onPointerMove);
    renderer.domElement.addEventListener('pointerleave', onPointerLeave);
    renderer.domElement.addEventListener('pointerup', onPointerUp);

    // ResizeObserver for crisp layout integrity
    const ro = new ResizeObserver(() => {
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w > 0 && h > 0) {
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
        requestRenderRef.current?.();
      }
    });
    ro.observe(container);

    // Screen-space projected label updater with collision decluttering (0 React re-renders)
    const updateProjectedOverlays = () => {
      const width = container.clientWidth;
      const height = container.clientHeight;
      if (width <= 0 || height <= 0) return;

      const projectPoint = (wx: number, wy: number, wz: number) => {
        _projVec.set(wx, wy, wz).project(camera);
        if (_projVec.z < -1 || _projVec.z > 1) return null;
        const sx = (_projVec.x * 0.5 + 0.5) * width;
        const sy = (-_projVec.y * 0.5 + 0.5) * height;
        const bottomSafeMargin = dockOpenRef.current ? 124 : 48;
        if (sx < 16 || sx > width - 16 || sy < 56 || sy > height - bottomSafeMargin) return null;
        return { sx, sy, depth: _projVec.z };
      };

      const setElHidden = (el: HTMLDivElement) => {
        if (el.style.opacity !== '0') el.style.opacity = '0';
      };

      const setElPlaced = (el: HTMLDivElement, sx: number, sy: number) => {
        const tf = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0) translate(-50%, -100%)`;
        if (el.style.opacity !== '1') el.style.opacity = '1';
        if (el.style.transform !== tf) el.style.transform = tf;
      };

      const positionLandmark = (
        el: HTMLDivElement | null,
        wx: number,
        wy: number,
        wz: number,
        visible: boolean
      ) => {
        if (!el) return;
        if (!visible) {
          setElHidden(el);
          return;
        }
        const pt = projectPoint(wx, wy, wz);
        if (!pt) {
          setElHidden(el);
          return;
        }
        setElPlaced(el, pt.sx, pt.sy);
      };

      const labelsVisible = showLabelsRef.current;
      const bounds = fleetBoundsRef.current;
      positionLandmark(coreLabelElRef.current, 0, 4.7, 0, labelsVisible);
      positionLandmark(
        mainWalletLabelElRef.current,
        bounds.mainWalletPos.x,
        2.6,
        bounds.mainWalletPos.z,
        labelsVisible
      );
      positionLandmark(
        coldVaultLabelElRef.current,
        bounds.coldVaultPos.x,
        2.6,
        bounds.coldVaultPos.z,
        labelsVisible
      );

      // Update hovered pool floating inspection tooltip
      const hovId = hoveredPoolIdRef.current;
      const hovEl = hoverTooltipElRef.current;
      if (hovEl) {
        const hovPlacement = hovId ? poolPlacementsRef.current.get(hovId) : undefined;
        if (hovPlacement) {
          const pt = projectPoint(
            hovPlacement.position.x,
            hovPlacement.crownY + 0.45,
            hovPlacement.position.z
          );
          if (pt) {
            const clampedX = THREE.MathUtils.clamp(pt.sx, 118, width - 118);
            const clampedY = THREE.MathUtils.clamp(pt.sy, 92, height - 64);
            hovEl.style.opacity = '1';
            hovEl.style.transform = `translate3d(${clampedX.toFixed(1)}px, ${clampedY.toFixed(1)}px, 0) translate(-50%, -100%)`;
          } else {
            hovEl.style.opacity = '0';
          }
        } else {
          hovEl.style.opacity = '0';
        }
      }

      // Decluttered pool pill badges (Selected > Hovered > Alert > Closest to camera)
      const selId = selectedPoolIdRef.current;
      interface LabelCandidate {
        id: string;
        el: HTMLDivElement;
        sx: number;
        sy: number;
        w: number;
        h: number;
        priority: number;
        distSq: number;
      }
      const candidates: LabelCandidate[] = [];

      poolLabelElsRef.current.forEach((el, poolId) => {
        const placement = poolPlacementsRef.current.get(poolId);
        if (!placement) {
          el.style.opacity = '0';
          return;
        }
        const isSel = poolId === selId;
        const isHov = poolId === hovId;
        if (!labelsVisible && !isSel) {
          el.style.opacity = '0';
          return;
        }
        // Hide pill for currently hovered pool because the full hover tooltip replaces it cleanly
        if (isHov) {
          el.style.opacity = '0';
          return;
        }
        const pt = projectPoint(
          placement.position.x,
          placement.crownY + 0.22,
          placement.position.z
        );
        if (!pt) {
          el.style.opacity = '0';
          return;
        }
        const isAlert =
          placement.pool.state === 'OVERSATURATED_HOLD' ||
          placement.pool.state === 'UNBONDING_LOCK';
        const priority = isSel ? 3 : isAlert ? 2 : 0;
        const distSq = camera.position.distanceToSquared(placement.position);
        candidates.push({
          id: poolId,
          el,
          sx: pt.sx,
          sy: pt.sy,
          w: isSel ? 94 : 44,
          h: 22,
          priority,
          distSq,
        });
      });

      candidates.sort((a, b) => b.priority - a.priority || a.distSq - b.distSq);

      const placedBoxes: Array<{ minX: number; maxX: number; minY: number; maxY: number }> = [];
      const pad = 5;
      const MAX_NORMAL_PILLS = 36;
      let placedNormalCount = 0;

      for (const c of candidates) {
        if (c.priority === 0 && placedNormalCount >= MAX_NORMAL_PILLS) {
          setElHidden(c.el);
          continue;
        }

        const minX = c.sx - c.w / 2 - pad;
        const maxX = c.sx + c.w / 2 + pad;
        const minY = c.sy - c.h - pad;
        const maxY = c.sy + pad;

        let overlaps = false;
        if (c.priority < 3) {
          for (let i = 0; i < placedBoxes.length; i++) {
            const b = placedBoxes[i];
            if (minX < b.maxX && maxX > b.minX && minY < b.maxY && maxY > b.minY) {
              overlaps = true;
              break;
            }
          }
        }

        if (overlaps) {
          setElHidden(c.el);
        } else {
          placedBoxes.push({ minX, maxX, minY, maxY });
          if (c.priority === 0) placedNormalCount += 1;
          setElPlaced(c.el, c.sx, c.sy);
        }
      }
    };

    // Animation loop with software WebGL afterDraw pacing
    const clock = new THREE.Clock();
    let frameId = 0;
    let disposed = false;

    function afterDraw(cb: () => void) {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      if (typeof gl.fenceSync === 'function') {
        const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl.flush();
        const poll = () => {
          if (disposed) return;
          const status = sync ? gl.getSyncParameter(sync, gl.SYNC_STATUS) : gl.SIGNALED;
          if (status === gl.UNSIGNALED) {
            frameId = window.setTimeout(poll, 5);
          } else {
            if (sync) gl.deleteSync(sync);
            frameId = window.setTimeout(cb, 80);
          }
        };
        frameId = window.setTimeout(poll, 5);
      } else {
        frameId = window.setTimeout(cb, 90);
      }
    }

    let loopScheduled = false;

    function scheduleNextFrame() {
      if (disposed || loopScheduled) return;
      loopScheduled = true;
      if (isSoftwareGl) {
        afterDraw(() => {
          loopScheduled = false;
          tick();
        });
      } else {
        frameId = requestAnimationFrame(() => {
          loopScheduled = false;
          tick();
        });
      }
    }

    function tick() {
      if (disposed) return;

      // Suspend all WebGL work (0 FPS) when window is hidden / minimized to Windows 11 system tray in Eco Mode
      if (document.hidden && ecoModeRef.current) {
        return;
      }

      const delta = Math.min(clock.getDelta(), 0.1);
      const elapsed = clock.getElapsedTime();
      const ecoActive = ecoModeRef.current;

      // Position reusable hover ring under hovered pool tower
      const hovPlacement = hoveredPoolIdRef.current
        ? poolPlacementsRef.current.get(hoveredPoolIdRef.current)
        : undefined;
      if (hovPlacement && hoveredPoolIdRef.current !== selectedPoolIdRef.current) {
        hoverRing.visible = true;
        hoverRing.position.set(hovPlacement.position.x, 0.036, hovPlacement.position.z);
        hoverRing.scale.setScalar(fleetBoundsRef.current.towerScale);
      } else {
        hoverRing.visible = false;
      }

      // In Full Mode, continuously animate rings, beacons & conduit pulses.
      // In Eco / Low-Power Mode, pause background animations to drop GPU/CPU to near zero.
      if (!ecoActive) {
        if (coreOrbitRing) coreOrbitRing.rotation.z = elapsed * 0.35;
        if (coreBeaconTip) coreBeaconTip.rotation.y = elapsed * 0.8;

        if (mainWalletGem) mainWalletGem.rotation.y = elapsed * 0.65;
        if (coldVaultGem) coldVaultGem.rotation.y = -elapsed * 0.55;

        const pulseScale = 1 + Math.sin(elapsed * 3.2) * 0.045;
        for (let i = 0; i < animatedTowers.length; i++) {
          const refs = animatedTowers[i];
          if (refs.selfOrbit) refs.selfOrbit.rotation.y = elapsed * 0.9;
          if (refs.poolBeacon) refs.poolBeacon.rotation.y = elapsed * 0.7;
          if (refs.selectedHalo) refs.selectedHalo.scale.setScalar(pulseScale);
        }

        for (let i = 0; i < conduitPulses.length; i++) {
          const p = conduitPulses[i];
          const t = (elapsed * p.speed + p.offset) % 1;
          p.curve.getPoint(t, _tmpVec);
          p.mesh.position.copy(_tmpVec);
        }
      }

      // Smooth damped camera preset transitions
      if (cameraTransitionActiveRef.current) {
        computePresetCameraTargets(presetRef.current, _camTargetPos, _camLookAt);

        const lambda = 4.5;
        camera.position.x = THREE.MathUtils.damp(camera.position.x, _camTargetPos.x, lambda, delta);
        camera.position.y = THREE.MathUtils.damp(camera.position.y, _camTargetPos.y, lambda, delta);
        camera.position.z = THREE.MathUtils.damp(camera.position.z, _camTargetPos.z, lambda, delta);

        controls.target.x = THREE.MathUtils.damp(controls.target.x, _camLookAt.x, lambda, delta);
        controls.target.y = THREE.MathUtils.damp(controls.target.y, _camLookAt.y, lambda, delta);
        controls.target.z = THREE.MathUtils.damp(controls.target.z, _camLookAt.z, lambda, delta);

        if (
          camera.position.distanceTo(_camTargetPos) < 0.08 &&
          controls.target.distanceTo(_camLookAt) < 0.08
        ) {
          cameraTransitionActiveRef.current = false;
        }
      }

      controls.update();
      renderer.render(scene, camera);
      updateProjectedOverlays();

      // Keep continuous loop running only if Eco Mode is OFF or a camera preset glide is in progress
      if (!ecoActive || cameraTransitionActiveRef.current) {
        scheduleNextFrame();
      }
    }

    const requestSingleOrLoopRender = () => {
      if (disposed) return;
      if (document.hidden && ecoModeRef.current) return;
      scheduleNextFrame();
    };
    requestRenderRef.current = requestSingleOrLoopRender;

    const onControlsChange = () => {
      if (ecoModeRef.current) {
        requestSingleOrLoopRender();
      }
    };
    controls.addEventListener('change', onControlsChange);

    const onVisibilityChange = () => {
      if (!document.hidden) {
        if (fleetDirtyRef.current) {
          fleetDirtyRef.current = false;
          lastTopologyKeyRef.current = latestTopologyKeyRef.current;
          rebuildFleet();
        }
        clock.getDelta();
        requestSingleOrLoopRender();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    if (!isSoftwareGl) {
      renderer.compile(scene, camera);
    }
    tick();

    return () => {
      disposed = true;
      requestRenderRef.current = null;
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      ro.disconnect();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      controls.removeEventListener('change', onControlsChange);
      controls.removeEventListener('start', onControlsStart);
      controls.dispose();
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      renderer.domElement.removeEventListener('pointermove', onPointerMove);
      renderer.domElement.removeEventListener('pointerleave', onPointerLeave);
      renderer.domElement.removeEventListener('pointerup', onPointerUp);
      renderer.domElement.removeEventListener('webglcontextlost', onContextLost);
      renderer.domElement.removeEventListener('webglcontextrestored', onContextRestored);
      disposeGroupChildren(fleetGroup);
      disposeGroupChildren(coreSpire);
      disposeGroupChildren(mainWalletPylon);
      disposeGroupChildren(coldVaultPylon);
      hoverRingGeo.dispose();
      hoverRingMat.dispose();
      floor.geometry.dispose();
      floorMat.dispose();
      floorTex.dispose();
      contactTex.dispose();
      envTex.dispose();
      renderer.dispose();
    };
  }, []);

  const selectedPool = state.pools.find((p) => p.id === selectedPoolId) || state.pools[0] || null;
  const hoveredPool = hoveredPoolId ? state.pools.find((p) => p.id === hoveredPoolId) || null : null;
  const totalPledged = state.pools.reduce((sum, p) => sum + p.pledgeMl, 0);
  const totalCompounded = state.pools.reduce((sum, p) => sum + p.compoundedPledgeRewardsMl, 0);
  const totalSelfDelegated = state.pools.reduce((sum, p) => sum + p.selfDelegation.stakedMl, 0);
  const totalHarvested = state.pools.reduce((sum, p) => sum + p.selfDelegation.totalHarvestedMl, 0);
  const price = state.globalConfig.referenceMlUsdPrice;
  const activeRingCount = (() => {
    if (layoutMode === 'grid') return 0;
    if (state.pools.length <= 8) return 1;
    let rings = 0;
    let remaining = state.pools.length;
    let cap = 8;
    while (remaining > 0) {
      rings += 1;
      remaining -= cap;
      cap += 6;
    }
    return rings;
  })();
  const maxDockPoolLimit = Math.min(
    MAX_GLOBAL_FLEET_POOLS,
    Math.max(0, state.resourceGuard.hardwareLimit.maxSafePools)
  );

  return (
    <div className="space-y-6">
      {/* 3D Interactive Fleet Topology Viewport */}
      <section className="relative overflow-hidden rounded-xl border border-slate-800 bg-[#090d16]">
        {/* Minimal top-left spatial legend + layout density badge */}
        <div className="pointer-events-none absolute top-3.5 left-4 right-14 z-10 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-300">
          <span className="font-display text-sm font-semibold text-white">
            Shared Node &amp; Pool Fleet Topology
          </span>
          <span className="rounded border border-slate-700/90 bg-[#0f172a]/90 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
            {state.pools.length} {state.pools.length === 1 ? 'Pool' : 'Pools'} ·{' '}
            {layoutMode === 'grid'
              ? 'Grid Bay'
              : `${activeRingCount} ${activeRingCount === 1 ? 'Orbit Ring' : 'Orbit Rings'}`}
          </span>
          <span className="text-slate-600" aria-hidden="true">·</span>
          <span>Center: Shared node-daemon ({state.sharedNodeDaemon.diskUsageGb} GB)</span>
          <span className="text-slate-600" aria-hidden="true">·</span>
          <span className="text-sky-400">Right: Main Wallet</span>
          <span className="text-slate-600" aria-hidden="true">·</span>
          <span className="text-amber-400">Left: Cold Vault</span>
        </div>

        {/* Top-right Expand/Compact Viewport Button */}
        <button
          type="button"
          onClick={() => setExpandedViewport((v) => !v)}
          title={expandedViewport ? 'Compact 3D Viewport' : 'Expand 3D Viewport'}
          aria-label={expandedViewport ? 'Compact 3D Viewport' : 'Expand 3D Viewport'}
          className="absolute top-3.5 right-3.5 z-10 inline-flex items-center gap-1.5 rounded-md border border-slate-700/90 bg-[#0f172a]/90 px-2.5 py-1.5 text-[11px] font-medium text-slate-300 transition-colors hover:border-slate-500 hover:text-white"
        >
          {expandedViewport ? (
            <Minimize2 className="h-3.5 w-3.5" />
          ) : (
            <Maximize2 className="h-3.5 w-3.5" />
          )}
        </button>

        {/* Dedicated isolated WebGL canvas container */}
        <div
          ref={canvasMountRef}
          className={`${expandedViewport ? 'h-[680px]' : 'h-[520px]'} w-full cursor-grab transition-[height] duration-200 active:cursor-grabbing`}
        />

        {/* Projected 3D Landmark Badges, Decluttered Pool Pills & Hover Inspector (Zero-Overlap Screen-Space Layer) */}
        {!webglError && (
          <div className="pointer-events-none absolute inset-0 z-[5] overflow-hidden">
            {/* Landmark Pills */}
            <div
              ref={coreLabelElRef}
              style={{ opacity: 0, willChange: 'transform, opacity' }}
              className="absolute top-0 left-0 rounded border border-emerald-500/40 bg-[#0b1220]/90 px-2 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap text-emerald-300 shadow-lg transition-opacity duration-150"
            >
              Shared node-daemon
            </div>
            <div
              ref={mainWalletLabelElRef}
              style={{ opacity: 0, willChange: 'transform, opacity' }}
              className="absolute top-0 left-0 rounded border border-sky-500/40 bg-[#0b1220]/90 px-2 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap text-sky-300 shadow-lg transition-opacity duration-150"
            >
              Main Wallet
            </div>
            <div
              ref={coldVaultLabelElRef}
              style={{ opacity: 0, willChange: 'transform, opacity' }}
              className="absolute top-0 left-0 rounded border border-amber-500/40 bg-[#0b1220]/90 px-2 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap text-amber-300 shadow-lg transition-opacity duration-150"
            >
              Cold Vault
            </div>

            {/* Decluttered Pool Badges */}
            {state.pools.map((pool, idx) => {
              const isSel = pool.id === selectedPoolId;
              const isAlert =
                pool.state === 'OVERSATURATED_HOLD' || pool.state === 'UNBONDING_LOCK';
              const dotClass =
                pool.state === 'STAKING_ACTIVE'
                  ? 'bg-emerald-400'
                  : pool.state === 'OVERSATURATED_HOLD'
                    ? 'bg-amber-400'
                    : pool.state === 'PAUSED_MAINTENANCE'
                      ? 'bg-sky-400'
                      : pool.state === 'UNBONDING_LOCK'
                        ? 'bg-rose-400'
                        : 'bg-slate-400';

              return (
                <div
                  key={pool.id}
                  ref={(el) => {
                    if (el) {
                      poolLabelElsRef.current.set(pool.id, el);
                    } else {
                      poolLabelElsRef.current.delete(pool.id);
                    }
                  }}
                  style={{ opacity: 0, willChange: 'transform, opacity' }}
                  className={`absolute top-0 left-0 inline-flex items-center gap-1.5 rounded border px-1.5 py-0.5 font-mono text-[10px] whitespace-nowrap shadow-md transition-opacity duration-100 ${
                    isSel
                      ? 'border-sky-400/80 bg-[#0f172a]/95 font-semibold text-white'
                      : isAlert
                        ? 'border-amber-500/60 bg-[#1c1408]/95 font-semibold text-amber-200'
                        : 'border-slate-700/85 bg-[#0b1220]/85 text-slate-200'
                  }`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} />
                  <span>{isSel ? `${pool.label} · ${pool.saturationPct.toFixed(0)}%` : `#${idx + 1}`}</span>
                </div>
              );
            })}

            {/* Rich Hover Callout Card */}
            <div
              ref={hoverTooltipElRef}
              style={{ opacity: 0, willChange: 'transform, opacity' }}
              className="absolute top-0 left-0 w-52 rounded-lg border border-sky-400/50 bg-[#0b1220]/95 px-3 py-2 text-[11px] shadow-2xl transition-opacity duration-100"
            >
              {hoveredPool && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-display font-semibold text-white">
                      {hoveredPool.label}
                    </span>
                    <span className={`font-mono text-[10px] font-semibold ${getPoolStateLabel(hoveredPool.state).tone}`}>
                      {hoveredPool.saturationPct.toFixed(1)}%
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-[10px] text-slate-400">
                    <span>Pledge</span>
                    <span className="font-mono text-slate-200">
                      {formatMl(hoveredPool.pledgeMl, state.mode)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-[10px] text-slate-400">
                    <span>Self-Delegation</span>
                    <span className="font-mono text-sky-300">
                      {hoveredPool.selfDelegation.enabled
                        ? formatMl(hoveredPool.selfDelegation.stakedMl, state.mode)
                        : state.mode === 'simulation'
                          ? '0 simML (Pure)'
                          : '0 ML (Pure)'}
                    </span>
                  </div>
                  <div className="border-t border-slate-800 pt-1 text-[10px] text-slate-400">
                    Click tower to focus &amp; inspect
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {webglError && (
          <div className="absolute inset-0 flex items-center justify-center bg-[#090d16]/95 p-6 text-center">
            <div className="max-w-md space-y-2">
              <p className="font-display text-base font-semibold text-slate-200">{webglError}</p>
              <p className="text-xs text-slate-400">
                All fleet controls and pool inspection cards remain fully active below.
              </p>
            </div>
          </div>
        )}

        {/* Collapsible Unified Bottom Control Dock (solid dark surface — zero backdrop-blur over WebGL) */}
        <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex flex-col items-center px-3">
          <button
            type="button"
            onClick={() => setDockOpen((v) => !v)}
            className="pointer-events-auto mb-1.5 inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-[#0f172a] px-3 py-1 text-xs font-medium text-slate-300 transition-colors hover:border-slate-500 hover:text-white"
          >
            {dockOpen ? (
              <>
                <ChevronDown className="h-3.5 w-3.5" />
                <span>Hide 3D Controls</span>
              </>
            ) : (
              <>
                <ChevronUp className="h-3.5 w-3.5" />
                <span>Show 3D Controls</span>
              </>
            )}
          </button>

          {dockOpen && (
            <div className="pointer-events-auto flex w-full max-w-[1120px] flex-wrap items-center justify-between gap-2.5 rounded-lg border border-slate-700/90 bg-[#0f172a]/95 px-3.5 py-2 text-xs shadow-2xl">
              {/* Fleet Node/Pool Count (Enforces Hardware RAM Cap & 5 GB Low-Disk Brake) */}
              <div className="flex items-center gap-2" data-help="pool_count_control">
                <span className="text-slate-400 whitespace-nowrap">
                  Pools{' '}
                  <span className="font-mono text-[10px] text-slate-500">
                    (Max {state.resourceGuard.hardwareLimit.maxSafePools})
                  </span>
                </span>
                <div className="inline-flex items-center rounded-md border border-slate-700 bg-[#111827]">
                  <button
                    type="button"
                    aria-label="Decrease pool count"
                    onClick={() => onSetPoolCount(Math.max(1, state.globalConfig.targetPoolCount - 1))}
                    className="px-2 py-1 text-slate-300 hover:bg-slate-800 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                    disabled={
                      state.globalConfig.targetPoolCount <= 1 ||
                      (state.mode === 'mainnet' &&
                        state.globalConfig.targetPoolCount <=
                          state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE').length)
                    }
                  >
                    <Minus className="h-3.5 w-3.5" />
                  </button>
                  <span className="min-w-[2.25rem] text-center font-mono font-semibold text-white">
                    {state.globalConfig.targetPoolCount}
                  </span>
                  <button
                    type="button"
                    aria-label={
                      state.mode === 'mainnet'
                        ? 'Deploy Live Mainnet Pool (requires confirmation)'
                        : 'Increase pool count'
                    }
                    title={
                      state.mode === 'mainnet'
                        ? 'Opens confirmed Live Mainnet pool deployment modal'
                        : 'Add a simulated pool'
                    }
                    onClick={() => {
                      if (state.mode === 'mainnet') {
                        openDeployMainnetModal();
                      } else {
                        onSetPoolCount(
                          Math.min(maxDockPoolLimit, state.globalConfig.targetPoolCount + 1)
                        );
                      }
                    }}
                    className="px-2 py-1 text-slate-300 hover:bg-slate-800 hover:text-white disabled:opacity-40"
                    disabled={
                      deployingMainnetPool ||
                      (state.mode === 'mainnet'
                        ? state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE').length >= maxDockPoolLimit
                        : state.globalConfig.targetPoolCount >= maxDockPoolLimit) ||
                      state.resourceGuard.lowDiskBrake.emergencyBrakeActive
                    }
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {/* Topology Layout Mode (Staggered Concentric Rings vs Data-Center Grid) */}
              <div className="inline-flex rounded-md border border-slate-700 bg-[#111827] p-0.5">
                <button
                  type="button"
                  onClick={() => setLayoutMode('rings')}
                  className={`inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium whitespace-nowrap transition-colors ${
                    layoutMode === 'rings'
                      ? 'bg-sky-600/80 text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  <CircleDot className="h-3 w-3" />
                  <span>Rings</span>
                </button>
                <button
                  type="button"
                  onClick={() => setLayoutMode('grid')}
                  className={`inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium whitespace-nowrap transition-colors ${
                    layoutMode === 'grid'
                      ? 'bg-sky-600/80 text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  <LayoutGrid className="h-3 w-3" />
                  <span>Grid</span>
                </button>
              </div>

              {/* Conduit Routing Density Toggle (Clean Bus vs All Direct Arcs) */}
              <div className="inline-flex rounded-md border border-slate-700 bg-[#111827] p-0.5">
                <button
                  type="button"
                  title="Clean bus routing eliminates overlapping lines on large fleets"
                  onClick={() => setConduitMode('clean')}
                  className={`inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium whitespace-nowrap transition-colors ${
                    conduitMode === 'clean'
                      ? 'bg-slate-700 text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  <GitBranch className="h-3 w-3" />
                  <span>Clean Flows</span>
                </button>
                <button
                  type="button"
                  title="Show every individual pool conduit"
                  onClick={() => setConduitMode('all')}
                  className={`rounded px-2 py-1 text-[11px] font-medium whitespace-nowrap transition-colors ${
                    conduitMode === 'all'
                      ? 'bg-slate-700 text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  All
                </button>
              </div>

              {/* Decluttered Pool Index Labels Toggle */}
              <button
                type="button"
                onClick={() => setShowLabels((v) => !v)}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium whitespace-nowrap transition-colors ${
                  showLabels
                    ? 'border-sky-500/45 bg-sky-500/15 text-sky-300 hover:bg-sky-500/25'
                    : 'border-slate-700 bg-[#111827] text-slate-400 hover:text-white'
                }`}
              >
                <Tag className="h-3 w-3" />
                <span>Labels</span>
              </button>

              {/* 3D HUD Eco / Low-Power Mode Quick Toggle */}
              <button
                type="button"
                data-help="eco_3d_mode"
                onClick={() => void onToggleEcoMode(!state.resourceGuard.config.ecoModeEnabled)}
                className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition-colors ${
                  state.resourceGuard.config.ecoModeEnabled
                    ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                    : 'border-slate-700 bg-[#111827] text-slate-300 hover:text-white'
                }`}
              >
                <Leaf className="h-3.5 w-3.5" />
                <span>
                  Eco 3D: {state.resourceGuard.config.ecoModeEnabled ? 'ON' : 'OFF'}
                </span>
              </button>

              {/* Simulation Speed Multiplier */}
              <div className="flex items-center gap-1.5" data-help="sim_speed">
                <span className="text-slate-400 whitespace-nowrap">Sim</span>
                <div className="inline-flex rounded-md border border-slate-700 bg-[#111827] p-0.5">
                  {([1, 100, 1000] as SimSpeed[]).map((spd) => (
                    <button
                      key={spd}
                      type="button"
                      disabled={state.mode === 'mainnet' && spd !== 1}
                      onClick={() => onSetSimSpeed(spd)}
                      className={`rounded px-2 py-1 font-mono text-[11px] font-medium whitespace-nowrap transition-colors ${
                        state.simSpeed === spd
                          ? 'bg-emerald-600 text-white'
                          : 'text-slate-400 hover:text-white disabled:opacity-35'
                      }`}
                    >
                      {spd.toLocaleString()}x
                    </button>
                  ))}
                </div>
              </div>

              {/* Camera Presets */}
              <div className="flex items-center gap-1.5">
                <Eye className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                <div className="inline-flex rounded-md border border-slate-700 bg-[#111827] p-0.5">
                  {(
                    [
                      ['overview', 'Overview'],
                      ['core', 'Core'],
                      ['selected', 'Selected'],
                      ['top', 'Top'],
                    ] as [CameraPreset, string][]
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => selectPreset(key)}
                      className={`rounded px-2 py-1 text-[11px] font-medium whitespace-nowrap transition-colors ${
                        cameraPreset === key
                          ? 'bg-slate-700 text-white'
                          : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Quick Simulation Triggers on Selected Pool */}
              {selectedPool && state.mode === 'simulation' && (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={Boolean(busyPoolIds[selectedPool.id])}
                    onClick={() => void runGuardedPoolAction(selectedPool.id, 'simulate_surge')}
                    className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1 font-medium text-amber-300 whitespace-nowrap hover:bg-amber-500/20 disabled:opacity-40"
                  >
                    <TrendingUp className="h-3.5 w-3.5" />
                    <span>+110k</span>
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(busyPoolIds[selectedPool.id])}
                    onClick={() => void runGuardedPoolAction(selectedPool.id, 'simulate_outflow')}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800/80 px-2 py-1 font-medium text-slate-200 whitespace-nowrap hover:bg-slate-700 disabled:opacity-40"
                  >
                    <TrendingDown className="h-3.5 w-3.5" />
                    <span>-125k</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      {/* 4-Column Fleet Telemetry Strip */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4" data-help="pool_pledge">
          <div className="text-xs text-slate-400">Total Operator Pledge</div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-white">
            {formatMl(totalPledged, state.mode)}
          </div>
          <div className="mt-1 text-xs text-slate-400 font-mono">
            {formatUsd(totalPledged * price)} · +{formatMl(totalCompounded, state.mode, 1)} compounded
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4" data-help="self_delegation">
          <div className="text-xs text-slate-400">
            <NoviceTerm termKey="self_delegation" label="Self-Delegation & Harvested" noviceMode={noviceMode} />
          </div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-sky-300">
            {formatMl(totalHarvested, state.mode, 2)}
          </div>
          <div className="mt-1 text-xs text-slate-400 font-mono">
            {formatUsd(totalHarvested * price)} swept · {formatMl(totalSelfDelegated, state.mode)} slotted
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4">
          <div className="text-xs text-slate-400">Shared node-daemon Efficiency</div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-emerald-400">
            {state.sharedNodeDaemon.diskSavedBySharedNodeGb} GB saved
          </div>
          <div className="mt-1 text-xs text-slate-400 font-mono">
            1 synced DB ({state.sharedNodeDaemon.diskUsageGb} GB) serving {state.pools.length} pools
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4">
          <div className="text-xs text-slate-400">Current Block Height</div>
          <div className="mt-1.5 font-mono text-xl font-semibold text-white">
            #
            {(
              state.mode === 'mainnet'
                ? state.benchmark.liveChainHeight ??
                  state.configSync.indexer.liveChainHeight ??
                  state.sharedNodeDaemon.chainHeight
                : state.simBlockHeight
            ).toLocaleString()}
          </div>
          <div className="mt-1 text-xs text-slate-400">
            {state.mode === 'simulation'
              ? `Simulated ledger · ${state.simSpeed.toLocaleString()}x speed`
              : `Mainnet RPC · ${state.sharedNodeDaemon.rpcBindAddress}`}
          </div>
        </div>
      </section>

      {/* Fleet Selector Table + Selected Pool Inspector */}
      <section className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left: Compact Pool Fleet List */}
        <div className="rounded-lg border border-slate-800 bg-[#111827] lg:col-span-7">
          <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
            <div>
              <h2 className="font-display text-base font-semibold text-white">Managed Staking Pools</h2>
              <p className="text-xs text-slate-400">
                Click any row or 3D tower to inspect pledge, saturation, and lifecycle controls.
              </p>
            </div>
            <span className="font-mono text-xs text-slate-400">{state.pools.length} Pools</span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="px-4 py-3 font-medium">Pool</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  <th className="px-4 py-3 text-right font-medium">Pledge</th>
                  <th className="px-4 py-3 text-right font-medium">
                    <NoviceTerm termKey="effective_balance" label="Saturation" noviceMode={noviceMode} />
                  </th>
                  <th className="px-4 py-3 text-right font-medium">Self-Delg</th>
                  <th className="px-4 py-3 text-right font-medium">Hold / Lock</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {state.pools.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-xs text-slate-400">
                      {state.mode === 'mainnet'
                        ? 'No active Mainnet pools detected yet. Use the "+" button in the 3D dock above (with confirmation) or sync wallet-rpc-daemon in Wallets & Keys Vault.'
                        : 'No staking pools configured. Click "+" in the 3D dock above to add a simulated pool.'}
                    </td>
                  </tr>
                ) : (
                  state.pools.map((pool) => {
                    const statusMeta = getPoolStateLabel(pool.state);
                    const isSel = selectedPool?.id === pool.id;
                    return (
                      <tr
                        key={pool.id}
                        onClick={() => {
                          setSelectedPoolId(pool.id);
                          selectPreset('selected');
                        }}
                        className={`cursor-pointer transition-colors ${
                          isSel ? 'bg-slate-800/80' : 'hover:bg-slate-800/40'
                        }`}
                      >
                        <td className="px-4 py-3">
                          <div className="font-medium text-white">{pool.label}</div>
                          <div className="font-mono text-[11px] text-slate-400">
                            {pool.poolAddress.slice(0, 14)}…{pool.poolAddress.slice(-6)}
                          </div>
                        </td>
                        <td className={`px-4 py-3 font-medium ${statusMeta.tone}`}>
                          {statusMeta.text}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-slate-200">
                          {pool.pledgeMl.toLocaleString()}
                        </td>
                        <td className="px-4 py-3 text-right font-mono">
                          <span
                            className={
                              pool.saturationPct >= pool.oversaturationThresholdPct
                                ? 'font-semibold text-amber-400'
                                : 'text-slate-200'
                            }
                          >
                            {pool.saturationPct.toFixed(1)}%
                          </span>
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-sky-300">
                          {pool.selfDelegation.enabled
                            ? formatMl(pool.selfDelegation.stakedMl, state.mode)
                            : state.mode === 'simulation'
                              ? '0 simML (Pure)'
                              : '0 ML (Pure)'}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-slate-300">
                          {pool.state === 'UNBONDING_LOCK'
                            ? `${pool.unbondingBlocksRemaining.toLocaleString()} blk`
                            : pool.state === 'OVERSATURATED_HOLD'
                              ? formatCountdownSeconds(pool.holdRemainingSeconds)
                              : pool.holdPolicy.type === 'indefinite'
                                ? 'Indefinite'
                                : `${pool.holdPolicy.days}d hold`}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Right: Selected Pool Detailed Inspector & Guarded Controls */}
        <div className="rounded-lg border border-slate-800 bg-[#111827] p-5 lg:col-span-5">
          {selectedPool ? (
            <div className="space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="font-display text-lg font-semibold text-white">
                    {selectedPool.label} Inspector
                  </h2>
                  <p className={`mt-0.5 text-xs font-medium ${getPoolStateLabel(selectedPool.state).tone}`}>
                    {getPoolStateLabel(selectedPool.state).text}
                  </p>
                </div>
                <span className="font-mono text-xs text-slate-400">
                  {selectedPool.blocksSigned} blocks signed
                </span>
              </div>

              {/* Saturation Progress Meter */}
              <div className="space-y-1.5 border-y border-slate-800 py-3" data-help="effective_balance_saturation">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-slate-400">
                    Total Stake vs. 600,000 ML Effective Balance Cap
                  </span>
                  <span className="font-mono font-semibold text-white">
                    {selectedPool.totalStakeMl.toLocaleString()} / 600,000 ({selectedPool.saturationPct.toFixed(1)}%)
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className={`h-full transition-all ${
                      selectedPool.saturationPct >= selectedPool.oversaturationThresholdPct
                        ? 'bg-amber-500'
                        : 'bg-emerald-500'
                    }`}
                    style={{ width: `${Math.min(100, selectedPool.saturationPct)}%` }}
                  />
                </div>
                {selectedPool.yieldDilutionPct > 0 && (
                  <p className="text-xs text-amber-300">
                    Yield dilution active: -{selectedPool.yieldDilutionPct.toFixed(1)}% efficiency above 600,000 ML cap.
                    {selectedPool.state === 'OVERSATURATED_HOLD' && (
                      <> Hold countdown: <span className="font-mono font-semibold">{formatCountdownSeconds(selectedPool.holdRemainingSeconds)}</span></>
                    )}
                  </p>
                )}
              </div>

              {/* Key Pool Parameters */}
              <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 text-xs">
                <div data-help="pool_pledge">
                  <dt className="text-slate-400">Operator Pledge (Min 40k)</dt>
                  <dd className="mt-0.5 font-mono font-medium text-white">
                    {formatMl(selectedPool.pledgeMl, state.mode)}
                  </dd>
                </div>
                <div data-help="pool_earned_rewards">
                  <dt className="text-slate-400">Compounded Inside Pool</dt>
                  <dd className="mt-0.5 font-mono font-medium text-emerald-300">
                    +{formatMl(selectedPool.compoundedPledgeRewardsMl, state.mode, 2)}
                  </dd>
                </div>
                <div data-help="cost_per_block">
                  <dt className="text-slate-400">
                    <NoviceTerm termKey="cost_per_block" label="Cost / Block (Fixed)" noviceMode={noviceMode} />
                  </dt>
                  <dd className="mt-0.5 font-mono text-slate-200">
                    {formatMl(selectedPool.costPerBlockMl, state.mode)}
                  </dd>
                </div>
                <div data-help="margin_ratio">
                  <dt className="text-slate-400">
                    <NoviceTerm termKey="margin_ratio" label="Margin Ratio (Fixed)" noviceMode={noviceMode} />
                  </dt>
                  <dd className="mt-0.5 font-mono text-slate-200">
                    {selectedPool.marginRatioPct.toFixed(1)}%
                  </dd>
                </div>
                <div className="col-span-2" data-help="cold_decommission_address">
                  <dt className="text-slate-400">
                    <NoviceTerm termKey="cold_decommission" label="Cold Decommission Address" noviceMode={noviceMode} />
                  </dt>
                  <dd className="mt-0.5 truncate font-mono text-[11px] text-amber-300">
                    {selectedPool.coldDecommissionAddress}
                  </dd>
                </div>
              </dl>

              {/* Self-Delegation Harvest Bar */}
              <div
                data-help="self_delegation"
                className="flex items-center justify-between gap-3 rounded-lg border border-slate-800 bg-[#0b1120] p-3"
              >
                <div className="text-xs">
                  <div className="font-medium text-slate-200">
                    Self-Delegation Slot:{' '}
                    <span className="font-mono text-sky-300">
                      {selectedPool.selfDelegation.enabled
                        ? `${formatMl(selectedPool.selfDelegation.stakedMl, state.mode)} Active`
                        : state.mode === 'simulation'
                          ? '0 simML (Pure-Compound)'
                          : '0 ML (Pure-Compound)'}
                    </span>
                  </div>
                  <div className="mt-0.5 text-slate-400">
                    {selectedPool.selfDelegation.enabled
                      ? `Pending harvest: ${formatMl(selectedPool.selfDelegation.pendingRewardsMl, state.mode, 3)} · Total swept: ${formatMl(selectedPool.selfDelegation.totalHarvestedMl, state.mode, 2)}`
                      : 'Pledge rewards compound inside pool until decommissioning.'}
                  </div>
                </div>
                {selectedPool.selfDelegation.enabled &&
                  (selectedPool.state === 'STAKING_ACTIVE' ||
                    selectedPool.state === 'OVERSATURATED_HOLD') && (
                    <button
                      type="button"
                      disabled={Boolean(busyPoolIds[selectedPool.id])}
                      onClick={() => requestLivePoolAction(selectedPool, 'harvest_now')}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-medium text-sky-300 whitespace-nowrap hover:bg-sky-500/25 disabled:opacity-40"
                    >
                      <ArrowDownToLine className="h-3.5 w-3.5" />
                      <span>{busyPoolIds[selectedPool.id] ? 'Working…' : 'Harvest Now'}</span>
                    </button>
                  )}
              </div>

              {/* Confirming / Decommissioning Status Callouts */}
              {selectedPool.state === 'CREATING_POOL' && (
                <div className="rounded-lg border border-sky-500/35 bg-sky-950/25 p-3 text-xs text-sky-200">
                  <div className="font-semibold text-sky-300">Pool Creation Confirming on Chain</div>
                  <p className="mt-1 text-slate-300">
                    The create-pool transaction is in the mempool awaiting block confirmation. Pause and decommission controls unlock automatically once confirmed on-chain.
                  </p>
                </div>
              )}

              {selectedPool.state === 'DECOMMISSIONING' && (
                <div className="rounded-lg border border-amber-500/35 bg-amber-950/25 p-3 text-xs text-amber-200">
                  <div className="font-semibold text-amber-300">Awaiting Cold Vault Signature</div>
                  <p className="mt-1 text-slate-300">
                    An unsigned Cold Decommission request is queued in <strong>Wallets &amp; Keys Vault</strong>. Scan the QR code with your Mintlayer AIO Cold Decommission Vault to sign &amp; broadcast.
                  </p>
                </div>
              )}

              {/* Unbonding Progress if Decommissioning */}
              {selectedPool.state === 'UNBONDING_LOCK' && (() => {
                const totalBlocks = Math.max(0, Number(selectedPool.unbondingTotalBlocks) || 0);
                const remainingBlocks = Math.max(0, Number(selectedPool.unbondingBlocksRemaining) || 0);
                const unbondPct =
                  totalBlocks > 0
                    ? Math.min(100, Math.max(0, ((totalBlocks - remainingBlocks) / totalBlocks) * 100))
                    : 0;
                return (
                  <div className="rounded-lg border border-rose-500/30 bg-rose-950/20 p-3 text-xs">
                    <div className="flex items-center justify-between font-medium text-rose-300">
                      <span>{(totalBlocks > 0 ? totalBlocks : 7200).toLocaleString()}-Block Maturity Lock Active</span>
                      <span className="font-mono">
                        {remainingBlocks.toLocaleString()} blocks left ({formatBlocksToEta(remainingBlocks)})
                      </span>
                    </div>
                    <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-rose-950">
                      <div
                        className="h-full bg-rose-500"
                        style={{ width: `${unbondPct}%` }}
                      />
                    </div>
                  </div>
                );
              })()}

              {/* Explicitly Separated Novice Safety Controls: Maintenance Pause vs Permanent Decommission */}
              {selectedPool.state !== 'CREATING_POOL' &&
                selectedPool.state !== 'DECOMMISSIONING' &&
                selectedPool.state !== 'UNBONDING_LOCK' &&
                selectedPool.state !== 'SWEPT_COMPLETE' && (
                <div className="grid grid-cols-1 gap-2.5 pt-1 sm:grid-cols-2">
                  {selectedPool.state === 'PAUSED_MAINTENANCE' ? (
                    <button
                      type="button"
                      data-help="maintenance_pause"
                      disabled={Boolean(busyPoolIds[selectedPool.id])}
                      title={
                        state.mode === 'mainnet'
                          ? 'Resumes live staking across all Account 0 pools in wallet-rpc-daemon'
                          : 'Resume simulated staking for this pool'
                      }
                      onClick={() => requestLivePoolAction(selectedPool, 'resume_staking')}
                      className="inline-flex items-center justify-center gap-2 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-emerald-500 disabled:opacity-40"
                    >
                      <Play className="h-3.5 w-3.5" />
                      <span>
                        {busyPoolIds[selectedPool.id]
                          ? 'Working…'
                          : state.mode === 'mainnet'
                            ? 'Resume Fleet (Acct 0)'
                            : 'Resume Staking'}
                      </span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      data-help="maintenance_pause"
                      disabled={Boolean(busyPoolIds[selectedPool.id])}
                      title={
                        state.mode === 'mainnet'
                          ? 'Pauses block signing across all Account 0 pools in wallet-rpc-daemon (no lockup)'
                          : 'Pause simulated staking for this pool (no lockup)'
                      }
                      onClick={() => requestLivePoolAction(selectedPool, 'pause_maintenance')}
                      className="inline-flex items-center justify-center gap-2 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3.5 py-2 text-xs font-semibold text-sky-300 whitespace-nowrap hover:bg-sky-500/20 disabled:opacity-40"
                    >
                      <Pause className="h-3.5 w-3.5" />
                      <span>
                        {busyPoolIds[selectedPool.id]
                          ? 'Working…'
                          : state.mode === 'mainnet'
                            ? 'Pause Fleet (Acct 0 · No Lock)'
                            : 'Maintenance Pause (No Lockup)'}
                      </span>
                    </button>
                  )}

                  <button
                    type="button"
                    data-help="decommission_permanent"
                    disabled={Boolean(busyPoolIds[selectedPool.id])}
                    onClick={() => setConfirmDecommissionPool(selectedPool)}
                    className="inline-flex items-center justify-center gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3.5 py-2 text-xs font-semibold text-rose-300 whitespace-nowrap hover:bg-rose-500/20 disabled:opacity-40"
                  >
                    <ShieldAlert className="h-3.5 w-3.5" />
                    <span>Permanent Decommission (~10d)</span>
                  </button>
                </div>
              )}

              {selectedPool.state === 'OVERSATURATED_HOLD' && (
                <div className="flex flex-wrap gap-2 pt-1">
                  <button
                    type="button"
                    disabled={Boolean(busyPoolIds[selectedPool.id])}
                    onClick={() => void runGuardedPoolAction(selectedPool.id, 'extend_hold_3d')}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
                  >
                    <RefreshCw className="h-3 w-3" />
                    <span>Extend Hold +3 Days</span>
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(busyPoolIds[selectedPool.id])}
                    onClick={() => void runGuardedPoolAction(selectedPool.id, 'cancel_hold_indefinite')}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
                  >
                    <span>Switch to Indefinite Hold</span>
                  </button>
                </div>
              )}
            </div>
          ) : (
            <p className="text-sm text-slate-400">Select a pool to inspect its status.</p>
          )}
        </div>
      </section>

      {/* 4-Step Zero-CLI Binary Verification & Sync-Order Startup Progress */}
      <StartupControllerCard
        controller={state.startupController}
        isMainnet={state.mode === 'mainnet'}
        compact
        onRetryDownload={onRetryBinaryDownload}
        onGracefulRestart={onGracefulRestart}
        onSetAuthMode={onSetAuthMode}
        onSimulateHashMismatch={onSimulateHashMismatch}
        onSimulateNodeCrash={onSimulateNodeCrash}
      />

      {/* Plain-English Connection & Config Sync Status Card right in the main HUD */}
      <ConfigSyncCard
        configSync={state.configSync}
        isMainnet={state.mode === 'mainnet'}
        compact
        onRedetectAndSync={onRedetectConfigSync}
        onApplyCoreUpdate={onApplyCoreUpdate}
        onOpenProtectionTab={onOpenProtectionTab}
      />

      {/* Explicit Confirmation Modal: Live Mainnet Pool RPC Action (Harvest / Pause / Resume) */}
      {confirmLivePoolAction && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-amber-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-lg font-semibold text-white">
                  {confirmLivePoolAction.action === 'harvest_now'
                    ? `Confirm Live Mainnet Harvest — ${confirmLivePoolAction.pool.label}`
                    : confirmLivePoolAction.action === 'pause_maintenance'
                      ? 'Confirm Live Mainnet Pause Fleet (Account 0)'
                      : 'Confirm Live Mainnet Resume Fleet (Account 0)'}
                </h3>
                <p className="leading-relaxed">
                  {confirmLivePoolAction.action === 'harvest_now' ? (
                    <>
                      Broadcasts a live Mainnet{' '}
                      <span className="font-mono text-sky-300">delegation_withdraw</span> RPC
                      transaction from your local <span className="font-mono">wallet-rpc-daemon</span>.
                      Harvested self-delegation rewards enter Mintlayer&apos;s mandatory{' '}
                      <strong className="text-amber-300">7,200-block (~10-day)</strong> maturity lock
                      before becoming spendable in your Main Wallet.
                    </>
                  ) : confirmLivePoolAction.action === 'pause_maintenance' ? (
                    <>
                      Executes <span className="font-mono text-sky-300">staking_stop</span> on your
                      live Mainnet <span className="font-mono">wallet-rpc-daemon</span>, pausing
                      block signing across <strong className="text-amber-300">all Account 0 pools</strong>{' '}
                      until resumed (no 7,200-block lockup; active delegations stay intact).
                    </>
                  ) : (
                    <>
                      Executes <span className="font-mono text-emerald-300">staking_start</span> on
                      your live Mainnet <span className="font-mono">wallet-rpc-daemon</span>,
                      resuming live PoS block signing across all Account 0 staking pools.
                    </>
                  )}
                </p>
                <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3 font-mono text-[11px]">
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-400">Operating Mode</span>
                    <span className="font-semibold text-amber-300">LIVE MAINNET RPC</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-400">Target Action</span>
                    <span className="text-white">
                      {confirmLivePoolAction.action === 'harvest_now'
                        ? 'Harvest Now (delegation_withdraw)'
                        : confirmLivePoolAction.action === 'pause_maintenance'
                          ? 'Pause Fleet (staking_stop)'
                          : 'Resume Fleet (staking_start)'}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-400">Target Pool / Scope</span>
                    <span className="truncate text-slate-200">
                      {confirmLivePoolAction.action === 'harvest_now'
                        ? `${confirmLivePoolAction.pool.label} (${confirmLivePoolAction.pool.poolAddress.slice(0, 14)}…)`
                        : `Account 0 Fleet (${state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE').length} pools)`}
                    </span>
                  </div>
                  {confirmLivePoolAction.action === 'harvest_now' && (
                    <>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-400">Pending Harvest</span>
                        <span className="font-semibold text-emerald-300">
                          {formatMl(confirmLivePoolAction.pool.selfDelegation.pendingRewardsMl, 'mainnet', 3)}
                        </span>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-400">Main Wallet Destination</span>
                        <span className="text-sky-300">
                          {formatAddressPreviewEnds(state.vault.mainWalletDepositAddress || '')}
                        </span>
                      </div>
                    </>
                  )}
                </div>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={Boolean(busyPoolIds[confirmLivePoolAction.pool.id])}
                onClick={() => setConfirmLivePoolAction(null)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={Boolean(busyPoolIds[confirmLivePoolAction.pool.id])}
                onClick={async () => {
                  const target = confirmLivePoolAction;
                  await runGuardedPoolAction(target.pool.id, target.action);
                  setConfirmLivePoolAction(null);
                }}
                className={`rounded-lg px-4 py-2 text-xs font-semibold text-white disabled:opacity-50 ${
                  confirmLivePoolAction.action === 'harvest_now'
                    ? 'bg-emerald-600 hover:bg-emerald-500'
                    : confirmLivePoolAction.action === 'pause_maintenance'
                      ? 'bg-amber-600 hover:bg-amber-500'
                      : 'bg-sky-600 hover:bg-sky-500'
                }`}
              >
                {busyPoolIds[confirmLivePoolAction.pool.id]
                  ? 'Executing RPC…'
                  : confirmLivePoolAction.action === 'harvest_now'
                    ? 'Confirm & Broadcast Harvest'
                    : confirmLivePoolAction.action === 'pause_maintenance'
                      ? 'Confirm Pause Fleet'
                      : 'Confirm Resume Fleet'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Explicit Confirmation Modal: Deploy Live Mainnet Pool */}
      {showDeployMainnetModal && (() => {
        const reviewed = reviewedMainnetDeploy ?? {
          count: 1,
          pledgeMl: state.globalConfig.defaultPledgeMl,
          selfDelegationMl: state.globalConfig.defaultSelfDelegationMl,
          costPerBlockMl: state.globalConfig.defaultCostPerBlockMl,
          marginRatioPct: state.globalConfig.defaultMarginRatioPct,
          coldDecommissionAddress: state.vault.coldDecommissionAddress,
          label: `Pool #${state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE').length + 1}`,
        };
        return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-amber-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-lg font-semibold text-white">
                  Deploy Live Mainnet Staking Pool ({reviewed.label})?
                </h3>
                <p className="leading-relaxed">
                  Creating a staking pool broadcasts an irreversible{' '}
                  <span className="font-mono text-emerald-300">staking_create_pool</span> transaction from your local{' '}
                  <span className="font-mono">wallet-rpc-daemon</span> and commits real ML into Mintlayer&apos;s{' '}
                  <strong className="text-amber-300">7,200-block (~10-day)</strong> decommission maturity lock.
                </p>
                <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3 font-mono text-[11px]">
                  <div className="flex justify-between">
                    <span className="text-slate-400">Pool Label</span>
                    <span className="text-white">{reviewed.label}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Operator Pledge</span>
                    <span className="text-white">{formatMl(reviewed.pledgeMl, 'mainnet')}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Self-Delegation</span>
                    <span className="text-sky-300">{formatMl(reviewed.selfDelegationMl, 'mainnet')}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Fixed Fees</span>
                    <span className="text-slate-200">
                      {reviewed.costPerBlockMl} ML/blk · {reviewed.marginRatioPct.toFixed(1)}% margin
                    </span>
                  </div>
                  <div className="flex justify-between border-t border-slate-800 pt-1.5">
                    <span className="text-slate-400">Account 0 Confirmed Spendable</span>
                    <span
                      className={
                        state.liveDaemonWallet.confirmedSpendableMl >=
                        reviewed.pledgeMl +
                          reviewed.selfDelegationMl +
                          state.vault.feeBufferPerPoolMl
                          ? 'text-emerald-300'
                          : 'text-rose-300'
                      }
                    >
                      {formatMl(state.liveDaemonWallet.confirmedSpendableMl, 'mainnet')}
                    </span>
                  </div>
                  <div className="truncate pt-1 text-slate-400">
                    Cold Decomm:{' '}
                    <span className="text-amber-300">
                      {reviewed.coldDecommissionAddress || 'NOT CONFIGURED'}
                    </span>
                  </div>
                </div>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={deployingMainnetPool}
                onClick={() => {
                  setShowDeployMainnetModal(false);
                  setReviewedMainnetDeploy(null);
                }}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deployingMainnetPool || !reviewed.coldDecommissionAddress}
                onClick={async () => {
                  setDeployingMainnetPool(true);
                  try {
                    const ok = await onCreateMainnetPoolConfirmed({
                      count: reviewed.count,
                      pledgeMl: reviewed.pledgeMl,
                      selfDelegationMl: reviewed.selfDelegationMl,
                      costPerBlockMl: reviewed.costPerBlockMl,
                      marginRatioPct: reviewed.marginRatioPct,
                      coldDecommissionAddress: reviewed.coldDecommissionAddress,
                      label: reviewed.label,
                    });
                    if (ok !== false) {
                      setShowDeployMainnetModal(false);
                      setReviewedMainnetDeploy(null);
                    }
                  } finally {
                    setDeployingMainnetPool(false);
                  }
                }}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {deployingMainnetPool ? 'Broadcasting Pool Creation…' : 'Confirm & Deploy 1 Mainnet Pool'}
              </button>
            </div>
          </div>
        </div>
        );
      })()}

      {/* Plain-English Confirmation Modal for Permanent Decommission (~10-Day Lockup) */}
      {confirmDecommissionPool && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-rose-500/40 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
              <div className="space-y-2">
                <h3 className="font-display text-lg font-semibold text-white">
                  Confirm Permanent Decommission — {confirmDecommissionPool.label}
                </h3>
                <p className="text-sm leading-relaxed text-slate-300">
                  Unlike <strong className="text-sky-300">Maintenance Pause (No Lockup)</strong>, decommissioning permanently closes this staking pool on the Mintlayer blockchain.
                </p>
                <ul className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs text-slate-300">
                  <li>
                    1. Self-delegation rewards will be harvested to your Main Wallet first.
                  </li>
                  <li>
                    2. Your{' '}
                    <span className="font-mono font-semibold text-white">
                      {formatMl(
                        confirmDecommissionPool.pledgeMl +
                          confirmDecommissionPool.compoundedPledgeRewardsMl,
                        state.mode,
                        2
                      )}
                    </span>{' '}
                    pledge + compounded rewards will enter Mintlayer’s mandatory{' '}
                    <strong className="text-rose-300">7,200-block (~10-day)</strong> maturity lock.
                  </li>
                  <li>
                    3. Once unlocked, funds automatically route to your Cold Decommission Address:{' '}
                    <span className="block truncate font-mono text-amber-300">
                      {confirmDecommissionPool.coldDecommissionAddress}
                    </span>
                  </li>
                </ul>
              </div>
            </div>

            <div className="mt-6 flex justify-end gap-3">
              <button
                type="button"
                disabled={Boolean(busyPoolIds[confirmDecommissionPool.id])}
                onClick={() => setConfirmDecommissionPool(null)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                Cancel (Keep Pool Active)
              </button>
              <button
                type="button"
                disabled={Boolean(busyPoolIds[confirmDecommissionPool.id])}
                onClick={async () => {
                  const targetId = confirmDecommissionPool.id;
                  await runGuardedPoolAction(targetId, 'decommission_permanent');
                  setConfirmDecommissionPool(null);
                }}
                className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
              >
                {busyPoolIds[confirmDecommissionPool.id]
                  ? 'Processing…'
                  : 'Confirm Permanent Decommission'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
