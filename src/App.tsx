import { useEffect, useRef } from 'react';
import { AlertCircle, CheckCircle2, Info, Radio, ShieldCheck, X } from 'lucide-react';
import { FileDropZone } from './components/FileDropZone';
import { PeerIdCard } from './components/PeerIdCard';
import { SignalingModeBar } from './components/SignalingModeBar';
import { StatusBadge } from './components/StatusBadge';
import { TransferList } from './components/TransferList';
import { useWebRTCFileTransfer } from './hooks/useWebRTCFileTransfer';

export default function App() {
  const {
    peerId,
    remotePeerId,
    lastRemotePeerId,
    signalingMode,
    activeSignalingUrl,
    customLocalUrl,
    setSignalingMode,
    setCustomLocalUrl,
    signalingStatus,
    peerStatus,
    transfers,
    banner,
    dismissBanner,
    connectToPeer,
    disconnectPeer,
    reconnectLastPeer,
    sendFiles,
    cancelTransfer,
    clearCompletedTransfers,
  } = useWebRTCFileTransfer();

  // Auto-connect if opened via a scanned QR code (?peer=XXXX-XXXX)
  const autoConnectedRef = useRef(false);
  useEffect(() => {
    if (autoConnectedRef.current || signalingStatus !== 'connected' || !peerId) return;
    const params = new URLSearchParams(window.location.search);
    const targetPeer = params.get('peer')?.trim().toUpperCase();
    if (targetPeer && targetPeer !== peerId) {
      autoConnectedRef.current = true;
      void connectToPeer(targetPeer);
    }
  }, [connectToPeer, peerId, signalingStatus]);

  const bannerStyles = {
    info: 'border-sky-500/30 bg-sky-500/10 text-sky-200',
    success: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200',
    warning: 'border-amber-500/30 bg-amber-500/10 text-amber-200',
    error: 'border-rose-500/30 bg-rose-500/10 text-rose-200',
  };

  return (
    <div className="min-h-screen bg-slate-950 bg-[radial-gradient(ellipse_at_top,_var(--tw-gradient-stops))] from-indigo-950/35 via-slate-950 to-slate-950">
      <div className="mx-auto flex min-h-screen max-w-5xl flex-col px-4 py-6 sm:px-6 lg:px-8">
        {/* Header */}
        <header className="mb-6 flex flex-col gap-4 border-b border-slate-800/80 pb-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-indigo-600/20 text-indigo-400 ring-1 ring-indigo-500/40">
              <Radio className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-xl font-bold tracking-tight text-white sm:text-2xl">PeerDrop</h1>
              <p className="text-xs text-slate-400 sm:text-sm">
                Direct WebRTC peer-to-peer file sharing
              </p>
            </div>
          </div>

          <StatusBadge
            peerStatus={peerStatus}
            signalingStatus={signalingStatus}
            remotePeerId={remotePeerId}
          />
        </header>

        {/* Alert / Connection Drop Banner */}
        {banner && (
          <div
            role="alert"
            className={`mb-5 flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm ${bannerStyles[banner.level]}`}
          >
            <div className="flex items-center gap-2.5">
              {banner.level === 'success' && <CheckCircle2 className="h-4 w-4 shrink-0" />}
              {banner.level === 'info' && <Info className="h-4 w-4 shrink-0" />}
              {(banner.level === 'warning' || banner.level === 'error') && (
                <AlertCircle className="h-4 w-4 shrink-0" />
              )}
              <span>{banner.message}</span>
            </div>
            <button
              type="button"
              onClick={dismissBanner}
              aria-label="Dismiss notification"
              className="rounded-lg p-1 opacity-70 transition hover:opacity-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {/* Main Content */}
        <main className="flex-1 space-y-5">
          <SignalingModeBar
            mode={signalingMode}
            peerId={peerId}
            activeUrl={activeSignalingUrl}
            customLocalUrl={customLocalUrl}
            onModeChange={setSignalingMode}
            onCustomLocalUrlSave={setCustomLocalUrl}
          />

          <PeerIdCard
            peerId={peerId}
            remotePeerId={remotePeerId}
            lastRemotePeerId={lastRemotePeerId}
            signalingStatus={signalingStatus}
            peerStatus={peerStatus}
            onConnect={(target) => void connectToPeer(target)}
            onDisconnect={disconnectPeer}
            onReconnectLast={reconnectLastPeer}
          />

          <FileDropZone disabled={peerStatus !== 'connected'} onFilesSelected={sendFiles} />

          <TransferList
            transfers={transfers}
            onCancel={cancelTransfer}
            onClearHistory={clearCompletedTransfers}
          />
        </main>

        {/* Footer */}
        <footer className="mt-8 flex flex-col items-center justify-between gap-2 border-t border-slate-800/80 pt-5 text-xs text-slate-500 sm:flex-row">
          <div className="flex items-center gap-1.5">
            <ShieldCheck className="h-4 w-4 text-emerald-500/80" />
            <span>End-to-end DTLS encrypted via WebRTC DataChannel. Signaling only handles handshake.</span>
          </div>
          <span>Up to 256 KB unordered reliable streaming · Auto-download</span>
        </footer>
      </div>
    </div>
  );
}
