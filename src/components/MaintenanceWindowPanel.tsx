import { useEffect, useState } from 'react';
import { hudFetch } from '../lib/api';
import { NoviceTerm } from './NoviceTerm';

interface MaintenanceWindowState {
  enabled: boolean;
  startHour: number;
  endHour: number;
  allowUrgentOverride: boolean;
}

interface MaintenanceWindowPanelProps {
  noviceMode?: boolean;
}

function parseStrictHour(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d{1,2}$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 0 || num > 23) return null;
  return num;
}

export function MaintenanceWindowPanel({ noviceMode = false }: MaintenanceWindowPanelProps) {
  const [winState, setWinState] = useState<MaintenanceWindowState>({
    enabled: false,
    startHour: 2,
    endHour: 5,
    allowUrgentOverride: true,
  });
  const [startHourInput, setStartHourInput] = useState<string>('2');
  const [endHourInput, setEndHourInput] = useState<string>('5');
  const [isOpenNow, setIsOpenNow] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testingToast, setTestingToast] = useState(false);
  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const res = await hudFetch('/api/maintenance-window');
        const json = await res.json().catch(() => null);
        if (!res.ok) {
          if (active) {
            const msg =
              (json && typeof json.error === 'string' && json.error) ||
              `HTTP ${res.status}`;
            setLoadError(`Could not load saved maintenance window (${msg}); showing defaults.`);
          }
          return;
        }
        if (active && json?.ok && json.window) {
          setWinState(json.window);
          setStartHourInput(String(json.window.startHour));
          setEndHourInput(String(json.window.endHour));
          setIsOpenNow(Boolean(json.isOpenNow));
          setLoadError(null);
        } else if (active) {
          setLoadError('Unexpected response while loading maintenance window; showing defaults.');
        }
      } catch (err) {
        if (active) {
          setLoadError(
            err instanceof Error
              ? `Could not load maintenance window: ${err.message}`
              : 'Could not reach local backend to load maintenance window.'
          );
        }
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  async function saveWindow() {
    const startHour = parseStrictHour(startHourInput);
    const endHour = parseStrictHour(endHourInput);
    if (startHour === null || endHour === null) {
      setNotice({
        type: 'err',
        text: 'Start Hour and End Hour must be whole integers between 0 and 23.',
      });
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
          (res.status === 400
            ? 'Invalid maintenance window hours rejected by server (HTTP 400).'
            : `Failed to save maintenance window (HTTP ${res.status}).`);
        setNotice({ type: 'err', text: errMsg });
        return;
      }
      setWinState(json.window);
      setStartHourInput(String(json.window.startHour));
      setEndHourInput(String(json.window.endHour));
      setIsOpenNow(Boolean(json.isOpenNow));
      setLoadError(null);
      setNotice({ type: 'ok', text: 'Maintenance window saved.' });
    } catch (err) {
      setNotice({
        type: 'err',
        text:
          err instanceof Error
            ? `Failed to save maintenance window: ${err.message}`
            : 'Failed to save maintenance window.',
      });
    } finally {
      setSaving(false);
    }
  }

  async function testToast() {
    if (testingToast) return;
    const mlDesktop = window.mlDesktop;
    if (!mlDesktop?.sendTestNotification && !mlDesktop?.notify) {
      setNotice({
        type: 'err',
        text: 'Native Windows 11 notifications are only available when running inside the Electron desktop app.',
      });
      return;
    }

    setTestingToast(true);
    setNotice(null);
    try {
      const payload = {
        title: 'ML-PoolOps',
        body: 'Windows 11 native notifications are active.',
      };
      const res = mlDesktop.sendTestNotification
        ? await mlDesktop.sendTestNotification(payload)
        : await mlDesktop.notify!(payload);
      if (!res || !res.ok) {
        setNotice({
          type: 'err',
          text:
            res?.error ||
            'Windows 11 toast notification was not delivered (check Windows Notifications / Focus Assist).',
        });
        return;
      }
      setNotice({ type: 'ok', text: 'Sent Windows 11 toast notification.' });
    } catch (err) {
      setNotice({
        type: 'err',
        text:
          err instanceof Error
            ? `Failed to send Windows 11 toast notification: ${err.message}`
            : 'Failed to send Windows 11 toast notification.',
      });
    } finally {
      setTestingToast(false);
    }
  }

  const formattedStart = `${String(winState.startHour).padStart(2, '0')}:00`;
  const formattedEnd = `${String(winState.endHour).padStart(2, '0')}:00`;

  return (
    <div
      data-help="maintenance_window_panel"
      className="mt-4 rounded-lg border border-slate-800 bg-slate-950/60 p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-white">
            <NoviceTerm
              termKey="maintenance_window"
              label="Scheduled Maintenance Window"
              noviceMode={noviceMode}
            />
          </span>
          <span
            className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
              !winState.enabled
                ? 'bg-slate-800 text-slate-300'
                : isOpenNow
                  ? 'bg-emerald-500/15 text-emerald-300'
                  : 'bg-amber-500/15 text-amber-300'
            }`}
          >
            {!winState.enabled
              ? 'Anytime (Window Disabled)'
              : isOpenNow
                ? 'Inside Window · Updates Allowed'
                : 'Outside Window · Updates Deferred'}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            data-help="windows_toast_test"
            disabled={testingToast}
            onClick={() => void testToast()}
            className="rounded border border-slate-700 bg-slate-900 px-2.5 py-0.5 text-[11px] text-slate-200 hover:bg-slate-800 disabled:opacity-40"
          >
            {testingToast ? 'Sending…' : 'Test Windows 11 Toast'}
          </button>
          {noviceMode && (
            <NoviceTerm
              termKey="windows_toast"
              label="Info"
              noviceMode={true}
              className="text-[11px] text-slate-400"
            />
          )}
        </div>
      </div>

      {loadError && (
        <div
          role="status"
          className="mt-2 rounded border border-amber-500/35 bg-amber-950/25 px-2.5 py-1.5 text-[11px] text-amber-200"
        >
          {loadError}
        </div>
      )}

      <div className="mt-2.5 flex flex-wrap items-center gap-3 text-xs text-slate-300">
        <label className="inline-flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={winState.enabled}
            onChange={(e) => setWinState({ ...winState, enabled: e.target.checked })}
          />
          <span>Run scheduled updates only inside this window</span>
        </label>

        <label className="inline-flex items-center gap-1.5">
          <span>Start Hour (0-23):</span>
          <input
            type="number"
            min={0}
            max={23}
            step={1}
            value={startHourInput}
            onChange={(e) => {
              const raw = e.target.value;
              setStartHourInput(raw);
              const parsed = parseStrictHour(raw);
              if (parsed !== null) {
                setWinState((prev) => ({ ...prev, startHour: parsed }));
              }
            }}
            className="w-16 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-xs text-slate-200"
          />
        </label>

        <label className="inline-flex items-center gap-1.5">
          <span>End Hour (0-23):</span>
          <input
            type="number"
            min={0}
            max={23}
            step={1}
            value={endHourInput}
            onChange={(e) => {
              const raw = e.target.value;
              setEndHourInput(raw);
              const parsed = parseStrictHour(raw);
              if (parsed !== null) {
                setWinState((prev) => ({ ...prev, endHour: parsed }));
              }
            }}
            className="w-16 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-xs text-slate-200"
          />
        </label>

        <label
          data-help="maintenance_window_urgent_override"
          className="inline-flex items-center gap-1.5"
        >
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
        When enabled, scheduled auto-update checks and the optional{' '}
        <span className="font-mono text-slate-300">ml-poolops-autoupdater.ps1</span> Core patch
        script run strictly <strong className="text-slate-200">inside</strong> the{' '}
        <span className="font-mono text-slate-300">
          {formattedStart}–{formattedEnd}
        </span>{' '}
        local maintenance window (and are deferred outside those hours unless Urgent Override
        applies). Saved to <span className="font-mono text-slate-300">maintenance-window.json</span>.
        Community desktop builds never self-update in the background.
      </p>
      {notice && (
        <div
          role={notice.type === 'err' ? 'alert' : 'status'}
          className={`mt-2 text-[11px] ${
            notice.type === 'err' ? 'text-rose-300' : 'text-emerald-300'
          }`}
        >
          {notice.text}
        </div>
      )}
    </div>
  );
}
