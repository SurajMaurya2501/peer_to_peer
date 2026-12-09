import type { PeerConnectionStatus, SignalingStatus, TransportMode } from '../types/p2p';

interface StatusBadgeProps {
  peerStatus: PeerConnectionStatus;
  signalingStatus: SignalingStatus;
  remotePeerId: string | null;
  transport: TransportMode;
}

const PEER_STATE_CONFIG: Record<
  PeerConnectionStatus,
  { label: string; dotClass: string; badgeClass: string; pulse?: boolean }
> = {
  idle: {
    label: 'Ready to connect',
    dotClass: 'bg-slate-400',
    badgeClass: 'bg-slate-800/80 text-slate-300 border-slate-700',
  },
  connecting: {
    label: 'Handshaking...',
    dotClass: 'bg-amber-400',
    badgeClass: 'bg-amber-500/10 text-amber-300 border-amber-500/30',
    pulse: true,
  },
  connected: {
    label: 'P2P Connected',
    dotClass: 'bg-emerald-400',
    badgeClass: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30',
    pulse: true,
  },
  reconnecting: {
    label: 'Reconnecting...',
    dotClass: 'bg-amber-400',
    badgeClass: 'bg-amber-500/10 text-amber-300 border-amber-500/30',
    pulse: true,
  },
  disconnected: {
    label: 'Disconnected',
    dotClass: 'bg-rose-400',
    badgeClass: 'bg-rose-500/10 text-rose-300 border-rose-500/30',
  },
  failed: {
    label: 'Connection Failed',
    dotClass: 'bg-rose-500',
    badgeClass: 'bg-rose-500/10 text-rose-300 border-rose-500/30',
  },
};

const SIGNALING_STATE_CONFIG: Record<
  SignalingStatus,
  { label: string; dotClass: string; textClass: string }
> = {
  connecting: {
    label: 'Signaling: Connecting',
    dotClass: 'bg-amber-400',
    textClass: 'text-amber-300',
  },
  connected: {
    label: 'Signaling: Online',
    dotClass: 'bg-emerald-400',
    textClass: 'text-slate-300',
  },
  reconnecting: {
    label: 'Signaling: Reconnecting',
    dotClass: 'bg-amber-400',
    textClass: 'text-amber-300',
  },
  disconnected: {
    label: 'Signaling: Offline',
    dotClass: 'bg-rose-400',
    textClass: 'text-rose-300',
  },
};

export function StatusBadge({
  peerStatus,
  signalingStatus,
  remotePeerId,
  transport,
}: StatusBadgeProps) {
  const peerCfg = PEER_STATE_CONFIG[peerStatus];
  const sigCfg = SIGNALING_STATE_CONFIG[signalingStatus];
  const peerLabel =
    peerStatus === 'connected' && transport === 'relay' ? 'Relay Connected (slower)' : peerCfg.label;

  return (
    <div className="flex flex-wrap items-center gap-2 sm:gap-3">
      <div
        className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${peerCfg.badgeClass}`}
        role="status"
        aria-live="polite"
      >
        <span className="relative flex h-2.5 w-2.5">
          {peerCfg.pulse && (
            <span
              className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-75 ${peerCfg.dotClass}`}
            />
          )}
          <span className={`relative inline-flex h-2.5 w-2.5 rounded-full ${peerCfg.dotClass}`} />
        </span>
        <span>
          {peerLabel}
          {peerStatus === 'connected' && remotePeerId ? ` · ${remotePeerId}` : ''}
        </span>
      </div>

      <div className="inline-flex items-center gap-1.5 rounded-full border border-slate-800 bg-slate-900/80 px-2.5 py-1.5 text-xs">
        <span className={`h-2 w-2 rounded-full ${sigCfg.dotClass}`} />
        <span className={sigCfg.textClass}>{sigCfg.label}</span>
      </div>
    </div>
  );
}
