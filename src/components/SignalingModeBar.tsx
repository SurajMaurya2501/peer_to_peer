import { useEffect, useState, type FormEvent } from 'react';
import { Cloud, QrCode, Wifi } from 'lucide-react';
import QRCode from 'qrcode';
import type { SignalingMode } from '../types/p2p';

interface SignalingModeBarProps {
  mode: SignalingMode;
  peerId: string;
  activeUrl: string;
  customLocalUrl: string;
  onModeChange: (mode: SignalingMode) => void;
  onCustomLocalUrlSave: (url: string) => void;
}

export function SignalingModeBar({
  mode,
  peerId,
  activeUrl,
  customLocalUrl,
  onModeChange,
  onCustomLocalUrlSave,
}: SignalingModeBarProps) {
  const [urlInput, setUrlInput] = useState(customLocalUrl);
  const [lanUrls, setLanUrls] = useState<string[]>([]);
  const [selectedBaseUrl, setSelectedBaseUrl] = useState<string>('');
  const [qrDataUrl, setQrDataUrl] = useState<string>('');

  // Fetch laptop's LAN/hotspot IP URLs from local signaling server
  useEffect(() => {
    if (mode !== 'local') return;
    let cancelled = false;

    fetch('/api/local-info')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { lanUrls?: string[] } | null) => {
        if (cancelled) return;
        const urls = Array.isArray(data?.lanUrls) ? data.lanUrls : [];
        setLanUrls(urls);
        if (urls.length > 0) {
          setSelectedBaseUrl((prev) => (prev && urls.includes(prev) ? prev : urls[0]));
        } else {
          setSelectedBaseUrl(window.location.origin);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLanUrls([]);
          setSelectedBaseUrl(window.location.origin);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [mode]);

  const shareBaseUrl = selectedBaseUrl || window.location.origin;
  const qrTargetUrl = peerId ? `${shareBaseUrl}/?peer=${encodeURIComponent(peerId)}` : shareBaseUrl;

  // Generate offline QR code data URL whenever target URL changes
  useEffect(() => {
    if (mode !== 'local' || !qrTargetUrl) {
      setQrDataUrl('');
      return;
    }

    let cancelled = false;
    QRCode.toDataURL(qrTargetUrl, {
      width: 168,
      margin: 1,
      color: {
        dark: '#0f172a',
        light: '#ffffff',
      },
    })
      .then((dataUrl) => {
        if (!cancelled) setQrDataUrl(dataUrl);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl('');
      });

    return () => {
      cancelled = true;
    };
  }, [mode, qrTargetUrl]);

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
        <div className="mt-3 space-y-3 border-t border-slate-800/80 pt-3">
          {/* Scannable QR Code for Hotspot / LAN */}
          <div className="flex flex-col items-center gap-4 rounded-xl border border-slate-800 bg-slate-950/70 p-4 sm:flex-row sm:items-center">
            <div className="flex h-40 w-40 shrink-0 items-center justify-center rounded-xl bg-white p-2 shadow-inner">
              {qrDataUrl ? (
                <img
                  src={qrDataUrl}
                  alt="Scan QR code to open PeerDrop on another device"
                  className="h-full w-full object-contain"
                />
              ) : (
                <QrCode className="h-10 w-10 text-slate-400" />
              )}
            </div>

            <div className="min-w-0 flex-1 text-center sm:text-left">
              <div className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-emerald-400">
                <QrCode className="h-3.5 w-3.5" />
                Scan on Other Device
              </div>
              <p className="mt-1 text-xs text-slate-400">
                Scan this QR code from a phone or tablet on the same Wi-Fi/hotspot to open PeerDrop
                and auto-connect to your Peer ID.
              </p>

              <p
                className="mt-2 truncate rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1.5 font-mono text-xs text-emerald-300"
                title={qrTargetUrl}
              >
                {qrTargetUrl}
              </p>

              {lanUrls.length > 1 && (
                <div className="mt-2 flex items-center justify-center gap-2 sm:justify-start">
                  <label htmlFor="lan-ip-select" className="text-xs text-slate-500">
                    Adapter IP:
                  </label>
                  <select
                    id="lan-ip-select"
                    value={selectedBaseUrl}
                    onChange={(e) => setSelectedBaseUrl(e.target.value)}
                    className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-xs text-slate-200 focus:border-emerald-500 focus:outline-none"
                  >
                    {lanUrls.map((u) => (
                      <option key={u} value={u}>
                        {u}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
          </div>

          <form
            onSubmit={handleApply}
            className="flex flex-col gap-2 sm:flex-row sm:items-center"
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
        </div>
      )}
    </section>
  );
}
