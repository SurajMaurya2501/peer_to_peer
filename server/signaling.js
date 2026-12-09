import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import crypto from 'node:crypto';

const PORT = Number(process.env.SIGNALING_PORT || process.env.PORT || 8080);

// Human-friendly alphabet (no 0/O/1/I/L ambiguity)
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function generatePeerId() {
  const bytes = crypto.randomBytes(8);
  let part1 = '';
  let part2 = '';
  for (let i = 0; i < 4; i++) {
    part1 += ALPHABET[bytes[i] % ALPHABET.length];
    part2 += ALPHABET[bytes[i + 4] % ALPHABET.length];
  }
  return `${part1}-${part2}`;
}

/** @type {Map<string, WebSocket & { peerId?: string; pairedWith?: string | null; isAlive?: boolean }>} */
const peers = new Map();

function sendJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

// Relay frame layout: [9-byte peer ID][4-byte chunk index][payload]
// Sender writes the target peer ID; server rewrites it to the sender's ID before forwarding.
const PEER_ID_BYTES = 9;
const RELAY_MIN_FRAME_BYTES = PEER_ID_BYTES + 4;

function forwardRelayFrame(ws, raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (buf.length < RELAY_MIN_FRAME_BYTES) return;

  const targetId = buf.toString('ascii', 0, PEER_ID_BYTES);
  const targetWs = peers.get(targetId);
  if (!targetWs || targetWs.readyState !== WebSocket.OPEN) {
    sendJson(ws, {
      type: 'error',
      code: 'PEER_NOT_FOUND',
      target: targetId,
      message: `Peer "${targetId}" was not found or is offline.`,
    });
    return;
  }

  buf.write(ws.peerId, 0, PEER_ID_BYTES, 'ascii');
  targetWs.send(buf, { binary: true });
}

function createUniquePeerId() {
  let id = generatePeerId();
  while (peers.has(id)) {
    id = generatePeerId();
  }
  return id;
}

const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', peers: peers.size }));
    return;
  }
  res.writeHead(404);
  res.end('Not Found');
});

const wss = new WebSocketServer({ server });

server.listen(PORT, () => {
  console.log(`[Signaling] HTTP + WebSocket server listening on port ${PORT}`);
});

wss.on('connection', (ws) => {
  const peerId = createUniquePeerId();
  ws.peerId = peerId;
  ws.pairedWith = null;
  ws.isAlive = true;

  peers.set(peerId, ws);
  console.log(`[Signaling] Peer connected: ${peerId} (total: ${peers.size})`);

  sendJson(ws, {
    type: 'welcome',
    peerId,
  });

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw, isBinary) => {
    // Binary frames are file chunks being relayed when the direct WebRTC link is blocked
    if (isBinary) {
      forwardRelayFrame(ws, raw);
      return;
    }

    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      sendJson(ws, { type: 'error', message: 'Invalid JSON signaling message.' });
      return;
    }

    if (msg.type === 'ping') {
      sendJson(ws, { type: 'pong' });
      return;
    }

    const targetId = typeof msg.target === 'string' ? msg.target.trim().toUpperCase() : '';

    if (msg.type === 'disconnect-peer') {
      const remoteId = targetId || ws.pairedWith;
      if (remoteId && peers.has(remoteId)) {
        const remoteWs = peers.get(remoteId);
        if (remoteWs.pairedWith === peerId) {
          remoteWs.pairedWith = null;
        }
        sendJson(remoteWs, {
          type: 'peer-left',
          from: peerId,
          reason: 'Peer disconnected',
        });
      }
      ws.pairedWith = null;
      return;
    }

    if (!targetId) {
      sendJson(ws, { type: 'error', message: 'Missing target peer ID.' });
      return;
    }

    if (targetId === peerId) {
      sendJson(ws, { type: 'error', message: 'You cannot connect to your own Peer ID.' });
      return;
    }

    const targetWs = peers.get(targetId);
    if (!targetWs || targetWs.readyState !== WebSocket.OPEN) {
      sendJson(ws, {
        type: 'error',
        code: 'PEER_NOT_FOUND',
        target: targetId,
        message: `Peer "${targetId}" was not found or is offline.`,
      });
      return;
    }

    if (msg.type === 'relay-control') {
      // Pair the peers so a disconnect is reported as 'peer-left'
      ws.pairedWith = targetId;
      targetWs.pairedWith = peerId;
      sendJson(targetWs, {
        type: 'relay-control',
        from: peerId,
        payload: msg.payload,
      });
      return;
    }

    if (msg.type === 'offer' || msg.type === 'answer' || msg.type === 'ice-candidate') {
      if (msg.type === 'offer' || msg.type === 'answer') {
        ws.pairedWith = targetId;
        targetWs.pairedWith = peerId;
      }

      sendJson(targetWs, {
        type: msg.type,
        from: peerId,
        payload: msg.payload,
      });
      return;
    }

    sendJson(ws, { type: 'error', message: `Unknown signaling message type: ${msg.type}` });
  });

  ws.on('close', () => {
    peers.delete(peerId);
    console.log(`[Signaling] Peer disconnected: ${peerId} (total: ${peers.size})`);

    if (ws.pairedWith && peers.has(ws.pairedWith)) {
      const remoteWs = peers.get(ws.pairedWith);
      if (remoteWs.pairedWith === peerId) {
        remoteWs.pairedWith = null;
      }
      sendJson(remoteWs, {
        type: 'peer-left',
        from: peerId,
        reason: 'Remote peer went offline',
      });
    }
  });

  ws.on('error', (err) => {
    console.error(`[Signaling] Socket error for ${peerId}:`, err.message);
  });
});

// Heartbeat interval to terminate stale/dropped connections promptly
const heartbeatInterval = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 15000);

wss.on('close', () => {
  clearInterval(heartbeatInterval);
});
