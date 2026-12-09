import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DataChannelControlMessage,
  FileTransferItem,
  NotificationBanner,
  PeerConnectionStatus,
  SignalingMode,
  SignalingStatus,
} from '../types/p2p';
import { createTransferId, triggerFileDownload } from '../utils/format';

const CHUNK_HEADER_BYTES = 4; // 4-byte Uint32 chunk index for unordered reliable delivery
const TARGET_CHUNK_SIZE = 256 * 1024; // Up to 256 KB chunks (auto-capped by SCTP maxMessageSize)
const READ_BLOCK_SIZE = 4 * 1024 * 1024; // 4 MB double-buffered FileReader blocks
const MAX_BUFFERED_AMOUNT = 8 * 1024 * 1024; // 8 MB high-water mark (Chrome SCTP limit is 16 MB)
const BUFFERED_LOW_THRESHOLD = 4 * 1024 * 1024; // 4 MB low-water mark to keep WAN links saturated
const PROGRESS_THROTTLE_MS = 100;
const ICE_DISCONNECT_GRACE_MS = 6000;
const CONNECT_TIMEOUT_MS = 20000;

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
  ],
};

const STORAGE_MODE_KEY = 'peerdrop:signalingMode';
const STORAGE_LOCAL_URL_KEY = 'peerdrop:customLocalUrl';

function isLocalHostname(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname.startsWith('192.168.') ||
    hostname.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(hostname) ||
    hostname.endsWith('.local')
  );
}

function getDefaultSignalingMode(): SignalingMode {
  try {
    const saved = window.localStorage.getItem(STORAGE_MODE_KEY);
    if (saved === 'cloud' || saved === 'local') return saved;
  } catch {
    // Ignore storage errors
  }
  const hasCloudEnv = Boolean((import.meta.env.VITE_SIGNALING_URL as string | undefined)?.trim());
  if (!hasCloudEnv || isLocalHostname(window.location.hostname)) {
    return 'local';
  }
  return 'cloud';
}

function getDefaultCustomLocalUrl(): string {
  try {
    return window.localStorage.getItem(STORAGE_LOCAL_URL_KEY) || '';
  } catch {
    return '';
  }
}

function resolveSignalingUrl(mode: SignalingMode, customLocalUrl: string): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const sameOriginUrl = `${protocol}//${window.location.host}/ws`;

  if (mode === 'local') {
    const trimmed = customLocalUrl.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
    return sameOriginUrl;
  }

  const cloudUrl = (import.meta.env.VITE_SIGNALING_URL as string | undefined)?.trim();
  return cloudUrl && cloudUrl.length > 0 ? cloudUrl : sameOriginUrl;
}

interface QueuedOutgoingFile {
  id: string;
  file: File;
}

interface IncomingTransferState {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  totalChunks: number;
  chunks: Array<Uint8Array | undefined>;
  receivedChunks: number;
  receivedBytes: number;
  startedAt: number;
  lastProgressUpdate: number;
}

