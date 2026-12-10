import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { HelpCircle, Sparkles, ShieldAlert, Lightbulb } from 'lucide-react';
import { HOVER_HELP_CATALOG, HoverHelpEntry, HoverHelpKey } from '../lib/hoverHelpData';

const STORAGE_KEY = 'ml_poolops_hover_help_enabled';
const HOVER_DELAY_MS = 600;
const EDGE_MARGIN = 12;
const TARGET_GAP = 10;

interface HoverHelpContextValue {
  hoverHelpEnabled: boolean;
  setHoverHelpEnabled: (enabled: boolean) => void;
  toggleHoverHelp: () => void;
}

const HoverHelpContext = createContext<HoverHelpContextValue>({
  hoverHelpEnabled: true,
  setHoverHelpEnabled: () => {},
  toggleHoverHelp: () => {},
});

export function useHoverHelp(): HoverHelpContextValue {
  return useContext(HoverHelpContext);
}

interface ActiveTooltip {
  key: HoverHelpKey;
  entry: HoverHelpEntry;
  anchorEl: HTMLElement;
}

export const HoverHelpProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [hoverHelpEnabled, setHoverHelpEnabledState] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved === 'false') return false;
      return true;
    } catch {
      return true;
    }
  });

  const [activeTooltip, setActiveTooltip] = useState<ActiveTooltip | null>(null);
  const [coords, setCoords] = useState<{ left: number; top: number; placement: 'top' | 'bottom' }>({
    left: -9999,
    top: -9999,
    placement: 'top',
  });
  const [visible, setVisible] = useState(false);

  const timerRef = useRef<number | null>(null);
  const pendingElRef = useRef<HTMLElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);

  const clearScheduled = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    pendingElRef.current = null;
  }, []);

  const dismiss = useCallback(() => {
    clearScheduled();
    setVisible(false);
    setActiveTooltip(null);
  }, [clearScheduled]);

  const setHoverHelpEnabled = useCallback(
    (enabled: boolean) => {
      setHoverHelpEnabledState(enabled);
      try {
        window.localStorage.setItem(STORAGE_KEY, String(enabled));
      } catch {
        // Ignore storage errors in restricted contexts
      }
      if (!enabled) {
        dismiss();
      }
    },
    [dismiss]
  );

  const toggleHoverHelp = useCallback(() => {
    setHoverHelpEnabled(!hoverHelpEnabled);
  }, [hoverHelpEnabled, setHoverHelpEnabled]);

  useEffect(() => {
    if (!hoverHelpEnabled) {
      dismiss();
      return;
    }

    const scheduleForElement = (el: HTMLElement | null) => {
      if (!el) {
        dismiss();
        return;
      }

      const rawKey = el.getAttribute('data-help') as HoverHelpKey | null;
      if (!rawKey || !(rawKey in HOVER_HELP_CATALOG)) {
        dismiss();
        return;
      }

      // Already active or scheduled for this exact element
      if (pendingElRef.current === el) {
        return;
      }
      if (activeTooltip?.anchorEl === el) {
        return;
      }

      // Moving to a different help target: cancel previous pending/active tooltip cleanly
      clearScheduled();
      setVisible(false);
      setActiveTooltip(null);
      pendingElRef.current = el;

      timerRef.current = window.setTimeout(() => {
        if (!document.contains(el)) {
          pendingElRef.current = null;
          return;
        }
        const entry = HOVER_HELP_CATALOG[rawKey];
        setActiveTooltip({ key: rawKey, entry, anchorEl: el });
        pendingElRef.current = null;
        timerRef.current = null;
      }, HOVER_DELAY_MS);
    };

    const handlePointerOver = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('[data-novice-term]')) {
        if (pendingElRef.current || activeTooltip) {
          dismiss();
        }
        return;
      }
      const helpEl = target?.closest?.('[data-help]') as HTMLElement | null;
      if (!helpEl) {
        if (pendingElRef.current || activeTooltip) {
          dismiss();
        }
        return;
      }
      scheduleForElement(helpEl);
    };

    const handlePointerOut = (e: PointerEvent) => {
      const related = e.relatedTarget as HTMLElement | null;
      const currentEl = activeTooltip?.anchorEl ?? pendingElRef.current;
      if (!currentEl) return;

      // Still inside the same [data-help] element
      if (related && currentEl.contains(related)) return;

      // Moved into a different [data-help] element -> pointerover will handle scheduling
      const nextHelpEl = related?.closest?.('[data-help]') as HTMLElement | null;
      if (nextHelpEl && nextHelpEl !== currentEl) {
        return;
      }

      dismiss();
    };

    const handlePointerDown = () => {
      dismiss();
    };

    const handleScroll = () => {
      dismiss();
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        dismiss();
      }
    };

    const handleWindowBlur = () => {
      dismiss();
    };

    document.addEventListener('pointerover', handlePointerOver, true);
    document.addEventListener('pointerout', handlePointerOut, true);
    document.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('blur', handleWindowBlur);

    return () => {
      document.removeEventListener('pointerover', handlePointerOver, true);
      document.removeEventListener('pointerout', handlePointerOut, true);
      document.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('blur', handleWindowBlur);
      clearScheduled();
    };
  }, [hoverHelpEnabled, activeTooltip, clearScheduled, dismiss]);

  // Compute smart viewport-clamped position once rendered
  useLayoutEffect(() => {
    if (!activeTooltip || !tooltipRef.current) return;

    const anchorRect = activeTooltip.anchorEl.getBoundingClientRect();
    const tipRect = tooltipRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // Prefer above the element; flip below if not enough top clearance
    let placement: 'top' | 'bottom' = 'top';
    let top = anchorRect.top - tipRect.height - TARGET_GAP;

    if (top < EDGE_MARGIN) {
      const belowTop = anchorRect.bottom + TARGET_GAP;
      if (belowTop + tipRect.height <= vh - EDGE_MARGIN) {
        placement = 'bottom';
        top = belowTop;
      } else {
        // Pick whichever side has more room and clamp
        const spaceAbove = anchorRect.top;
        const spaceBelow = vh - anchorRect.bottom;
        if (spaceBelow >= spaceAbove) {
          placement = 'bottom';
          top = Math.min(vh - tipRect.height - EDGE_MARGIN, Math.max(EDGE_MARGIN, belowTop));
        } else {
          placement = 'top';
          top = Math.max(EDGE_MARGIN, top);
        }
      }
    }

    // Center horizontally over anchor and clamp inside screen edges
    let left = anchorRect.left + anchorRect.width / 2 - tipRect.width / 2;
    left = Math.max(EDGE_MARGIN, Math.min(vw - tipRect.width - EDGE_MARGIN, left));

    setCoords({ left, top, placement });
    // Trigger smooth fade-in on next animation frame
    const raf = window.requestAnimationFrame(() => {
      setVisible(true);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [activeTooltip]);

  return (
    <HoverHelpContext.Provider
      value={{
        hoverHelpEnabled,
        setHoverHelpEnabled,
        toggleHoverHelp,
      }}
    >
      {children}
      {activeTooltip &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={tooltipRef}
            role="tooltip"
            aria-live="polite"
            style={{
              left: `${coords.left}px`,
              top: `${coords.top}px`,
              transform: visible
                ? 'translate3d(0, 0, 0)'
                : coords.placement === 'top'
                  ? 'translate3d(0, 4px, 0)'
                  : 'translate3d(0, -4px, 0)',
              opacity: visible ? 1 : 0,
            }}
            className="fixed z-[9999] pointer-events-none w-[328px] max-w-[calc(100vw-24px)] rounded-xl border border-sky-400/35 bg-[#0a1324]/95 backdrop-blur-md shadow-[0_18px_48px_rgba(0,0,0,0.72),0_0_0_1px_rgba(56,189,248,0.12)] px-3.5 py-3 text-left transition-[opacity,transform] duration-150 ease-out"
          >
            {/* Header */}
            <div className="flex items-center gap-2 pb-2 mb-2 border-b border-slate-700/70">
              <HelpCircle className="w-3.5 h-3.5 text-sky-400 shrink-0" />
              <span className="text-[12px] font-semibold tracking-tight text-slate-100 leading-snug">
                {activeTooltip.entry.title}
              </span>
            </div>

            {/* Structured 3-Line Plain-English Body */}
            <div className="space-y-2 text-[11.5px] leading-relaxed">
              <div className="flex items-start gap-2">
                <Sparkles className="w-3.5 h-3.5 text-sky-300 shrink-0 mt-0.5" />
                <p className="text-slate-200">
                  <span className="font-semibold text-sky-300">What it is: </span>
                  {activeTooltip.entry.whatItIs}
                </p>
              </div>

              <div className="flex items-start gap-2">
                <ShieldAlert className="w-3.5 h-3.5 text-amber-300 shrink-0 mt-0.5" />
                <p className="text-slate-300">
                  <span className="font-semibold text-amber-300">Why it matters: </span>
                  {activeTooltip.entry.whyItMatters}
                </p>
              </div>

              {activeTooltip.entry.recommended && (
                <div className="flex items-start gap-2 pt-1.5 border-t border-slate-800/80">
                  <Lightbulb className="w-3.5 h-3.5 text-emerald-300 shrink-0 mt-0.5" />
                  <p className="text-emerald-100/90">
                    <span className="font-semibold text-emerald-300">Tip: </span>
                    {activeTooltip.entry.recommended}
                  </p>
                </div>
              )}
            </div>
          </div>,
          document.body
        )}
    </HoverHelpContext.Provider>
  );
};
