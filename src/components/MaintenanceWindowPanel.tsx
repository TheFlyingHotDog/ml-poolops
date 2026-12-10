import React, { useEffect, useState } from 'react';
import { hudFetch } from '../lib/api';
import { NoviceTerm } from './NoviceTerm';

interface MaintenanceWindowState {
  enabled: boolean;
  startHour: number;
  endHour: number;
  allowUrgentOverride: boolean;
}

export function MaintenanceWindowPanel() {
  const [winState, setWinState] = useState<MaintenanceWindowState>({
    enabled: false,
    startHour: 2,
    endHour: 5,
    allowUrgentOverride: true,
  });
  const [isOpenNow, setIsOpenNow] = useState<boolean>(true);
  const [saving, setSaving] = useState(false);
  const [testingToast, setTestingToast] = useState(false);
  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const res = await hudFetch('/api/maintenance-window');
        if (!res.ok) return;
        const json = await res.json();
        if (active && json?.ok && json.window) {
          setWinState(json.window);
          setIsOpenNow(Boolean(json.isOpenNow));
        }
      } catch {
        // ignore initial load error
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  async function saveWindow() {
    const startHour = Math.round(Number(winState.startHour));
    const endHour = Math.round(Number(winState.endHour));
    if (
      !Number.isInteger(startHour) ||
      startHour < 0 ||
      startHour > 23 ||
      !Number.isInteger(endHour) ||
      endHour < 0 ||
      endHour > 23
    ) {
      setNotice({ type: 'err', text: 'Start and End hours must be whole numbers between 0 and 23.' });
      return;
    }

    const payload: MaintenanceWindowState = {
      ...winState,
      startHour,
      endHour,
    };

    setSaving(true);
    setNotice(null);
    try {
      const res = await hudFetch('/api/maintenance-window', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.ok || !json.window) {
        const errMsg =
          (json && typeof json.error === 'string' && json.error) ||
          `Failed to save maintenance window (${res.status}).`;
        setNotice({ type: 'err', text: errMsg });
        return;
      }
      setWinState(json.window);
      setIsOpenNow(Boolean(json.isOpenNow));
      setNotice({ type: 'ok', text: 'Maintenance window saved.' });
    } catch {
      setNotice({ type: 'err', text: 'Failed to save maintenance window.' });
    } finally {
      setSaving(false);
    }
  }

  async function testToast() {
    if (testingToast) return;
    const mlDesktop = (window as unknown as { mlDesktop?: { notify?: (p: { title: string; body: string }) => Promise<unknown> } }).mlDesktop;
    if (mlDesktop?.notify) {
      setTestingToast(true);
      try {
        await mlDesktop.notify({
          title: 'ML-PoolOps',
          body: 'Windows 11 native notifications are active.',
        });
        setNotice({ type: 'ok', text: 'Sent Windows 11 toast notification.' });
      } catch {
        setNotice({ type: 'err', text: 'Failed to send Windows 11 toast notification.' });
      } finally {
        setTestingToast(false);
      }
    } else {
      setNotice({ type: 'ok', text: 'Native toast is available when running inside the Electron desktop app.' });
    }
  }

  return (
    <div
      data-help="maintenance_window_panel"
      className="mt-4 rounded-lg border border-slate-800 bg-slate-950/60 p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <span className="text-xs font-semibold text-white">
            <NoviceTerm
              termKey="maintenance_window"
              label="Scheduled Maintenance Window"
              noviceMode={true}
            />
          </span>
          <span
            className={`ml-2 rounded px-1.5 py-0.5 text-[10px] font-medium ${
              isOpenNow ? 'bg-emerald-500/15 text-emerald-300' : 'bg-amber-500/15 text-amber-300'
            }`}
          >
            {isOpenNow ? 'Window Open Now' : 'Quiet Hours Active'}
          </span>
        </div>
        <button
          type="button"
          data-help="windows_toast_test"
          disabled={testingToast}
          onClick={() => void testToast()}
          className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-800 disabled:opacity-40"
        >
          <NoviceTerm
            termKey="windows_toast"
            label="Test Windows 11 Toast"
            noviceMode={true}
          />
        </button>
      </div>

      <div className="mt-2.5 flex flex-wrap items-center gap-3 text-xs text-slate-300">
        <label className="inline-flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={winState.enabled}
            onChange={(e) => setWinState({ ...winState, enabled: e.target.checked })}
          />
          <span>Enable quiet-hour gating</span>
        </label>

        <label className="inline-flex items-center gap-1.5">
          <span>Start Hour (0-23):</span>
          <input
            type="number"
            min={0}
            max={23}
            value={winState.startHour}
            onChange={(e) => setWinState({ ...winState, startHour: Number(e.target.value) })}
            className="w-16 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-xs text-slate-200"
          />
        </label>

        <label className="inline-flex items-center gap-1.5">
          <span>End Hour (0-23):</span>
          <input
            type="number"
            min={0}
            max={23}
            value={winState.endHour}
            onChange={(e) => setWinState({ ...winState, endHour: Number(e.target.value) })}
            className="w-16 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-xs text-slate-200"
          />
        </label>

        <label data-help="maintenance_window_urgent_override" className="inline-flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={winState.allowUrgentOverride}
            onChange={(e) => setWinState({ ...winState, allowUrgentOverride: e.target.checked })}
          />
          <span>Allow urgent override</span>
        </label>

        <button
          type="button"
          disabled={saving}
          onClick={() => void saveWindow()}
          className="rounded border border-emerald-500/40 bg-emerald-500/15 px-3 py-1 text-xs font-medium text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-40"
        >
          {saving ? 'Saving...' : 'Save Window'}
        </button>
      </div>
      <p className="mt-1.5 text-[11px] leading-relaxed text-slate-400">
        Saved to <span className="font-mono text-slate-300">maintenance-window.json</span> — honored by non-urgent in-app update reminders and the optional <span className="font-mono text-slate-300">ml-poolops-autoupdater.ps1</span> Core patch script. Community desktop builds never self-update in the background.
      </p>
      {notice && (
        <div
          className={`mt-2 text-[11px] ${
            notice.type === 'err' ? 'text-rose-300' : 'text-slate-400'
          }`}
        >
          {notice.text}
        </div>
      )}
    </div>
  );
}
