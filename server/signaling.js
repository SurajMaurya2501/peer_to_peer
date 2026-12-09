import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import crypto from 'node:crypto';

const PORT = Number(process.env.SIGNALING_PORT || process.env.PORT || 8080);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, '..', 'dist');
const HAS_DIST = fs.existsSync(path.join(DIST_DIR, 'index.html'));

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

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

function getLanUrls(port) {
  const urls = [];
  const nets = os.networkInterfaces();
  for (const iface of Object.values(nets)) {
    if (!iface) continue;
    for (const addr of iface) {
      if (addr.family === 'IPv4' && !addr.internal) {
        urls.push(`http://${addr.address}:${port}`);
      }
    }
  }
  return urls;
}

/** @type {Map<string, WebSocket & { peerId?: string; pairedWith?: string | null; isAlive?: boolean }>} */
const peers = new Map();

function sendJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function createUniquePeerId() {
  let id = generatePeerId();
  while (peers.has(id)) {
    id = generatePeerId();
  }
  return id;
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (urlPath === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', peers: peers.size }));
    return;
  }

  if (urlPath === '/api/local-info') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(JSON.stringify({ lanUrls: getLanUrls(PORT) }));
    return;
  }

  // Serve built frontend from dist/ when running in local/hotspot mode
  if (HAS_DIST) {
    const safePath = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
    let filePath = path.join(DIST_DIR, safePath === '/' ? 'index.html' : safePath);

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(DIST_DIR, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  if (urlPath === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', peers: peers.size }));
    return;
  }

  res.writeHead(404);
  res.end('Not Found');
});

const wss = new WebSocketServer({ server });

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[Signaling] Server listening on http://localhost:${PORT}`);
  if (HAS_DIST) {
    const lanUrls = getLanUrls(PORT);
    console.log('[Local Mode] Serving web app + signaling from a single port:');
    if (lanUrls.length > 0) {
      lanUrls.forEach((u) => console.log(`  → Open on other device: ${u}`));
    } else {
      console.log('  → Connect to a Wi-Fi/hotspot network to see your LAN IP.');
    }
  }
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

  ws.on('message', (raw) => {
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
