import { useState, type FormEvent } from 'react';
import { Check, Copy, Link2, PlugZap, RefreshCw, Unplug } from 'lucide-react';
import type { PeerConnectionStatus, SignalingStatus, TransportMode } from '../types/p2p';

interface PeerIdCardProps {
  peerId: string;
  remotePeerId: string | null;
  lastRemotePeerId: string | null;
  signalingStatus: SignalingStatus;
  peerStatus: PeerConnectionStatus;
  transport: TransportMode;
  onConnect: (targetId: string) => void;
  onDisconnect: () => void;
  onReconnectLast: () => void;
}

export function PeerIdCard({
  peerId,
  remotePeerId,
  lastRemotePeerId,
  signalingStatus,
  peerStatus,
  transport,
  onConnect,
  onDisconnect,
  onReconnectLast,
}: PeerIdCardProps) {
  const [targetInput, setTargetInput] = useState('');
  const [copied, setCopied] = useState(false);

  const isConnectedOrBusy =
    peerStatus === 'connected' || peerStatus === 'connecting' || peerStatus === 'reconnecting';
  const canReconnect =
    !isConnectedOrBusy &&
    Boolean(lastRemotePeerId) &&
    (peerStatus === 'disconnected' || peerStatus === 'failed') &&
    signalingStatus === 'connected';

  const handleCopy = async () => {
    if (!peerId) return;
    try {
      await navigator.clipboard.writeText(peerId);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Fallback ignored if clipboard blocked
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!targetInput.trim()) return;
    onConnect(targetInput);
  };

  return (
    <section className="grid gap-4 lg:grid-cols-2">
      {/* Local Peer ID */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 shadow-lg shadow-black/20 backdrop-blur-sm">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-400">
            Your Unique Peer ID
          </h2>
          <span className="text-xs text-slate-500">Share this ID to receive connections</span>
        </div>

        <div className="flex items-center gap-2">
          <div className="flex-1 rounded-xl border border-slate-700/80 bg-slate-950/90 px-4 py-3 font-mono text-lg font-semibold tracking-widest text-indigo-300 sm:text-xl">
            {peerId || (
              <span className="text-sm font-normal tracking-normal text-slate-500">
                Assigning ID...
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={handleCopy}
            disabled={!peerId}
            className="inline-flex h-12 shrink-0 items-center gap-2 rounded-xl border border-slate-700 bg-slate-800 px-4 text-sm font-medium text-slate-200 transition hover:border-indigo-500/60 hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-40"
            title="Copy Peer ID"
          >
            {copied ? (
              <>
                <Check className="h-4 w-4 text-emerald-400" />
                <span className="hidden sm:inline text-emerald-300">Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-4 w-4" />
                <span className="hidden sm:inline">Copy</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Connect to Remote Peer */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 shadow-lg shadow-black/20 backdrop-blur-sm">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-400">
            Connect to a Peer
          </h2>
          {remotePeerId && (
            <span className="font-mono text-xs text-indigo-300">Active: {remotePeerId}</span>
          )}
        </div>

        {isConnectedOrBusy ? (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-2.5 text-sm text-slate-300">
              <PlugZap className="h-4 w-4 text-emerald-400 shrink-0" />
              <span>
                {peerStatus === 'connecting' && `Connecting to ${remotePeerId}...`}
                {peerStatus === 'reconnecting' && `Recovering connection to ${remotePeerId}...`}
                {peerStatus === 'connected' &&
                  (transport === 'relay'
                    ? `Relay open with ${remotePeerId} (slower)`
                    : `Direct tunnel open with ${remotePeerId}`)}
              </span>
            </div>
            <button
              type="button"
              onClick={onDisconnect}
              className="inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-rose-500/40 bg-rose-500/15 px-4 text-sm font-medium text-rose-200 transition hover:bg-rose-500/25"
            >
              <Unplug className="h-4 w-4" />
              Disconnect
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col gap-2.5 sm:flex-row">
            <input
              type="text"
              value={targetInput}
              onChange={(e) => setTargetInput(e.target.value.toUpperCase())}
              placeholder="Enter remote Peer ID (e.g. K7M2-P9Q4)"
              disabled={signalingStatus !== 'connected'}
              aria-label="Remote Peer ID"
              className="h-12 flex-1 rounded-xl border border-slate-700/80 bg-slate-950/90 px-4 font-mono text-sm tracking-wider text-slate-100 placeholder:font-sans placeholder:tracking-normal placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 disabled:cursor-not-allowed disabled:opacity-50"
            />
            <div className="flex gap-2">
              <button
                type="submit"
                disabled={signalingStatus !== 'connected' || !targetInput.trim()}
                className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-xl bg-indigo-600 px-5 text-sm font-semibold text-white transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40 sm:flex-none"
              >
                <Link2 className="h-4 w-4" />
                Connect
              </button>

              {canReconnect && (
                <button
                  type="button"
                  onClick={onReconnectLast}
                  className="inline-flex h-12 items-center justify-center gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 text-sm font-medium text-amber-200 transition hover:bg-amber-500/20"
                  title={`Reconnect to ${lastRemotePeerId}`}
                >
                  <RefreshCw className="h-4 w-4" />
                  <span className="hidden sm:inline">Reconnect</span>
                </button>
              )}
            </div>
          </form>
        )}
      </div>
    </section>
  );
}
