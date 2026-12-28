import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';
import { GoogleGenerativeAI } from '@google/generative-ai';
import pino from 'pino';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import http from 'http';

dotenv.config();

const PORT = process.env.PORT || 3000;
const AUTH_DIR = 'auth_info';
const PAIR_SECRET = process.env.PAIR_SECRET || ''; // Render Env mein set karo

let sock = null;
let botStatus = 'starting';
let latestPairingCode = null;
let lastError = null;

// --- Base64 Session Restore (Restart/Redeploy ke baad auto-login) ---
function restoreAuthFromEnv() {
  const b64 = process.env.WA_AUTH_B64;
  if (!b64) return;
  try {
    const parsed = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    for (const [file, content] of Object.entries(parsed)) {
      fs.writeFileSync(path.join(AUTH_DIR, file), content, 'utf8');
    }
    console.log('Restored WhatsApp session from WA_AUTH_B64.');
  } catch (e) {
    console.error('WA_AUTH_B64 restore failed:', e.message);
  }
}

function dumpAuthToBase64() {
  if (!fs.existsSync(AUTH_DIR)) return '';
  const obj = {};
  for (const file of fs.readdirSync(AUTH_DIR)) {
    const full = path.join(AUTH_DIR, file);
    if (fs.statSync(full).isFile()) {
      obj[file] = fs.readFileSync(full, 'utf8');
    }
  }
  return Buffer.from(JSON.stringify(obj)).toString('base64');
}

// --- Web UI (Pairing Code + Status + Session Backup Export) ---
function renderHtml(authorized) {
  if (!authorized) {
    return `<!doctype html><html><body style="font-family:sans-serif;max-width:420px;margin:60px auto">
      <h3>Veltrique Bot Console</h3>
      <form method="GET">
        <input name="key" type="password" placeholder="PAIR_SECRET" required style="padding:8px;width:100%" />
        <button style="margin-top:10px;padding:8px 14px">Unlock</button>
      </form>
    </body></html>`;
  }
  return `<!doctype html><html><body style="font-family:sans-serif;max-width:520px;margin:40px auto">
    <h2>Veltrique WhatsApp Bot Console</h2>
    <p><b>Status:</b> <span id="status">${botStatus}</span></p>
    <p><b>Pairing Code:</b> <code id="code" style="font-size:20px">${latestPairingCode || '-'}</code></p>
    <p style="color:#b91c1c" id="err">${lastError || ''}</p>
    <div style="display:flex;gap:8px;margin:16px 0">
      <input id="phone" placeholder="91XXXXXXXXXX" value="${process.env.PHONE_NUMBER || ''}" style="padding:8px;flex:1" />
      <button onclick="sendCode()" style="padding:8px 14px">Send Pairing Code</button>
    </div>
    <button onclick="exportSession()" style="padding:8px 14px">Export WA_AUTH_B64 (Save in Render Env)</button>
    <textarea id="b64" rows="4" style="width:100%;margin-top:10px" placeholder="Session base64 will appear here..."></textarea>
    <script>
      const key = new URLSearchParams(location.search).get('key') || '';
      async function refresh() {
        const r = await fetch('/api/status?key=' + encodeURIComponent(key));
        const d = await r.json();
        document.getElementById('status').textContent = d.status;
        document.getElementById('code').textContent = d.pairingCode || '-';
        document.getElementById('err').textContent = d.error || '';
      }
      async function sendCode() {
        const phone = document.getElementById('phone').value.trim();
        const r = await fetch('/api/pair?key=' + encodeURIComponent(key), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phone })
        });
        const d = await r.json();
        if (d.code) document.getElementById('code').textContent = d.code;
        if (d.error) document.getElementById('err').textContent = d.error;
        refresh();
      }
      async function exportSession() {
        const r = await fetch('/api/export-auth?key=' + encodeURIComponent(key));
        const d = await r.json();
        document.getElementById('b64').value = d.b64 || '';
      }
      setInterval(refresh, 3000);
    </script>
  </body></html>`;
}

