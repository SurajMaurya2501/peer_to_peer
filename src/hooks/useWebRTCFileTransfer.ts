import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DataChannelControlMessage,
  FileTransferItem,
  NotificationBanner,
  PeerConnectionStatus,
  RelayControlMessage,
  SignalingStatus,
  TransportMode,
} from '../types/p2p';
import { createTransferId, triggerFileDownload } from '../utils/format';

const CHUNK_HEADER_BYTES = 4; // Uint32 chunk index (little-endian)
const PEER_ID_BYTES = 9; // Peer IDs are always "XXXX-XXXX"
const RELAY_PREFIX_BYTES = PEER_ID_BYTES; // Relay frames: [peer ID][chunk index][payload]
const TARGET_CHUNK_SIZE = 256 * 1024; // Max packet size (auto-capped by SCTP on direct links)
const FALLBACK_PACKET_SIZE = 64 * 1024;
const READ_BLOCK_SIZE = 4 * 1024 * 1024; // FileReader block size (double-buffered)
const MAX_BUFFERED_AMOUNT = 8 * 1024 * 1024; // Direct DataChannel high-water mark
const BUFFERED_LOW_THRESHOLD = 4 * 1024 * 1024; // Direct DataChannel low-water mark
const RELAY_WINDOW_CHUNKS = 32; // Max unacknowledged chunks in flight via relay (~8 MB)
const RELAY_ACK_EVERY = 8; // Receiver acknowledges every N relayed chunks
const ACK_TIMEOUT_MS = 15000;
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

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getSignalingUrl(): string {
  const customUrl = import.meta.env.VITE_SIGNALING_URL as string | undefined;
  if (customUrl && customUrl.trim().length > 0) {
    return customUrl.trim();
  }
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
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

interface QueuedOutgoingFile {
  id: string;
  file: File;
}

interface PendingWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
}

interface CapacityWaiter extends PendingWaiter {
  timer: number;
}

interface AckWaiter extends PendingWaiter {
  id: string;
}

interface RelayCredit {
  id: string;
  sent: number;
  acked: number;
}

