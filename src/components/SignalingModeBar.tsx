import { useState, type FormEvent } from 'react';
import { Cloud, Wifi } from 'lucide-react';
import type { SignalingMode } from '../types/p2p';

interface SignalingModeBarProps {
  mode: SignalingMode;
  activeUrl: string;
  customLocalUrl: string;
  onModeChange: (mode: SignalingMode) => void;
  onCustomLocalUrlSave: (url: string) => void;
}

export function SignalingModeBar({
  mode,
  activeUrl,
  customLocalUrl,
  onModeChange,
  onCustomLocalUrlSave,
}: SignalingModeBarProps) {
  const [urlInput, setUrlInput] = useState(customLocalUrl);

  const handleApply = (e: FormEvent) => {
    e.preventDefault();
    onCustomLocalUrlSave(urlInput.trim());
  };

  return (
    <section className="rounded-2xl border border-slate-800 bg-slate-900/60 px-4 py-3.5 shadow-sm">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Network Mode
          </span>

          <div className="inline-flex rounded-xl border border-slate-800 bg-slate-950 p-1">
            <button
              type="button"
              onClick={() => onModeChange('cloud')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                mode === 'cloud'
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Cloud className="h-3.5 w-3.5" />
              Cloud
            </button>
            <button
              type="button"
              onClick={() => onModeChange('local')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                mode === 'local'
                  ? 'bg-emerald-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Wifi className="h-3.5 w-3.5" />
              Local / Hotspot
            </button>
          </div>
        </div>

        <span
          className="truncate font-mono text-xs text-slate-500"
          title={`Signaling server: ${activeUrl}`}
        >
          {activeUrl}
        </span>
      </div>

      {mode === 'local' && (
        <form
          onSubmit={handleApply}
          className="mt-3 flex flex-col gap-2 border-t border-slate-800/80 pt-3 sm:flex-row sm:items-center"
        >
          <input
            type="text"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="Optional: ws://192.168.x.x:8080 (leave blank for this host)"
            aria-label="Local signaling WebSocket URL"
            className="h-9 flex-1 rounded-lg border border-slate-700/80 bg-slate-950 px-3 font-mono text-xs text-slate-200 placeholder:font-sans placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
          />
          <button
            type="submit"
            className="h-9 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3.5 text-xs font-medium text-emerald-200 transition hover:bg-emerald-500/25"
          >
            Apply Local URL
          </button>
        </form>
      )}
    </section>
  );
}
