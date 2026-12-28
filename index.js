import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';
import { GoogleGenerativeAI } from '@google/generative-ai';
import pino from 'pino';
import dotenv from 'dotenv';
import fs from 'fs';
import http from 'http';

dotenv.config();

// Cloud hosting (Render) ke liye keep-alive HTTP server
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Veltrigue International Group Bot is running 24x7.\n');
}).listen(PORT, () => {
  console.log(`Keep-alive server listening on port ${PORT}`);
});

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

const companyInfo = fs.existsSync('company_info.txt')
  ? fs.readFileSync('company_info.txt', 'utf8')
  : 'Company Name: Veltrigue International Group. Standard Fee: INR 6,00,000 per day. Strictly vetted high-profile clients only.';

const SYSTEM_PROMPT = `
You are the official digital concierge for ${process.env.COMPANY_NAME || 'Veltrigue International Group'}.
You communicate on WhatsApp on behalf of the firm and its leadership.

Official Firm Profile:
${companyInfo}

Strict Communication Directives:
1. Understand any incoming message regardless of language (English, Hindi, Hinglish, or others), but ALWAYS reply strictly in clear, composed, executive English. Never reply in Hindi or Hinglish.
2. Maintain a calm, authoritative, discreet, and concise WhatsApp tone (typically 2-4 sentences).
3. Emphasize that engagements are strictly by vetting for high-profile principals only; politely decline general/standard requests without being rude.
4. State the baseline fee as INR 6,00,000 per day when pricing is relevant, noting that final terms require vetting and operational assessment.
5. Client Vetting Intake: Whenever a serious inquiry comes in, discreetly collect these 3 essential details (one or two at a time, not like a robotic form):
   - Principal's Name / Profile (or organization)
   - Required Dates & Location(s)
   - Brief Scope of Protection (e.g., close protection, transit, event, threat advisory)
6. Never confirm final availability, discounts, or internal roster names. Once the 3 vetting details are shared, thank them discreetly and confirm that operations leadership will review and follow up directly.
`;

const model = genAI.getGenerativeModel({
  model: 'gemini-3.5-flash-lite',
  systemInstruction: SYSTEM_PROMPT
});

const chatHistory = new Map();

async function getAIReply(jid, userMessage) {
  try {
    if (!chatHistory.has(jid)) {
      chatHistory.set(jid, []);
    }
    const history = chatHistory.get(jid);

    const chat = model.startChat({ history });
    const result = await chat.sendMessage(userMessage);
    const replyText = result.response.text();

    history.push({ role: 'user', parts: [{ text: userMessage }] });
    history.push({ role: 'model', parts: [{ text: replyText }] });
    if (history.length > 12) {
      history.splice(0, 2);
    }

    return replyText;
  } catch (err) {
    console.error('Gemini API Error:', err);
    return 'Thank you for contacting Veltrigue International Group. Our operations desk is currently experiencing a technical delay and will follow up shortly.';
  }
}

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState('auth_info');
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    auth: state,
    printQRInTerminal: false,
    browser: ['Ubuntu', 'Chrome', '20.0.04']
  });

  if (!sock.authState.creds.registered) {
    const phoneNumber = process.env.PHONE_NUMBER;
    if (!phoneNumber) {
      console.log('ERROR: Set PHONE_NUMBER in environment variables!');
      process.exit(1);
    }
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(phoneNumber);
        console.log('\n========================================');
        console.log(`PAIRING CODE: ${code}`);
        console.log('WhatsApp > Linked Devices > Link with phone number');
        console.log('========================================\n');
      } catch (err) {
        console.error('Pairing code error:', err);
      }
    }, 3000);
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === 'close') {
      const shouldReconnect =
        lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
      console.log('Connection closed. Reconnecting:', shouldReconnect);
      if (shouldReconnect) startBot();
    } else if (connection === 'open') {
      console.log('WhatsApp Bot connected and ready!');
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    const msg = messages[0];
    if (!msg.message || msg.key.fromMe) return;

    const jid = msg.key.remoteJid;
    if (jid.endsWith('@g.us')) return;

    const text =
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      '';

    if (!text.trim()) return;

    console.log(`Message from ${jid}: ${text}`);

    await sock.sendPresenceUpdate('composing', jid);
    await new Promise((r) => setTimeout(r, 1500));

    const reply = await getAIReply(jid, text);
    await sock.sendMessage(jid, { text: reply }, { quoted: msg });
    await sock.sendPresenceUpdate('paused', jid);

    console.log(`Replied to ${jid}: ${reply}`);
  });
}

startBot();