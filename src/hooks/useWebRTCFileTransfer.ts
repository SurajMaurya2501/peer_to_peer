import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DataChannelControlMessage,
  FileTransferItem,
  NotificationBanner,
  PeerConnectionStatus,
  SignalingStatus,
} from '../types/p2p';
import { createTransferId, triggerFileDownload } from '../utils/format';

const DEFAULT_CHUNK_SIZE = 64 * 1024; // 64 KB DataChannel chunks (capped by SCTP maxMessageSize)
const READ_BLOCK_SIZE = 2 * 1024 * 1024; // Read 2 MB blocks via FileReader to minimize async overhead
const MAX_BUFFERED_AMOUNT = 4 * 1024 * 1024; // 4 MB high-water mark to keep WAN links saturated
const BUFFERED_LOW_THRESHOLD = 1 * 1024 * 1024; // 1 MB low-water mark to avoid pipeline stalls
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

function getSignalingUrl(): string {
  const customUrl = import.meta.env.VITE_SIGNALING_URL as string | undefined;
  if (customUrl && customUrl.trim().length > 0) {
    return customUrl.trim();
  }
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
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
  chunks: ArrayBuffer[];
  receivedBytes: number;
  startedAt: number;
  lastProgressUpdate: number;
}

export function useWebRTCFileTransfer() {
  const [peerId, setPeerId] = useState<string>('');
  const [remotePeerId, setRemotePeerId] = useState<string | null>(null);
  const [lastRemotePeerId, setLastRemotePeerId] = useState<string | null>(null);
  const [signalingStatus, setSignalingStatus] = useState<SignalingStatus>('connecting');
  const [peerStatus, setPeerStatus] = useState<PeerConnectionStatus>('idle');
  const [transfers, setTransfers] = useState<FileTransferItem[]>([]);
  const [banner, setBanner] = useState<NotificationBanner | null>(null);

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

  const handleControlMessage = useCallback(
    (msg: DataChannelControlMessage) => {
      if (msg.type === 'file-meta') {
        incomingRef.current = {
          id: msg.id,
          name: msg.name,
          size: msg.size,
          mimeType: msg.mimeType || 'application/octet-stream',
          chunks: [],
          receivedBytes: 0,
          startedAt: performance.now(),
          lastProgressUpdate: 0,
        };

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
        return;
      }

      if (msg.type === 'file-complete') {
        const current = incomingRef.current;
        if (!current || current.id !== msg.id) return;

        const blob = new Blob(current.chunks, {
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

        incomingRef.current = null;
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
    [updateTransfer]
  );

  const handleBinaryChunk = useCallback(
    (chunk: ArrayBuffer) => {
      const current = incomingRef.current;
      if (!current) return;

      current.chunks.push(chunk);
      current.receivedBytes += chunk.byteLength;

      const now = performance.now();
      if (
        now - current.lastProgressUpdate >= PROGRESS_THROTTLE_MS ||
        current.receivedBytes >= current.size
      ) {
        current.lastProgressUpdate = now;
        const elapsedSec = Math.max((now - current.startedAt) / 1000, 0.001);
        const speed = current.receivedBytes / elapsedSec;
        const progress =
          current.size > 0
            ? Math.min(100, Math.round((current.receivedBytes / current.size) * 100))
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
    [updateTransfer]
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

      const url = getSignalingUrl();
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
  }, [cleanupPeerConnection, handleSignalingMessage]);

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
        const dc = pc.createDataChannel('file-transfer', { ordered: true });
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
      const chunkSize =
        sctpMax && sctpMax > 0 ? Math.min(DEFAULT_CHUNK_SIZE, sctpMax) : 16 * 1024;

      const totalChunks = Math.ceil(file.size / chunkSize);
      const startedAt = performance.now();
      let lastProgressUpdate = 0;

      updateTransfer(id, (item) => ({
        ...item,
        status: 'transferring',
        startedAt: Date.now(),
      }));

      try {
        // Send file metadata control message first
        const metaMsg: DataChannelControlMessage = {
          type: 'file-meta',
          id,
          name: file.name,
          size: file.size,
          mimeType: file.type || 'application/octet-stream',
          totalChunks,
        };
        dc.send(JSON.stringify(metaMsg));

        let offset = 0;
        while (offset < file.size) {
          if (cancelActiveSendRef.current) {
            throw new Error('CANCELLED');
          }
          if (dc.readyState !== 'open') {
            throw new Error('CONNECTION_LOST');
          }

          // Read a larger block with FileReader, then slice into DataChannel chunks in memory
          const blockSlice = file.slice(offset, offset + READ_BLOCK_SIZE);
          const blockBuffer = await readSliceAsArrayBuffer(blockSlice);

          let blockOffset = 0;
          while (blockOffset < blockBuffer.byteLength) {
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

            const end = Math.min(blockOffset + chunkSize, blockBuffer.byteLength);
            const chunk = new Uint8Array(blockBuffer, blockOffset, end - blockOffset);
            dc.send(chunk);

            blockOffset = end;
            offset += chunk.byteLength;

            const now = performance.now();
            if (now - lastProgressUpdate >= PROGRESS_THROTTLE_MS || offset >= file.size) {
              lastProgressUpdate = now;
              const elapsedSec = Math.max((now - startedAt) / 1000, 0.001);
              const speed = offset / elapsedSec;
              const progress =
                file.size > 0 ? Math.min(100, Math.round((offset / file.size) * 100)) : 100;

              const currentOffset = offset;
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