export function useWebRTCFileTransfer() {
  const [peerId, setPeerId] = useState<string>('');
  const [remotePeerId, setRemotePeerId] = useState<string | null>(null);
  const [lastRemotePeerId, setLastRemotePeerId] = useState<string | null>(null);
  const [signalingMode, setSignalingModeState] = useState<SignalingMode>(getDefaultSignalingMode);
  const [customLocalUrl, setCustomLocalUrlState] = useState<string>(getDefaultCustomLocalUrl);
  const [signalingStatus, setSignalingStatus] = useState<SignalingStatus>('connecting');
  const [peerStatus, setPeerStatus] = useState<PeerConnectionStatus>('idle');
  const [transfers, setTransfers] = useState<FileTransferItem[]>([]);
  const [banner, setBanner] = useState<NotificationBanner | null>(null);

  const activeSignalingUrl = resolveSignalingUrl(signalingMode, customLocalUrl);

  const setSignalingMode = useCallback((mode: SignalingMode) => {
    setSignalingModeState(mode);
    try {
      window.localStorage.setItem(STORAGE_MODE_KEY, mode);
    } catch {
      // Ignore storage errors
    }
  }, []);

  const setCustomLocalUrl = useCallback((url: string) => {
    setCustomLocalUrlState(url);
    try {
      window.localStorage.setItem(STORAGE_LOCAL_URL_KEY, url);
    } catch {
      // Ignore storage errors
    }
  }, []);

  const wsRef = useRef<WebSocket | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const remotePeerIdRef = useRef<string | null>(null);
  const pendingIceCandidatesRef = useRef<RTCIceCandidateInit[]>([]);

  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectAttemptsRef = useRef<number>(0);
  const heartbeatTimerRef = useRef<number | null>(null);
  const iceGraceTimerRef = useRef<number | null>(null);
  const connectTimeoutRef = useRef<number | null>(null);
  const isUnmountedRef = useRef<boolean>(false);

  // Transfer state refs
  const sendQueueRef = useRef<QueuedOutgoingFile[]>([]);
  const isSendingRef = useRef<boolean>(false);
  const activeOutgoingIdRef = useRef<string | null>(null);
  const activeFileReaderRef = useRef<FileReader | null>(null);
  const cancelActiveSendRef = useRef<boolean>(false);
  const incomingRef = useRef<IncomingTransferState | null>(null);
  const metaAckWaiterRef = useRef<{
    id: string;
    resolve: () => void;
    reject: (err: Error) => void;
  } | null>(null);
  const createdUrlsRef = useRef<string[]>([]);

  const showBanner = useCallback((level: NotificationBanner['level'], message: string) => {
    setBanner({
      id: createTransferId(),
      level,
      message,
    });
  }, []);

  const dismissBanner = useCallback(() => {
    setBanner(null);
  }, []);

  const updateTransfer = useCallback(
    (id: string, updater: (item: FileTransferItem) => FileTransferItem) => {
      setTransfers((prev) => prev.map((item) => (item.id === id ? updater(item) : item)));
    },
    []
  );

  const clearTimers = useCallback(() => {
    if (iceGraceTimerRef.current !== null) {
      window.clearTimeout(iceGraceTimerRef.current);
      iceGraceTimerRef.current = null;
    }
    if (connectTimeoutRef.current !== null) {
      window.clearTimeout(connectTimeoutRef.current);
      connectTimeoutRef.current = null;
    }
  }, []);

  const abortActiveTransfers = useCallback((reason: string) => {
    cancelActiveSendRef.current = true;
    if (metaAckWaiterRef.current) {
      metaAckWaiterRef.current.reject(new Error('CONNECTION_LOST'));
      metaAckWaiterRef.current = null;
    }
    if (activeFileReaderRef.current) {
      try {
        activeFileReaderRef.current.abort();
      } catch {
        // Ignore abort errors
      }
      activeFileReaderRef.current = null;
    }

    const activeOutId = activeOutgoingIdRef.current;
    const queuedIds = sendQueueRef.current.map((q) => q.id);
    sendQueueRef.current = [];
    isSendingRef.current = false;
    activeOutgoingIdRef.current = null;

    const activeInId = incomingRef.current?.id ?? null;
    incomingRef.current = null;

    const affectedIds = new Set<string>();
    if (activeOutId) affectedIds.add(activeOutId);
    if (activeInId) affectedIds.add(activeInId);
    queuedIds.forEach((id) => affectedIds.add(id));

    if (affectedIds.size > 0) {
      setTransfers((prev) =>
        prev.map((item) => {
          if (
            affectedIds.has(item.id) &&
            (item.status === 'transferring' || item.status === 'queued')
          ) {
            return {
              ...item,
              status: 'interrupted',
              speedBytesPerSec: 0,
              errorMessage: reason,
            };
          }
          return item;
        })
      );
    }
  }, []);

  const cleanupPeerConnection = useCallback(
    (nextStatus: PeerConnectionStatus, dropReason?: string) => {
      clearTimers();

      if (dropReason) {
        abortActiveTransfers(dropReason);
      }

      if (dcRef.current) {
        const dc = dcRef.current;
        dc.onopen = null;
        dc.onclose = null;
        dc.onerror = null;
        dc.onmessage = null;
        dc.onbufferedamountlow = null;
        try {
          if (dc.readyState === 'open' || dc.readyState === 'connecting') {
            dc.close();
          }
        } catch {
          // Ignore close errors
        }
        dcRef.current = null;
      }

      if (pcRef.current) {
        const pc = pcRef.current;
        pc.onicecandidate = null;
        pc.oniceconnectionstatechange = null;
        pc.onconnectionstatechange = null;
        pc.ondatachannel = null;
        try {
          pc.close();
        } catch {
          // Ignore close errors
        }
        pcRef.current = null;
      }

      pendingIceCandidatesRef.current = [];
      remotePeerIdRef.current = null;
      setRemotePeerId(null);
      setPeerStatus(nextStatus);
    },
    [abortActiveTransfers, clearTimers]
  );

  const sendSignal = useCallback((payload: Record<string, unknown>): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    ws.send(JSON.stringify(payload));
    return true;
  }, []);

  const finalizeIncomingTransfer = useCallback(
    (current: IncomingTransferState) => {
      const orderedParts = current.chunks.filter((c): c is Uint8Array => c !== undefined);
      const blob = new Blob(orderedParts as BlobPart[], {
        type: current.mimeType || 'application/octet-stream',
      });
      const downloadUrl = triggerFileDownload(blob, current.name);
      createdUrlsRef.current.push(downloadUrl);

      const elapsedSec = Math.max((performance.now() - current.startedAt) / 1000, 0.001);
      const avgSpeed = current.size / elapsedSec;

      updateTransfer(current.id, (item) => ({
        ...item,
        status: 'completed',
        transferredBytes: current.size,
        progress: 100,
        speedBytesPerSec: avgSpeed,
        completedAt: Date.now(),
        downloadUrl,
      }));

      if (incomingRef.current?.id === current.id) {
        incomingRef.current = null;
      }
    },
    [updateTransfer]
  );

  const handleControlMessage = useCallback(
    (msg: DataChannelControlMessage) => {
      if (msg.type === 'file-meta') {
        const incoming: IncomingTransferState = {
          id: msg.id,
          name: msg.name,
          size: msg.size,
          mimeType: msg.mimeType || 'application/octet-stream',
          totalChunks: msg.totalChunks,
          chunks: new Array<Uint8Array | undefined>(msg.totalChunks),
          receivedChunks: 0,
          receivedBytes: 0,
          startedAt: performance.now(),
          lastProgressUpdate: 0,
        };
        incomingRef.current = incoming;

        const newItem: FileTransferItem = {
          id: msg.id,
          name: msg.name,
          size: msg.size,
          mimeType: msg.mimeType || 'application/octet-stream',
          direction: 'receiving',
          status: 'transferring',
          transferredBytes: 0,
          progress: 0,
          speedBytesPerSec: 0,
          startedAt: Date.now(),
        };

        setTransfers((prev) => [newItem, ...prev]);

        // Acknowledge metadata so sender starts streaming unordered chunks
        if (dcRef.current?.readyState === 'open') {
          const ack: DataChannelControlMessage = { type: 'file-meta-ack', id: msg.id };
          dcRef.current.send(JSON.stringify(ack));
        }

        // Empty 0-byte file completes immediately
        if (msg.totalChunks === 0) {
          finalizeIncomingTransfer(incoming);
        }
        return;
      }

      if (msg.type === 'file-meta-ack') {
        if (metaAckWaiterRef.current && metaAckWaiterRef.current.id === msg.id) {
          metaAckWaiterRef.current.resolve();
          metaAckWaiterRef.current = null;
        }
        return;
      }

      if (msg.type === 'file-complete') {
        const current = incomingRef.current;
        if (!current || current.id !== msg.id) return;
        if (current.receivedChunks >= current.totalChunks) {
          finalizeIncomingTransfer(current);
        }
        return;
      }

      if (msg.type === 'file-cancel') {
        const current = incomingRef.current;
        if (current && current.id === msg.id) {
          incomingRef.current = null;
        }
        updateTransfer(msg.id, (item) => ({
          ...item,
          status: 'cancelled',
          speedBytesPerSec: 0,
          errorMessage: msg.reason || 'Transfer cancelled by sender',
        }));
      }
    },
    [finalizeIncomingTransfer, updateTransfer]
  );

  const handleBinaryChunk = useCallback(
    (packet: ArrayBuffer) => {
      const current = incomingRef.current;
      if (!current || packet.byteLength < CHUNK_HEADER_BYTES) return;

      const chunkIndex = new DataView(packet, 0, CHUNK_HEADER_BYTES).getUint32(0, true);
      if (chunkIndex >= current.totalChunks || current.chunks[chunkIndex] !== undefined) {
        return;
      }

      const payload = new Uint8Array(packet, CHUNK_HEADER_BYTES);
      current.chunks[chunkIndex] = payload;
      current.receivedChunks += 1;
      current.receivedBytes += payload.byteLength;

      if (current.receivedChunks >= current.totalChunks) {
        finalizeIncomingTransfer(current);
        return;
      }

      const now = performance.now();
      if (now - current.lastProgressUpdate >= PROGRESS_THROTTLE_MS) {
        current.lastProgressUpdate = now;
        const elapsedSec = Math.max((now - current.startedAt) / 1000, 0.001);
        const speed = current.receivedBytes / elapsedSec;
        const progress =
          current.size > 0
            ? Math.min(99, Math.round((current.receivedBytes / current.size) * 100))
            : 100;

        const transferId = current.id;
        const bytes = current.receivedBytes;

        updateTransfer(transferId, (item) => ({
          ...item,
          transferredBytes: bytes,
          progress,
          speedBytesPerSec: speed,
        }));
      }
    },
    [finalizeIncomingTransfer, updateTransfer]
  );

  const setupDataChannel = useCallback(
    (dc: RTCDataChannel) => {
      dc.binaryType = 'arraybuffer';
      dc.bufferedAmountLowThreshold = BUFFERED_LOW_THRESHOLD;
      dcRef.current = dc;

      dc.onopen = () => {
        clearTimers();
        setPeerStatus('connected');
        const connectedTo = remotePeerIdRef.current;
        if (connectedTo) {
          setLastRemotePeerId(connectedTo);
          showBanner('success', `Direct P2P connection established with ${connectedTo}.`);
        }
      };

      dc.onmessage = (event) => {
        if (typeof event.data === 'string') {
          try {
            const parsed = JSON.parse(event.data) as DataChannelControlMessage;
            handleControlMessage(parsed);
          } catch {
            // Ignore malformed control payloads
          }
          return;
        }

        if (event.data instanceof ArrayBuffer) {
          handleBinaryChunk(event.data);
          return;
        }

        if (event.data instanceof Blob) {
          void event.data.arrayBuffer().then((buf) => handleBinaryChunk(buf));
        }
      };

      dc.onerror = () => {
        if (remotePeerIdRef.current) {
          cleanupPeerConnection('failed', 'Data channel error occurred');
          showBanner('error', 'Data channel encountered an error and closed.');
        }
      };

      dc.onclose = () => {
        if (remotePeerIdRef.current) {
          const prevPeer = remotePeerIdRef.current;
          cleanupPeerConnection('disconnected', 'Connection dropped during transfer');
          showBanner('warning', `Connection with ${prevPeer} closed.`);
        }
      };
    },
    [cleanupPeerConnection, clearTimers, handleBinaryChunk, handleControlMessage, showBanner]
  );

  const createPeerConnection = useCallback(
    (targetPeerId: string): RTCPeerConnection => {
      cleanupPeerConnection('connecting');

      const pc = new RTCPeerConnection(RTC_CONFIG);
      pcRef.current = pc;
      remotePeerIdRef.current = targetPeerId;
      setRemotePeerId(targetPeerId);
      setLastRemotePeerId(targetPeerId);

      // Guard against hanging handshakes (e.g., strict NAT/firewall)
      connectTimeoutRef.current = window.setTimeout(() => {
        if (pcRef.current === pc && dcRef.current?.readyState !== 'open') {
          cleanupPeerConnection('failed', 'Connection timed out');
          showBanner(
            'error',
            `Could not establish a direct connection to ${targetPeerId}. Both peers may be behind restrictive firewalls.`
          );
        }
      }, CONNECT_TIMEOUT_MS);

      pc.onicecandidate = (event) => {
        if (event.candidate && remotePeerIdRef.current) {
          sendSignal({
            type: 'ice-candidate',
            target: remotePeerIdRef.current,
            payload: event.candidate.toJSON(),
          });
        }
      };

      pc.oniceconnectionstatechange = () => {
        if (pcRef.current !== pc) return;
        const state = pc.iceConnectionState;

        if (state === 'connected' || state === 'completed') {
          if (iceGraceTimerRef.current !== null) {
            window.clearTimeout(iceGraceTimerRef.current);
            iceGraceTimerRef.current = null;
          }
          if (dcRef.current?.readyState === 'open') {
            setPeerStatus('connected');
          }
          return;
        }

        if (state === 'disconnected') {
          setPeerStatus('reconnecting');
          showBanner('warning', 'Connection unstable — attempting to recover...');
          if (iceGraceTimerRef.current === null) {
            iceGraceTimerRef.current = window.setTimeout(() => {
              if (
                pcRef.current === pc &&
                (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed')
              ) {
                const droppedPeer = remotePeerIdRef.current;
                cleanupPeerConnection('disconnected', 'Peer connection lost');
                showBanner(
                  'error',
                  `Lost connection to ${droppedPeer ?? 'remote peer'}. Click Reconnect to try again.`
                );
              }
            }, ICE_DISCONNECT_GRACE_MS);
          }
          return;
        }

        if (state === 'failed' || state === 'closed') {
          const droppedPeer = remotePeerIdRef.current;
          cleanupPeerConnection(state === 'failed' ? 'failed' : 'disconnected', 'Peer connection failed');
          showBanner(
            'error',
            `Connection to ${droppedPeer ?? 'remote peer'} dropped. You can reconnect when ready.`
          );
        }
      };

      pc.onconnectionstatechange = () => {
        if (pcRef.current !== pc) return;
        if (pc.connectionState === 'failed') {
          const droppedPeer = remotePeerIdRef.current;
          cleanupPeerConnection('failed', 'WebRTC connection failed');
          showBanner('error', `WebRTC connection to ${droppedPeer ?? 'remote peer'} failed.`);
        }
      };

      pc.ondatachannel = (event) => {
        setupDataChannel(event.channel);
      };

      return pc;
    },
    [cleanupPeerConnection, sendSignal, setupDataChannel, showBanner]
  );

  const flushIceCandidates = useCallback(async (pc: RTCPeerConnection) => {
    const queued = pendingIceCandidatesRef.current;
    pendingIceCandidatesRef.current = [];
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {
        // Ignore stale candidates
      }
    }
  }, []);

  const handleSignalingMessage = useCallback(
    async (raw: string) => {
      let msg: {
        type: string;
        peerId?: string;
        from?: string;
        payload?: unknown;
        message?: string;
        reason?: string;
      };
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }

      switch (msg.type) {
        case 'welcome': {
          if (msg.peerId) {
            setPeerId(msg.peerId);
          }
          break;
        }
        case 'pong':
          break;

        case 'offer': {
          if (!msg.from || !msg.payload) return;
          try {
            const pc = createPeerConnection(msg.from);
            await pc.setRemoteDescription(
              new RTCSessionDescription(msg.payload as RTCSessionDescriptionInit)
            );
            await flushIceCandidates(pc);
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            sendSignal({
              type: 'answer',
              target: msg.from,
              payload: answer,
            });
          } catch {
            cleanupPeerConnection('failed', 'Handshake failed');
            showBanner('error', `Failed to accept incoming connection from ${msg.from}.`);
          }
          break;
        }

        case 'answer': {
          if (!msg.from || !msg.payload) return;
          const pc = pcRef.current;
          if (!pc || remotePeerIdRef.current !== msg.from) return;
          try {
            await pc.setRemoteDescription(
              new RTCSessionDescription(msg.payload as RTCSessionDescriptionInit)
            );
            await flushIceCandidates(pc);
          } catch {
            cleanupPeerConnection('failed', 'Handshake failed');
            showBanner('error', `Handshake failed with ${msg.from}.`);
          }
          break;
        }

        case 'ice-candidate': {
          if (!msg.from || !msg.payload) return;
          const pc = pcRef.current;
          const candidate = msg.payload as RTCIceCandidateInit;
          if (pc && pc.remoteDescription && remotePeerIdRef.current === msg.from) {
            try {
              await pc.addIceCandidate(new RTCIceCandidate(candidate));
            } catch {
              // Ignore late/invalid ICE candidates
            }
          } else {
            pendingIceCandidatesRef.current.push(candidate);
          }
          break;
        }

        case 'peer-left': {
          if (msg.from && remotePeerIdRef.current === msg.from) {
            cleanupPeerConnection('disconnected', msg.reason || 'Remote peer disconnected');
            showBanner('warning', `${msg.from} disconnected.`);
          }
          break;
        }

        case 'error': {
          if (pcRef.current && dcRef.current?.readyState !== 'open') {
            cleanupPeerConnection('idle');
          }
          showBanner('error', msg.message || 'Signaling error occurred.');
          break;
        }
      }
    },
    [cleanupPeerConnection, createPeerConnection, flushIceCandidates, sendSignal, showBanner]
  );

  // Establish & auto-reconnect WebSocket signaling connection
  useEffect(() => {
    isUnmountedRef.current = false;

    const connectWebSocket = () => {
      if (isUnmountedRef.current) return;

      const url = activeSignalingUrl;
      setSignalingStatus(reconnectAttemptsRef.current > 0 ? 'reconnecting' : 'connecting');

      const ws = new WebSocket(url);
      wsRef.current = ws;

      ws.onopen = () => {
        reconnectAttemptsRef.current = 0;
        setSignalingStatus('connected');

        if (heartbeatTimerRef.current !== null) {
          window.clearInterval(heartbeatTimerRef.current);
        }
        heartbeatTimerRef.current = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping' }));
          }
        }, 20000);
      };

      ws.onmessage = (event) => {
        if (typeof event.data === 'string') {
          void handleSignalingMessage(event.data);
        }
      };

      ws.onclose = () => {
        if (heartbeatTimerRef.current !== null) {
          window.clearInterval(heartbeatTimerRef.current);
          heartbeatTimerRef.current = null;
        }

        if (isUnmountedRef.current) return;

        setSignalingStatus('reconnecting');
        const delay = Math.min(1000 * Math.pow(2, reconnectAttemptsRef.current), 10000);
        reconnectAttemptsRef.current += 1;

        reconnectTimerRef.current = window.setTimeout(() => {
          connectWebSocket();
        }, delay);
      };

      ws.onerror = () => {
        // onclose will trigger reconnection backoff
      };
    };

    connectWebSocket();

    const handleBeforeUnload = () => {
      if (remotePeerIdRef.current && wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(
          JSON.stringify({
            type: 'disconnect-peer',
            target: remotePeerIdRef.current,
          })
        );
      }
    };

    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      isUnmountedRef.current = true;
      window.removeEventListener('beforeunload', handleBeforeUnload);

      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
      }
      if (heartbeatTimerRef.current !== null) {
        window.clearInterval(heartbeatTimerRef.current);
      }

      cleanupPeerConnection('idle');

      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.close();
        wsRef.current = null;
      }

      // Revoke all generated object URLs
      createdUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
      createdUrlsRef.current = [];
    };
  }, [activeSignalingUrl, cleanupPeerConnection, handleSignalingMessage]);

  const connectToPeer = useCallback(
    async (rawTargetId: string) => {
      const targetId = rawTargetId.trim().toUpperCase();
      if (!targetId) {
        showBanner('warning', 'Please enter a valid Peer ID.');
        return;
      }
      if (targetId === peerId) {
        showBanner('warning', 'You cannot connect to your own Peer ID.');
        return;
      }
      if (wsRef.current?.readyState !== WebSocket.OPEN) {
        showBanner('error', 'Signaling server is not connected yet. Please wait a moment.');
        return;
      }

      dismissBanner();

      try {
        const pc = createPeerConnection(targetId);
        // Unordered + reliable (no maxRetransmits) eliminates SCTP head-of-line blocking on WAN/Wi-Fi
        const dc = pc.createDataChannel('file-transfer', { ordered: false });
        setupDataChannel(dc);

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);

        const sent = sendSignal({
          type: 'offer',
          target: targetId,
          payload: offer,
        });

        if (!sent) {
          cleanupPeerConnection('idle');
          showBanner('error', 'Failed to send connection offer. Signaling server disconnected.');
        }
      } catch {
        cleanupPeerConnection('failed');
        showBanner('error', `Failed to initiate connection to ${targetId}.`);
      }
    },
    [
      cleanupPeerConnection,
      createPeerConnection,
      dismissBanner,
      peerId,
      sendSignal,
      setupDataChannel,
      showBanner,
    ]
  );

  const disconnectPeer = useCallback(() => {
    const currentRemote = remotePeerIdRef.current;
    if (currentRemote) {
      sendSignal({
        type: 'disconnect-peer',
        target: currentRemote,
      });
    }
    cleanupPeerConnection('idle', 'Disconnected by user');
    showBanner('info', 'Disconnected from peer.');
  }, [cleanupPeerConnection, sendSignal, showBanner]);

  const reconnectLastPeer = useCallback(() => {
    if (lastRemotePeerId) {
      void connectToPeer(lastRemotePeerId);
    }
  }, [connectToPeer, lastRemotePeerId]);

  // Helper: read one slice via FileReader API
  const readSliceAsArrayBuffer = useCallback((slice: Blob): Promise<ArrayBuffer> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      activeFileReaderRef.current = reader;

      reader.onload = () => {
        activeFileReaderRef.current = null;
        if (reader.result instanceof ArrayBuffer) {
          resolve(reader.result);
        } else {
          reject(new Error('Unexpected FileReader result type'));
        }
      };

      reader.onerror = () => {
        activeFileReaderRef.current = null;
        reject(reader.error || new Error('Failed to read file chunk'));
      };

      reader.onabort = () => {
        activeFileReaderRef.current = null;
        reject(new Error('File read aborted'));
      };

      reader.readAsArrayBuffer(slice);
    });
  }, []);

  // Helper: wait for DataChannel buffer to drain without hanging if channel closes
  const waitForBufferDrain = useCallback((dc: RTCDataChannel): Promise<void> => {
    return new Promise((resolve, reject) => {
      if (dc.readyState !== 'open') {
        reject(new Error('DataChannel closed'));
        return;
      }
      if (dc.bufferedAmount <= BUFFERED_LOW_THRESHOLD) {
        resolve();
        return;
      }

      const cleanup = () => {
        dc.removeEventListener('bufferedamountlow', onLow);
        dc.removeEventListener('close', onClose);
        dc.removeEventListener('error', onClose);
      };

      const onLow = () => {
        cleanup();
        resolve();
      };

      const onClose = () => {
        cleanup();
        reject(new Error('DataChannel closed while draining buffer'));
      };

      dc.addEventListener('bufferedamountlow', onLow);
      dc.addEventListener('close', onClose);
      dc.addEventListener('error', onClose);
    });
  }, []);

  const processSendQueue = useCallback(async () => {
    if (isSendingRef.current) return;
    isSendingRef.current = true;

    while (sendQueueRef.current.length > 0) {
      const dc = dcRef.current;
      if (!dc || dc.readyState !== 'open') {
        abortActiveTransfers('Connection closed before transfer could start');
        break;
      }

      const next = sendQueueRef.current.shift()!;
      const { id, file } = next;
      activeOutgoingIdRef.current = id;
      cancelActiveSendRef.current = false;

      const sctpMax = pcRef.current?.sctp?.maxMessageSize;
      const maxPacketSize =
        sctpMax && sctpMax > CHUNK_HEADER_BYTES
          ? Math.min(TARGET_CHUNK_SIZE, sctpMax)
          : 64 * 1024;
      const payloadSize = maxPacketSize - CHUNK_HEADER_BYTES;

      const totalChunks = file.size > 0 ? Math.ceil(file.size / payloadSize) : 0;
      const startedAt = performance.now();
      let lastProgressUpdate = 0;

      updateTransfer(id, (item) => ({
        ...item,
        status: 'transferring',
        startedAt: Date.now(),
      }));

      try {
        // Send file metadata and wait for receiver ack so unordered chunks map cleanly to preallocated slots
        const ackPromise = new Promise<void>((resolve, reject) => {
          metaAckWaiterRef.current = { id, resolve, reject };
        });

        const metaMsg: DataChannelControlMessage = {
          type: 'file-meta',
          id,
          name: file.name,
          size: file.size,
          mimeType: file.type || 'application/octet-stream',
          totalChunks,
        };
        dc.send(JSON.stringify(metaMsg));
        await ackPromise;

        // Reusable packet buffer avoids per-chunk allocations during streaming
        const packetBuf = new ArrayBuffer(maxPacketSize);
        const packetView = new Uint8Array(packetBuf);
        const packetHeader = new DataView(packetBuf, 0, CHUNK_HEADER_BYTES);

        // Align FileReader block reads to an exact multiple of payloadSize for zero cross-block stitching
        const alignedBlockSize = Math.max(
          payloadSize,
          Math.floor(READ_BLOCK_SIZE / payloadSize) * payloadSize
        );

        let readOffset = 0;
        let sentOffset = 0;
        let chunkIndex = 0;

        // Double-buffered prefetch: start reading first block immediately
        let nextBlockPromise: Promise<ArrayBuffer> | null =
          readOffset < file.size
            ? readSliceAsArrayBuffer(file.slice(readOffset, readOffset + alignedBlockSize))
            : null;
        readOffset += alignedBlockSize;

        while (nextBlockPromise !== null) {
          if (cancelActiveSendRef.current) {
            throw new Error('CANCELLED');
          }
          if (dc.readyState !== 'open') {
            throw new Error('CONNECTION_LOST');
          }

          const blockBuffer = await nextBlockPromise;

          // Prefetch the next block from disk while we stream the current block over WebRTC
          if (readOffset < file.size && !cancelActiveSendRef.current) {
            nextBlockPromise = readSliceAsArrayBuffer(
              file.slice(readOffset, readOffset + alignedBlockSize)
            );
            readOffset += alignedBlockSize;
          } else {
            nextBlockPromise = null;
          }

          const blockBytes = new Uint8Array(blockBuffer);
          let blockOffset = 0;

          while (blockOffset < blockBytes.byteLength) {
            if (cancelActiveSendRef.current) {
              throw new Error('CANCELLED');
            }
            if (dc.readyState !== 'open') {
              throw new Error('CONNECTION_LOST');
            }

            if (dc.bufferedAmount > MAX_BUFFERED_AMOUNT) {
              await waitForBufferDrain(dc);
            }

            if (cancelActiveSendRef.current) {
              throw new Error('CANCELLED');
            }
            if (dc.readyState !== 'open') {
              throw new Error('CONNECTION_LOST');
            }

            const end = Math.min(blockOffset + payloadSize, blockBytes.byteLength);
            const sliceLen = end - blockOffset;

            packetHeader.setUint32(0, chunkIndex, true);
            packetView.set(blockBytes.subarray(blockOffset, end), CHUNK_HEADER_BYTES);
            dc.send(packetView.subarray(0, CHUNK_HEADER_BYTES + sliceLen));

            chunkIndex += 1;
            blockOffset = end;
            sentOffset += sliceLen;

            const now = performance.now();
            if (now - lastProgressUpdate >= PROGRESS_THROTTLE_MS || sentOffset >= file.size) {
              lastProgressUpdate = now;
              const elapsedSec = Math.max((now - startedAt) / 1000, 0.001);
              const speed = sentOffset / elapsedSec;
              const progress =
                file.size > 0 ? Math.min(100, Math.round((sentOffset / file.size) * 100)) : 100;

              const currentOffset = sentOffset;
              updateTransfer(id, (item) => ({
                ...item,
                transferredBytes: currentOffset,
                progress,
                speedBytesPerSec: speed,
              }));
            }
          }
        }

        // Notify receiver that all chunks have been sent
        const completeMsg: DataChannelControlMessage = {
          type: 'file-complete',
          id,
        };
        dc.send(JSON.stringify(completeMsg));

        const elapsedSec = Math.max((performance.now() - startedAt) / 1000, 0.001);
        updateTransfer(id, (item) => ({
          ...item,
          status: 'completed',
          transferredBytes: file.size,
          progress: 100,
          speedBytesPerSec: file.size / elapsedSec,
          completedAt: Date.now(),
        }));
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Transfer error';

        if (message === 'CANCELLED') {
          if (dc.readyState === 'open') {
            const cancelMsg: DataChannelControlMessage = {
              type: 'file-cancel',
              id,
              reason: 'Cancelled by sender',
            };
            try {
              dc.send(JSON.stringify(cancelMsg));
            } catch {
              // Ignore
            }
          }
          updateTransfer(id, (item) => ({
            ...item,
            status: 'cancelled',
            speedBytesPerSec: 0,
            errorMessage: 'Cancelled',
          }));
        } else if (message === 'CONNECTION_LOST' || dc.readyState !== 'open') {
          updateTransfer(id, (item) => ({
            ...item,
            status: 'interrupted',
            speedBytesPerSec: 0,
            errorMessage: 'Connection dropped mid-transfer',
          }));
          break;
        } else {
          updateTransfer(id, (item) => ({
            ...item,
            status: 'error',
            speedBytesPerSec: 0,
            errorMessage: message,
          }));
        }
      } finally {
        if (metaAckWaiterRef.current && metaAckWaiterRef.current.id === id) {
          metaAckWaiterRef.current = null;
        }
        activeOutgoingIdRef.current = null;
        cancelActiveSendRef.current = false;
      }
    }

    isSendingRef.current = false;
  }, [abortActiveTransfers, readSliceAsArrayBuffer, updateTransfer, waitForBufferDrain]);

  const sendFiles = useCallback(
    (files: FileList | File[]) => {
      const fileArray = Array.from(files);
      if (fileArray.length === 0) return;

      if (dcRef.current?.readyState !== 'open') {
        showBanner('warning', 'Connect to a peer before sending files.');
        return;
      }

      const newItems: FileTransferItem[] = [];
      for (const file of fileArray) {
        const id = createTransferId();
        sendQueueRef.current.push({ id, file });
        newItems.push({
          id,
          name: file.name,
          size: file.size,
          mimeType: file.type || 'application/octet-stream',
          direction: 'sending',
          status: 'queued',
          transferredBytes: 0,
          progress: 0,
          speedBytesPerSec: 0,
          startedAt: Date.now(),
        });
      }

      setTransfers((prev) => [...newItems.reverse(), ...prev]);
      void processSendQueue();
    },
    [processSendQueue, showBanner]
  );

  const cancelTransfer = useCallback(
    (id: string) => {
      if (activeOutgoingIdRef.current === id) {
        cancelActiveSendRef.current = true;
        if (metaAckWaiterRef.current && metaAckWaiterRef.current.id === id) {
          metaAckWaiterRef.current.reject(new Error('CANCELLED'));
          metaAckWaiterRef.current = null;
        }
        if (activeFileReaderRef.current) {
          try {
            activeFileReaderRef.current.abort();
          } catch {
            // Ignore
          }
        }
        return;
      }

      const queueIndex = sendQueueRef.current.findIndex((item) => item.id === id);
      if (queueIndex !== -1) {
        sendQueueRef.current.splice(queueIndex, 1);
        updateTransfer(id, (item) => ({
          ...item,
          status: 'cancelled',
          speedBytesPerSec: 0,
          errorMessage: 'Cancelled before sending',
        }));
      }
    },
    [updateTransfer]
  );

  const clearCompletedTransfers = useCallback(() => {
    setTransfers((prev) => {
      const remaining: FileTransferItem[] = [];
      for (const item of prev) {
        if (item.status === 'transferring' || item.status === 'queued') {
          remaining.push(item);
        } else if (item.downloadUrl) {
          URL.revokeObjectURL(item.downloadUrl);
          createdUrlsRef.current = createdUrlsRef.current.filter((u) => u !== item.downloadUrl);
        }
      }
      return remaining;
    });
  }, []);

  return {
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
  };
}