export function useWebRTCFileTransfer() {
  const [peerId, setPeerId] = useState<string>('');
  const [remotePeerId, setRemotePeerId] = useState<string | null>(null);
  const [lastRemotePeerId, setLastRemotePeerId] = useState<string | null>(null);
  const [signalingStatus, setSignalingStatus] = useState<SignalingStatus>('connecting');
  const [peerStatus, setPeerStatus] = useState<PeerConnectionStatus>('idle');
  const [transport, setTransport] = useState<TransportMode>('direct');
  const [transfers, setTransfers] = useState<FileTransferItem[]>([]);
  const [banner, setBanner] = useState<NotificationBanner | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const remotePeerIdRef = useRef<string | null>(null);
  const relayPeerRef = useRef<string | null>(null); // Non-null when files flow through the signaling server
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
  const metaAckWaiterRef = useRef<AckWaiter | null>(null);
  const relayCreditRef = useRef<RelayCredit>({ id: '', sent: 0, acked: 0 });
  const relayCapacityWaiterRef = useRef<CapacityWaiter | null>(null);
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

  const settleRelayWaiter = useCallback((error?: Error) => {
    const waiter = relayCapacityWaiterRef.current;
    if (!waiter) return;
    relayCapacityWaiterRef.current = null;
    window.clearTimeout(waiter.timer);
    if (error) {
      waiter.reject(error);
    } else {
      waiter.resolve();
    }
  }, []);

  const abortActiveTransfers = useCallback(
    (reason: string) => {
      cancelActiveSendRef.current = true;
      settleRelayWaiter(new Error('CONNECTION_LOST'));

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
    },
    [settleRelayWaiter]
  );

  /** Tears down the RTCPeerConnection / DataChannel only (keeps the remote peer identity). */
  const closePeerTransport = useCallback(() => {
    clearTimers();

    const dc = dcRef.current;
    if (dc) {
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

    const pc = pcRef.current;
    if (pc) {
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
  }, [clearTimers]);

  const cleanupPeerConnection = useCallback(
    (nextStatus: PeerConnectionStatus, dropReason?: string) => {
      if (dropReason) {
        abortActiveTransfers(dropReason);
      }

      closePeerTransport();
      relayPeerRef.current = null;
      remotePeerIdRef.current = null;
      setRemotePeerId(null);
      setTransport('direct');
      setPeerStatus(nextStatus);
    },
    [abortActiveTransfers, closePeerTransport]
  );

  const sendSignal = useCallback((payload: Record<string, unknown>): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    ws.send(JSON.stringify(payload));
    return true;
  }, []);

  /** Sends a control message over the DataChannel, or via the signaling relay when in relay mode. */
  const sendControlToPeer = useCallback(
    (msg: DataChannelControlMessage): boolean => {
      const relayPeer = relayPeerRef.current;
      if (relayPeer) {
        return sendSignal({ type: 'relay-control', target: relayPeer, payload: msg });
      }
      const dc = dcRef.current;
      if (dc && dc.readyState === 'open') {
        dc.send(JSON.stringify(msg));
        return true;
      }
      return false;
    },
    [sendSignal]
  );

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

        // Acknowledge metadata so the sender starts streaming chunks
        sendControlToPeer({ type: 'file-meta-ack', id: msg.id });

        // Empty file completes immediately
        if (msg.totalChunks === 0) {
          finalizeIncomingTransfer(incoming);
        }
        return;
      }

      if (msg.type === 'file-meta-ack') {
        const waiter = metaAckWaiterRef.current;
        if (waiter && waiter.id === msg.id) {
          metaAckWaiterRef.current = null;
          waiter.resolve();
        }
        return;
      }

      if (msg.type === 'file-ack') {
        const credit = relayCreditRef.current;
        if (credit.id !== msg.id) return;
        credit.acked = Math.max(credit.acked, msg.received);
        if (credit.sent - credit.acked < RELAY_WINDOW_CHUNKS) {
          settleRelayWaiter();
        }
        return;
      }

      if (msg.type === 'file-complete') {
        const current = incomingRef.current;
        if (!current || current.id !== msg.id) return;
        // With unordered delivery, the final chunk may still be in transit; it finalizes then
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
    [finalizeIncomingTransfer, sendControlToPeer, settleRelayWaiter, updateTransfer]
  );

  /** Handles a chunk packet: [4-byte index][payload], starting at `offset`. */
  const handleBinaryChunk = useCallback(
    (packet: ArrayBuffer, offset = 0) => {
      const current = incomingRef.current;
      if (!current || packet.byteLength < offset + CHUNK_HEADER_BYTES) return;

      const chunkIndex = new DataView(packet, offset, CHUNK_HEADER_BYTES).getUint32(0, true);
      if (chunkIndex >= current.totalChunks || current.chunks[chunkIndex] !== undefined) {
        return;
      }

      const payload = new Uint8Array(packet, offset + CHUNK_HEADER_BYTES);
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

  /** Handles a relayed frame: [sender peer ID][chunk index][payload] (rewritten by the server). */
  const handleRelayFrame = useCallback(
    (frame: ArrayBuffer) => {
      if (frame.byteLength < RELAY_PREFIX_BYTES + CHUNK_HEADER_BYTES) return;

      const from = textDecoder.decode(new Uint8Array(frame, 0, PEER_ID_BYTES));
      if (from !== relayPeerRef.current) return;

      const current = incomingRef.current;
      if (!current) return;

      handleBinaryChunk(frame, RELAY_PREFIX_BYTES);

      const latest = incomingRef.current;
      if (latest && latest.id === current.id && latest.receivedChunks % RELAY_ACK_EVERY === 0) {
        sendControlToPeer({ type: 'file-ack', id: current.id, received: latest.receivedChunks });
      }
    },
    [handleBinaryChunk, sendControlToPeer]
  );

  /** Switches the session to relaying file data through the signaling server. */
  const enterRelayMode = useCallback(
    (peer: string) => {
      if (relayPeerRef.current === peer) return;

      if (wsRef.current?.readyState !== WebSocket.OPEN) {
        cleanupPeerConnection('failed');
        showBanner('error', `Could not reach ${peer}: the signaling server is offline.`);
        return;
      }

      closePeerTransport();
      relayPeerRef.current = peer;
      remotePeerIdRef.current = peer;
      setRemotePeerId(peer);
      setLastRemotePeerId(peer);
      setTransport('relay');
      setPeerStatus('connected');

      // Tell the other side to switch too
      sendSignal({ type: 'relay-control', target: peer, payload: { type: 'relay-hello' } });

      showBanner(
        'warning',
        'Direct connection was blocked by the network. Files are relayed through the signaling server, so transfers will be slower.'
      );
    },
    [cleanupPeerConnection, closePeerTransport, sendSignal, showBanner]
  );

  const handleRelayControl = useCallback(
    (from: string, payload: RelayControlMessage) => {
      if (payload.type === 'relay-hello') {
        const directOpen = dcRef.current?.readyState === 'open' && remotePeerIdRef.current === from;
        if (!directOpen) {
          enterRelayMode(from);
        }
        return;
      }

      if (relayPeerRef.current !== from) return;
      handleControlMessage(payload);
    },
    [enterRelayMode, handleControlMessage]
  );

  const setupDataChannel = useCallback(
    (dc: RTCDataChannel) => {
      dc.binaryType = 'arraybuffer';
      dc.bufferedAmountLowThreshold = BUFFERED_LOW_THRESHOLD;
      dcRef.current = dc;

      dc.onopen = () => {
        clearTimers();
        setTransport('direct');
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

      // If the direct link isn't established in time (e.g. firewall/NAT), fall back to the signaling relay
      connectTimeoutRef.current = window.setTimeout(() => {
        if (pcRef.current === pc && dcRef.current?.readyState !== 'open') {
          enterRelayMode(targetPeerId);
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

        if (state === 'failed') {
          // No direct path could be found (NAT/firewall): relay through the signaling server instead
          enterRelayMode(targetPeerId);
          return;
        }

        if (state === 'closed') {
          const droppedPeer = remotePeerIdRef.current;
          cleanupPeerConnection('disconnected', 'Peer connection closed');
          showBanner('error', `Connection to ${droppedPeer ?? 'remote peer'} closed.`);
        }
      };

      pc.onconnectionstatechange = () => {
        if (pcRef.current !== pc) return;
        if (pc.connectionState === 'failed') {
          enterRelayMode(targetPeerId);
        }
      };

      pc.ondatachannel = (event) => {
        setupDataChannel(event.channel);
      };

      return pc;
    },
    [cleanupPeerConnection, enterRelayMode, sendSignal, setupDataChannel, showBanner]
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
        target?: string;
        code?: string;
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

        case 'relay-control': {
          if (!msg.from || !msg.payload) return;
          handleRelayControl(msg.from, msg.payload as RelayControlMessage);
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
          if (msg.code === 'PEER_NOT_FOUND' && msg.target && msg.target === relayPeerRef.current) {
            cleanupPeerConnection('disconnected', 'Peer went offline');
            showBanner('warning', `${msg.target} is offline.`);
            break;
          }
          if (pcRef.current && dcRef.current?.readyState !== 'open') {
            cleanupPeerConnection('idle');
          }
          showBanner('error', msg.message || 'Signaling error occurred.');
          break;
        }
      }
    },
    [
      cleanupPeerConnection,
      createPeerConnection,
      flushIceCandidates,
      handleRelayControl,
      sendSignal,
      showBanner,
    ]
  );

  // Establish & auto-reconnect WebSocket signaling connection
  useEffect(() => {
    isUnmountedRef.current = false;

    const connectWebSocket = () => {
      if (isUnmountedRef.current) return;

      const url = getSignalingUrl();
      setSignalingStatus(reconnectAttemptsRef.current > 0 ? 'reconnecting' : 'connecting');

      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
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
          return;
        }
        if (event.data instanceof ArrayBuffer) {
          handleRelayFrame(event.data);
        }
      };

      ws.onclose = () => {
        if (heartbeatTimerRef.current !== null) {
          window.clearInterval(heartbeatTimerRef.current);
          heartbeatTimerRef.current = null;
        }

        if (isUnmountedRef.current) return;

        // Relay traffic runs over this socket, so it's gone too
        if (relayPeerRef.current) {
          const lostPeer = relayPeerRef.current;
          cleanupPeerConnection('disconnected', 'Signaling connection lost');
          showBanner('error', `Lost the relay connection to ${lostPeer}. Reconnect when ready.`);
        }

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
  }, [cleanupPeerConnection, handleRelayFrame, handleSignalingMessage, showBanner]);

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
        // Unordered + reliable: a lost packet doesn't stall the chunks behind it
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

  // Helper: read one block via FileReader API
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

  // Helper: wait until the relay has room in its acknowledgement window
  const waitForRelayCapacity = useCallback((): Promise<void> => {
    const credit = relayCreditRef.current;
    if (credit.sent - credit.acked < RELAY_WINDOW_CHUNKS) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(
        () => settleRelayWaiter(new Error('CONNECTION_LOST')),
        ACK_TIMEOUT_MS
      );
      relayCapacityWaiterRef.current = { resolve, reject, timer };
    });
  }, [settleRelayWaiter]);

  const processSendQueue = useCallback(async () => {
    if (isSendingRef.current) return;
    isSendingRef.current = true;

    while (sendQueueRef.current.length > 0) {
      const relayPeer = relayPeerRef.current;
      const dc = relayPeer ? null : dcRef.current;
      const transportReady = () =>
        relayPeer
          ? wsRef.current?.readyState === WebSocket.OPEN
          : dcRef.current?.readyState === 'open';

      if (!transportReady()) {
        abortActiveTransfers('Connection closed before transfer could start');
        break;
      }

      const next = sendQueueRef.current.shift()!;
      const { id, file } = next;
      activeOutgoingIdRef.current = id;
      cancelActiveSendRef.current = false;

      // Relay packets carry the target peer ID in front of each chunk
      const prefix = relayPeer ? RELAY_PREFIX_BYTES : 0;
      const sctpMax = dc ? pcRef.current?.sctp?.maxMessageSize : undefined;
      const maxPacketSize = relayPeer
        ? TARGET_CHUNK_SIZE
        : sctpMax && sctpMax > CHUNK_HEADER_BYTES
          ? Math.min(TARGET_CHUNK_SIZE, sctpMax)
          : FALLBACK_PACKET_SIZE;
      const payloadSize = maxPacketSize - CHUNK_HEADER_BYTES;

      const totalChunks = file.size > 0 ? Math.ceil(file.size / payloadSize) : 0;
      // Block size is a multiple of payloadSize so every chunk except the last is full-sized
      const alignedBlockSize = Math.max(
        payloadSize,
        Math.floor(READ_BLOCK_SIZE / payloadSize) * payloadSize
      );
      const startedAt = performance.now();
      let lastProgressUpdate = 0;

      relayCreditRef.current = { id, sent: 0, acked: 0 };

      updateTransfer(id, (item) => ({
        ...item,
        status: 'transferring',
        startedAt: Date.now(),
      }));

      try {
        // Send metadata and wait for the receiver's acknowledgement before streaming chunks
        const ackPromise = new Promise<void>((resolve, reject) => {
          const timer = window.setTimeout(() => {
            metaAckWaiterRef.current = null;
            reject(new Error('Receiver did not respond to the transfer request'));
          }, ACK_TIMEOUT_MS);
          metaAckWaiterRef.current = {
            id,
            resolve: () => {
              window.clearTimeout(timer);
              resolve();
            },
            reject: (err) => {
              window.clearTimeout(timer);
              reject(err);
            },
          };
        });
        ackPromise.catch(() => undefined); // Handled below; avoids unhandled-rejection noise on early exit

        const metaSent = sendControlToPeer({
          type: 'file-meta',
          id,
          name: file.name,
          size: file.size,
          mimeType: file.type || 'application/octet-stream',
          totalChunks,
        });
        if (!metaSent) throw new Error('CONNECTION_LOST');
        await ackPromise;

        const packetBuf = new ArrayBuffer(prefix + maxPacketSize);
        const packetView = new Uint8Array(packetBuf);
        const packetDv = new DataView(packetBuf);
        if (relayPeer) {
          packetView.set(textEncoder.encode(relayPeer).subarray(0, PEER_ID_BYTES), 0);
        }

        const startRead = (offset: number): Promise<ArrayBuffer> => {
          const pending = readSliceAsArrayBuffer(
            file.slice(offset, offset + alignedBlockSize)
          );
          pending.catch(() => undefined);
          return pending;
        };

        // Double-buffered: read the next FileReader block while the current one is being sent
        let readOffset = alignedBlockSize;
        let nextBlock: Promise<ArrayBuffer> | null = file.size > 0 ? startRead(0) : null;
        let sentBytes = 0;
        let chunkIndex = 0;

        while (nextBlock !== null) {
          if (cancelActiveSendRef.current) throw new Error('CANCELLED');
          const blockBuffer = await nextBlock;
          if (cancelActiveSendRef.current) throw new Error('CANCELLED');

          nextBlock = readOffset < file.size ? startRead(readOffset) : null;
          readOffset += alignedBlockSize;

          const blockBytes = new Uint8Array(blockBuffer);
          let blockOffset = 0;

          while (blockOffset < blockBytes.byteLength) {
            if (cancelActiveSendRef.current) throw new Error('CANCELLED');
            if (!transportReady()) throw new Error('CONNECTION_LOST');

            if (dc && dc.bufferedAmount > MAX_BUFFERED_AMOUNT) {
              await waitForBufferDrain(dc);
            }
            if (relayPeer) {
              await waitForRelayCapacity();
            }

            if (cancelActiveSendRef.current) throw new Error('CANCELLED');
            if (!transportReady()) throw new Error('CONNECTION_LOST');

            const end = Math.min(blockOffset + payloadSize, blockBytes.byteLength);
            const sliceLen = end - blockOffset;

            packetDv.setUint32(prefix, chunkIndex, true);
            packetView.set(blockBytes.subarray(blockOffset, end), prefix + CHUNK_HEADER_BYTES);
            const frame = packetView.subarray(0, prefix + CHUNK_HEADER_BYTES + sliceLen);

            if (relayPeer) {
              const ws = wsRef.current;
              if (!ws) throw new Error('CONNECTION_LOST');
              ws.send(frame);
              relayCreditRef.current.sent += 1;
            } else if (dc) {
              dc.send(frame);
            } else {
              throw new Error('CONNECTION_LOST');
            }

            chunkIndex += 1;
            blockOffset = end;
            sentBytes += sliceLen;

            const now = performance.now();
            if (now - lastProgressUpdate >= PROGRESS_THROTTLE_MS || sentBytes >= file.size) {
              lastProgressUpdate = now;
              const elapsedSec = Math.max((now - startedAt) / 1000, 0.001);
              const speed = sentBytes / elapsedSec;
              const progress =
                file.size > 0 ? Math.min(100, Math.round((sentBytes / file.size) * 100)) : 100;

              const currentOffset = sentBytes;
              updateTransfer(id, (item) => ({
                ...item,
                transferredBytes: currentOffset,
                progress,
                speedBytesPerSec: speed,
              }));
            }
          }
        }

        if (!sendControlToPeer({ type: 'file-complete', id })) {
          throw new Error('CONNECTION_LOST');
        }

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
          sendControlToPeer({ type: 'file-cancel', id, reason: 'Cancelled by sender' });
          updateTransfer(id, (item) => ({
            ...item,
            status: 'cancelled',
            speedBytesPerSec: 0,
            errorMessage: 'Cancelled',
          }));
        } else if (message === 'CONNECTION_LOST' || !transportReady()) {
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
        if (metaAckWaiterRef.current?.id === id) {
          metaAckWaiterRef.current = null;
        }
        settleRelayWaiter(new Error('CANCELLED'));
        relayCreditRef.current = { id: '', sent: 0, acked: 0 };
        activeOutgoingIdRef.current = null;
        cancelActiveSendRef.current = false;
      }
    }

    isSendingRef.current = false;
  }, [
    abortActiveTransfers,
    readSliceAsArrayBuffer,
    sendControlToPeer,
    settleRelayWaiter,
    updateTransfer,
    waitForBufferDrain,
    waitForRelayCapacity,
  ]);

  const sendFiles = useCallback(
    (files: FileList | File[]) => {
      const fileArray = Array.from(files);
      if (fileArray.length === 0) return;

      const ready = relayPeerRef.current
        ? wsRef.current?.readyState === WebSocket.OPEN
        : dcRef.current?.readyState === 'open';
      if (!ready) {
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
        settleRelayWaiter(new Error('CANCELLED'));
        if (metaAckWaiterRef.current?.id === id) {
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
    [settleRelayWaiter, updateTransfer]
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
    signalingStatus,
    peerStatus,
    transport,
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