http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const key = url.searchParams.get('key') || '';
  const authorized = !PAIR_SECRET || key === PAIR_SECRET;

  if (url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(renderHtml(authorized));
  }
  if (!authorized) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Unauthorized' }));
  }
  if (url.pathname === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ status: botStatus, pairingCode: latestPairingCode, error: lastError }));
  }
  if (url.pathname === '/api/export-auth') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ b64: dumpAuthToBase64() }));
  }
  if (url.pathname === '/api/pair' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        const { phone } = JSON.parse(body || '{}');
        const cleanPhone = String(phone || process.env.PHONE_NUMBER || '').replace(/\D/g, '');
        if (!sock) throw new Error('Socket not ready yet');
        const code = await sock.requestPairingCode(cleanPhone);
        latestPairingCode = code;
        lastError = null;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code }));
      } catch (e) {
        lastError = e.message;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Veltrique International Group Bot is running 24x7.\n');
}).listen(PORT, () => console.log(`Console & keep-alive on port ${PORT}`));

// --- Gemini Setup ---
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const companyInfo = fs.existsSync('company_info.txt')
  ? fs.readFileSync('company_info.txt', 'utf8')
  : 'Company Name: Veltrique International Group. Standard Fee: INR 6,00,000 per day. Strictly vetted high-profile clients only.';

const SYSTEM_PROMPT = `
You are the official digital concierge for ${process.env.COMPANY_NAME || 'Veltrique International Group'}.
Official Firm Profile:
${companyInfo}
Rules: Understand any language, ALWAYS reply strictly in composed executive English (2-4 sentences). Vetted high-profile principals only. Baseline fee INR 6,00,000/day. Collect Principal Name/Role, Dates & Locations, and Protection Scope discreetly.
`;

const model = genAI.getGenerativeModel({
  model: 'gemini-3.5-flash-lite',
  systemInstruction: SYSTEM_PROMPT
});
const chatHistory = new Map();

async function getAIReply(jid, userMessage) {
  try {
    if (!chatHistory.has(jid)) chatHistory.set(jid, []);
    const history = chatHistory.get(jid);
    const chat = model.startChat({ history });
    const result = await chat.sendMessage(userMessage);
    const replyText = result.response.text();
    history.push({ role: 'user', parts: [{ text: userMessage }] });
    history.push({ role: 'model', parts: [{ text: replyText }] });
    if (history.length > 12) history.splice(0, 2);
    return replyText;
  } catch (err) {
    console.error('Gemini API Error:', err);
    return 'Thank you for contacting Veltrique International Group. Our operations desk is experiencing a temporary delay and will follow up shortly.';
  }
}

async function startBot() {
  restoreAuthFromEnv();
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    auth: state,
    printQRInTerminal: false,
    browser: ['Ubuntu', 'Chrome', '20.0.04']
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === 'connecting') botStatus = 'connecting';
    if (connection === 'open') {
      botStatus = 'connected';
      latestPairingCode = null;
      lastError = null;
      console.log('WhatsApp Bot connected and ready!');
    }
    if (connection === 'close') {
      botStatus = 'disconnected';
      const shouldReconnect =
        lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
      if (shouldReconnect) startBot();
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    const msg = messages[0];
    if (!msg.message || msg.key.fromMe) return;
    const jid = msg.key.remoteJid;
    if (jid.endsWith('@g.us')) return;
    const text = msg.message.conversation || msg.message.extendedTextMessage?.text || '';
    if (!text.trim()) return;

    await sock.sendPresenceUpdate('composing', jid);
    await new Promise((r) => setTimeout(r, 1500));
    const reply = await getAIReply(jid, text);
    await sock.sendMessage(jid, { text: reply }, { quoted: msg });
    await sock.sendPresenceUpdate('paused', jid);
  });
}

startBot();
