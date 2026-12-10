import React, { useState } from 'react';
import { hudFetch } from '../lib/api';
import { NoviceTerm } from './NoviceTerm';

interface StageResult {
  ok: boolean;
  stagedDir?: string;
  computedSha256?: string;
  expectedSha256?: string;
  message?: string;
  error?: string;
}

interface StageAndVerifyPanelProps {
  isMainnet?: boolean;
}

export function StageAndVerifyPanel({ isMainnet = false }: StageAndVerifyPanelProps) {
  const [componentId, setComponentId] = useState('mintlayer_core_binaries');
  const [version, setVersion] = useState('v1.5.0');
  const [artifactContent, setArtifactContent] = useState('mintlayer-core-binary-payload');
  const [expectedSha256, setExpectedSha256] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<StageResult | null>(null);

  if (isMainnet) {
    return null;
  }

  async function computeSha256() {
    const data = new TextEncoder().encode(artifactContent);
    const hashBuf = await crypto.subtle.digest('SHA-256', data);
    const hex = Array.from(new Uint8Array(hashBuf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    setExpectedSha256(hex);
  }

  async function handleStageAndVerify(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setResult(null);
    try {
      const res = await hudFetch('/api/updates/stage-and-verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ componentId, version, artifactContent, expectedSha256 }),
      });
      const json = (await res.json()) as StageResult;
      setResult(json);
    } catch (err) {
      setResult({ ok: false, error: err instanceof Error ? err.message : 'Request failed' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      data-help="stage_verify_panel"
      onSubmit={(e) => void handleStageAndVerify(e)}
      className="mt-4 w-full rounded-lg border border-slate-800 bg-slate-950/60 p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-white">
          <NoviceTerm
            termKey="sha256_staging"
            label="Simulation Sandbox: Test SHA-256 Artifact Verification"
            noviceMode={true}
          />
        </span>
        <button
          type="button"
          data-help="stage_compute_sha256"
          onClick={() => void computeSha256()}
          className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-800"
        >
          Compute SHA-256 from Payload
        </button>
      </div>
      <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
        Simulation Mode only: hashes a small synthetic payload (&lt;= 256 KB) in local staging to verify SHA-256 pass/reject handling without altering live Mintlayer Core binaries or ML-PoolOps files.
      </p>
      <div className="mt-2.5 grid grid-cols-1 gap-2 md:grid-cols-4">
        <select
          value={componentId}
          onChange={(e) => setComponentId(e.target.value)}
          className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-200"
        >
          <option value="mintlayer_core_binaries">mintlayer_core_binaries</option>
          <option value="protocol_config">protocol_config</option>
          <option value="app_bundle">app_bundle</option>
          <option value="electron_shell">electron_shell</option>
        </select>
        <input
          type="text"
          value={version}
          onChange={(e) => setVersion(e.target.value)}
          placeholder="Version (e.g. v1.5.0)"
          className="rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-xs text-slate-200"
        />
        <input
          type="text"
          value={artifactContent}
          onChange={(e) => setArtifactContent(e.target.value)}
          placeholder="Artifact payload"
          className="rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-xs text-slate-200 md:col-span-2"
        />
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          type="text"
          value={expectedSha256}
          onChange={(e) => setExpectedSha256(e.target.value)}
          placeholder="Expected 64-char SHA-256 hex checksum"
          className="min-w-[260px] flex-1 rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-xs text-slate-200"
        />
        <button
          type="submit"
          data-help="stage_verify_submit"
          disabled={busy || !expectedSha256.trim()}
          className="rounded border border-emerald-500/40 bg-emerald-500/15 px-3 py-1 text-xs font-medium text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-40"
        >
          {busy ? 'Verifying...' : 'Run SHA-256 Test'}
        </button>
      </div>
      {result && (
        <div
          className={`mt-2 rounded border px-2.5 py-1.5 font-mono text-[11px] ${
            result.ok
              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
              : 'border-rose-500/40 bg-rose-500/10 text-rose-300'
          }`}
        >
          {result.message || result.error}
        </div>
      )}
    </form>
  );
}