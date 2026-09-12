require('dotenv').config({ path: './config.env' });

const express  = require('express');
const fs       = require('fs-extra');
const path     = require('path');
const pino     = require('pino');
const crypto   = require('crypto');
const QRCode   = require('qrcode');
const { MongoClient } = require('mongodb');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  delay,
  makeCacheableSignalKeyStore,
  fetchLatestBaileysVersion,
  DisconnectReason,
} = require('@whiskeysockets/baileys');

const app  = express();
const PORT = process.env.PORT || 8002;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ── Config (all from env — nothing hardcoded in source) ────────────────────
const MONGODB_URI          = process.env.MONGODB_URI;
const SETTINGS_MONGODB_URI = process.env.SETTINGS_MONGODB_URI;
const SETTINGS_DB_NAME     = process.env.SETTINGS_DB_NAME || 'SETTINGSDB';
const COLLECTION           = process.env.NENO_DATA || 'sessions';
const API_KEY              = process.env.PAIR_API_KEY; // required for /api/code, /api/qr, /api/sessions

if (!API_KEY) {
  console.error('❌ PAIR_API_KEY is not set in config.env — refusing to start.');
  console.error('   Set a long random value, e.g.: PAIR_API_KEY=' + crypto.randomBytes(24).toString('hex'));
  process.exit(1);
}

// ── API key gate ─────────────────────────────────────────────────────────
// Applies to every /api/* route below. Accepts either header or query param:
//   curl -H "x-api-key: <key>" https://yourdomain/api/code?number=94XXXXXXXXX
//   https://yourdomain/api/code?number=94XXXXXXXXX&apikey=<key>
function requireApiKey(req, res, next) {
  const provided = req.get('x-api-key') || req.query.apikey;
  if (!provided || !crypto.timingSafeEqual(
    Buffer.from(String(provided).padEnd(64)),
    Buffer.from(String(API_KEY).padEnd(64))
  ) || provided !== API_KEY) {
    return res.status(401).json({ ok: false, error: 'Unauthorized — missing or invalid API key' });
  }
  next();
}
app.use('/api', requireApiKey);

const DEFAULTS = {
  OWNER_NAME: process.env.OWNER_NAME || "𝐍ɪᴍᴇꜱʜ 𝐌ɪʜɪʀᴀɴɢᴀ",
  BOT_NAME: process.env.BOT_NAME || "𝐒ᴀᴋᴜʀᴀ 𝐗ᴅ 𝐖ʜᴀᴛꜱᴀᴘᴘ 𝐌ɪɴɪ 𝐁ᴏᴛ",
  OWNER_FROM: process.env.OWNER_FROM || "Sri Lanka",
  OWNER_AGE: process.env.OWNER_AGE || "+99",
  PRIFIX: process.env.PRIFIX || ".",
  MODE: "Public",
  NENO_LAN: process.env.NENO_LAN || "EN",
  PRIVATE_MSG: "true",
  AUTO_STATUS_SEND: "false",
  AUTO_STATUS_SEND_MODE: "inbox",
  ANTI_DELETE: "from",
  ANTI_DELETE_WORK_TYPE: "both",
  ANTI_DELETE_SEND_TYPE: "inbox",
  ANTI_CALL: "false",
  CALL_REJECT_LIST: "",
  CALL_OPEN_LIST: "",
  AUTO_REACT_STATUS: "true",
  AUTO_TYPING: "false",
  AUTO_RECODING: "false",
  ALWAYS_ONLINE: "false",
  AUTO_READ_STATUS: "true",
  AUTO_READ_MSG: "false",
  AUTO_SAVE: "false",
  CMD_READ: "false",
  AUTO_VOICE: "false",
  AUTO_MSG: "false",
  AUTO_BLOCK: "false",
  ALIVE_MSG: process.env.ALIVE_MSG || "©ᴘᴏᴡᴇʀᴇᴅ ʙʏ ʙʟᴀᴄᴋ ᴄᴀᴛ ᴏꜰᴄ",
  BAN: "",
  SUDO: "",
  REACT_USERNAME: "",
  WELCOME: "false",
  WELCOME_MSG: "👋 Welcome to *{groupName}*!\n\nHey @{member}, glad you joined us! 🎉",
  GOODBYE: "false",
  GOODBYE_MSG: "👋 *{groupName}* says goodbye to @{member}!\nWe'll miss you! 😢",
  ANTI_BAD: "false",
  ANTI_BAD_WORDS: "fuck,shit,bitch,asshole,bastard",
  ANTI_BAD_ACTION: "warn",
  ANTI_LINK: "false",
  ANTI_LINK_ACTION: "warn",
  ANTI_LINK_ALLOW: "",
  GROUP_SCOPE: "all",
  MY_GROUP_LINKS: "",
  AUTO_VV_UNLOCK: "false",
  AUTO_VV_UNLOCK_MODE: "inbox",
  CSONG_MSG: "🌸 𝑵𝒐𝒘 𝑷𝒍𝒂𝒚𝒊𝒏𝒈 🌸\n\n🎶 𝑻𝒊𝒕𝒍𝒆 : {title}\n\n⏱ 𝑫𝒖𝒓𝒂𝒕𝒊𝒐𝒏 : {duration}\n👁 𝑽𝒊𝒆𝒘𝒔 : {views}\n👤 𝑪𝒉𝒂𝒏𝒏𝒆𝒍 : {author}\n🕒 𝑼𝒑𝒍𝒐𝒂𝒅𝒆𝒅 : {ago}\n\n🔗 {videoUrl}\n\n✨ 𝑬𝒏𝒋𝒐𝒚 𝒚𝒐𝒖𝒓 𝒎𝒖𝒔𝒊𝒄 🎧\n> ★彡 𝐿𝒪𝒱𝐸𝐿𝒰 𝒱𝐼𝐵𝐸 🧃🌸 彡★"
};

const BOT_IMAGE_URL   = 'https://raw.githubusercontent.com/NimeshMihiranga-Neno/Mezuka-help/main/bdd52f388339f87467e7222069acec42.jpg';
const LOCAL_LOGO_PATH = path.join(__dirname, 'image', 'logo.png');

const DB_SHARD_SIZE = 30;
const SHARD_DBS = [
  'MEZUKADB', 'MEZUKADB-2', 'MEZUKADB-3', 'MEZUKADB-4', 'MEZUKADB-5',
  'MEZUKADB-6', 'MEZUKADB-7', 'MEZUKADB-8', 'MEZUKADB-9', 'MEZUKADB-10',
];

// ── Settings DB client ──────────────────────────────────────────────────
const _settingsClient    = new MongoClient(SETTINGS_MONGODB_URI, { maxPoolSize: 10 });
let   _settingsConnected = false;

async function getSettingsCol() {
  if (!_settingsConnected) {
    await _settingsClient.connect();
    _settingsConnected = true;
    _settingsClient.removeAllListeners('close');
    _settingsClient.removeAllListeners('error');
    _settingsClient.on('close', () => { _settingsConnected = false; });
    _settingsClient.on('error', () => { _settingsConnected = false; });
  }
  return _settingsClient.db(SETTINGS_DB_NAME).collection('SETTINGS');
}

// ── Persistent per-shard client pool (reused across calls) ─────────────
const fullShardsCache = new Set();
const _shardClients   = new Map();

async function getShardClient(dbName) {
  let entry = _shardClients.get(dbName);
  if (!entry) {
    entry = { client: new MongoClient(MONGODB_URI, { maxPoolSize: 3 }), connected: false };
    _shardClients.set(dbName, entry);
  }
  if (!entry.connected) {
    await entry.client.connect();
    entry.connected = true;
    entry.client.removeAllListeners('close');
    entry.client.removeAllListeners('error');
    entry.client.on('close', () => { entry.connected = false; });
    entry.client.on('error', () => { entry.connected = false; });
  }
  return entry.client;
}

async function getNextShardDb() {
  for (const dbName of SHARD_DBS) {
    if (fullShardsCache.has(dbName)) continue;
    try {
      const client = await getShardClient(dbName);
      const count  = await client.db(dbName).collection(COLLECTION).countDocuments();
      if (count < DB_SHARD_SIZE) return dbName;
      fullShardsCache.add(dbName);
    } catch { return dbName; }
  }
  return SHARD_DBS[SHARD_DBS.length - 1];
}

function removeFile(filePath) {
  try { if (fs.existsSync(filePath)) fs.rmSync(filePath, { recursive: true, force: true }); } catch (_) {}
}

function makeid(length = 10) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let i = 0; i < length; i++) result += chars.charAt(Math.floor(Math.random() * chars.length));
  return result;
}

// ── Shared post-connect save: writes the session to a shard, creates/
// updates the SETTINGSDB doc with the FULL default settings, and sends
// the WhatsApp confirmation message. Used by both code & QR flows.
async function persistConnectedSession(num, tempDir, sock) {
  const credsData      = await fs.readJson(path.join(tempDir, 'creds.json'));
  const targetShardDb  = await getNextShardDb();

  const shardClient = await getShardClient(targetShardDb);
  await shardClient.db(targetShardDb).collection(COLLECTION).updateOne(
    { ownerNumber: num },
    { $set: { ownerNumber: num, sid: credsData, updatedAt: new Date() } },
    { upsert: true }
  );

  const settingsCol = await getSettingsCol();
  const existing     = await settingsCol.findOne({ ownerNumber: num });

  let password;
  let isNew = !existing;

  if (isNew) {
    // Brand-new number: full DEFAULTS set + a fresh password, all in one write.
    password = crypto.randomBytes(4).toString('hex').toUpperCase();
    await settingsCol.updateOne(
      { ownerNumber: num },
      { $set: { ownerNumber: num, BOT_PASSWORD: password, ...DEFAULTS } },
      { upsert: true }
    );
  } else {
    // Reconnect: keep the existing password, but backfill any DEFAULTS
    // keys the doc is missing (e.g. after DEFAULTS gains a new key) so the
    // settings doc is always complete, never partial.
    password = existing.BOT_PASSWORD;
    const patch = {};
    for (const [key, val] of Object.entries(DEFAULTS)) {
      if (!Object.prototype.hasOwnProperty.call(existing, key)) patch[key] = val;
    }
    if (!password) { password = crypto.randomBytes(4).toString('hex').toUpperCase(); patch.BOT_PASSWORD = password; }
    if (Object.keys(patch).length > 0) {
      await settingsCol.updateOne({ ownerNumber: num }, { $set: patch });
    }
  }

  // ── Send the WhatsApp connect confirmation message ──
  try {
    let botImage;
    try {
      botImage = await fs.readFile(LOCAL_LOGO_PATH);
    } catch {
      botImage = { url: BOT_IMAGE_URL };
    }

    const caption = isNew
      ? `╭─❀───────────❀─╮\n   🍃 𝑺𝒆𝒔𝒔𝒊𝒐𝒏 𝑺𝒂𝒗𝒆𝒅! 🍃\n╰─❀───────────❀─╮\n\n 💖 𝑾𝒆𝒍𝒄𝒐𝒎𝒆! 𝒀𝒐𝒖𝒓 𝒃𝒐𝒕 𝒊𝒔 𝒂𝒍𝒍 𝒔𝒆𝒕 𝒖𝒑 🌸\n\n 📱 ➤ 𝑵𝒖𝒎𝒃𝒆𝒓    : ${num}\n 🦋 ➤ 𝑩𝒐𝒕       : *𝐒ᴀᴋᴜʀᴀ 𝐗ᴅ 𝐕2*\n 🌾 ➤ 𝑻𝒆𝒂𝒎      : *𝐁ʟᴀᴄᴋ 𝐂ᴀᴛ 𝐎ꜰᴄ*\n 👑 ➤ 𝑶𝒘𝒏𝒆𝒓     : ${DEFAULTS.OWNER_NAME}\n 🎐 ➤ 𝑷𝒓𝒆𝒇𝒊𝒙    : ${DEFAULTS.PRIFIX}\n 🪄 ➤ 𝑴𝒐𝒅𝒆      : ${DEFAULTS.MODE}\n ☁️ ➤ 𝑯𝒐𝒔𝒕𝒊𝒏𝒈   : Cloud Server\n 🧸 ➤ 𝑺𝒕𝒂𝒕𝒖𝒔    : ✅ 𝑶𝒏𝒍𝒊𝒏𝒆\n\n 🔐 ➤ 𝑷𝒂𝒔𝒔𝒘𝒐𝒓𝒅   : \`${password}\`\n 🎋 ➤ 𝑺𝒆𝒕𝒕𝒊𝒏𝒈𝒔   : saku.kurox.site/settings\n\n┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈\n 🔏 𝑷𝒓𝒊𝒗𝒂𝒄𝒚 𝑵𝒐𝒕𝒊𝒄𝒆 🔏\n 🐇 𝑶𝒏𝒍𝒚 𝒚𝒐𝒖𝒓 𝒔𝒆𝒔𝒔𝒊𝒐𝒏 𝒄𝒓𝒆𝒅𝒔 𝒂𝒓𝒆 𝒔𝒕𝒐𝒓𝒆𝒅, 𝒆𝒏𝒄𝒓𝒚𝒑𝒕𝒆𝒅 & 𝒏𝒆𝒗𝒆𝒓 𝒔𝒉𝒂𝒓𝒆𝒅 🐇\n 🌙 𝑾𝒆 𝒅𝒐𝒏'𝒕 𝒓𝒆𝒂𝒅 𝒐𝒓 𝒔𝒆𝒍𝒍 𝒚𝒐𝒖𝒓 𝒄𝒉𝒂𝒕𝒔/𝒅𝒂𝒕𝒂 🌙\n 📜 ➤ 𝑭𝒖𝒍𝒍 𝑷𝒐𝒍𝒊𝒄𝒚 : saku.kurox.site/privacy\n┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈\n\n ℹ️ Bot will connect within 6 minutes ⏳\n 🍀 Keep your password safe, cutie~ 🍀\n   🕊️ ©ᴘᴏᴡᴇʀᴇᴅ ʙʏ ʙʟᴀᴄᴋ ᴄᴀᴛ ᴏꜰᴄ\n\n ⋆｡°✩ ᴛʜᴀɴᴋ ʏᴏᴜ ꜰᴏʀ ᴜꜱɪɴɢ ꜱᴀᴋᴜʀᴀ xᴅ ✩°｡⋆`
      : `╭─❀───────────❀─╮\n   🍃 𝑺𝒆𝒔𝒔𝒊𝒐𝒏 𝑼𝒑𝒅𝒂𝒕𝒆𝒅! 🍃\n╰─❀───────────❀─╮\n\n 💫 𝑾𝒆𝒍𝒄𝒐𝒎𝒆 𝒃𝒂𝒄𝒌! 𝒀𝒐𝒖𝒓 𝒃𝒐𝒕 𝒊𝒔 𝒓𝒆𝒄𝒐𝒏𝒏𝒆𝒄𝒕𝒆𝒅 🌸\n\n 📱 ➤ 𝑵𝒖𝒎𝒃𝒆𝒓    : ${num}\n 🦋 ➤ 𝑩𝒐𝒕       : *𝐒ᴀᴋᴜʀᴀ 𝐗ᴅ 𝐕2*\n 🌾 ➤ 𝑻𝒆𝒂𝒎      : *𝐁ʟᴀᴄᴋ 𝐂ᴀᴛ 𝐎ꜰᴄ*\n ☁️ ➤ 𝑯𝒐𝒔𝒕𝒊𝒏𝒈   : Cloud Server\n 🧸 ➤ 𝑺𝒕𝒂𝒕𝒖𝒔    : ✅ 𝑶𝒏𝒍𝒊𝒏𝒆\n\n 🔐 ➤ 𝑷𝒂𝒔𝒔𝒘𝒐𝒓𝒅   : \`${password}\`\n 🎋 ➤ 𝑺𝒆𝒕𝒕𝒊𝒏𝒈𝒔   : saku.kurox.site/settings\n\n┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈\n 🔏 𝑷𝒓𝒊𝒗𝒂𝒄𝒚 𝑵𝒐𝒕𝒊𝒄𝒆 🔏\n 🐇 𝑶𝒏𝒍𝒚 𝒚𝒐𝒖𝒓 𝒔𝒆𝒔𝒔𝒊𝒐𝒏 𝒄𝒓𝒆𝒅𝒔 𝒂𝒓𝒆 𝒔𝒕𝒐𝒓𝒆𝒅, 𝒆𝒏𝒄𝒓𝒚𝒑𝒕𝒆𝒅 & 𝒏𝒆𝒗𝒆𝒓 𝒔𝒉𝒂𝒓𝒆𝒅 🐇\n 🌙 𝑾𝒆 𝒅𝒐𝒏'𝒕 𝒓𝒆𝒂𝒅 𝒐𝒓 𝒔𝒆𝒍𝒍 𝒚𝒐𝒖𝒓 𝒄𝒉𝒂𝒕𝒔/𝒅𝒂𝒕𝒂 🌙\n 📜 ➤ 𝑭𝒖𝒍𝒍 𝑷𝒐𝒍𝒊𝒄𝒚 : saku.kurox.site/privacy\n┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈\n\n ℹ️ Bot will connect within 6 minutes ⏳\n 🍀 Keep your password safe, cutie~ 🍀\n   🕊️ ©ᴘᴏᴡᴇʀᴇᴅ ʙʏ ʙʟᴀᴄᴋ ᴄᴀᴛ ᴏꜰᴄ\n\n ⋆｡°✩ ᴛʜᴀɴᴋ ʏᴏᴜ ꜰᴏʀ ᴜꜱɪɴɢ ꜱᴀᴋᴜʀᴀ xᴅ ✩°｡⋆`;

    const myJid = sock.user.id.includes(':') ? sock.user.id.split(':')[0] + '@s.whatsapp.net' : sock.user.id;
    await sock.sendMessage(myJid, { image: botImage, caption, contextInfo: {
      forwardingScore: 1,
      isForwarded: true,
      forwardedNewsletterMessageInfo: {
        newsletterJid: '120363424190766692@newsletter',
        newsletterName: "🌸⋆ ˚｡⋆ 𝑺𝒂𝒌𝒖𝒓𝒂 𝑿𝑫 ⋆｡˚ 🌸",
        serverMessageId: 999,
      },
    }});
  } catch (msgErr) {
    console.error(`⚠️ [PAIR] Connect message failed for ${num}:`, msgErr.message);
  }

  return { shard: targetShardDb, password };
}

// ── /api/code — pairing-code flow ───────────────────────────────────────
async function handlePairCode(req, res) {
  const id  = makeid();
  let num   = req.query.number;
  if (!num) return res.status(400).json({ ok: false, error: 'number parameter required' });
  num = num.replace(/[^0-9]/g, '');
  if (!num || num.length < 7) return res.status(400).json({ ok: false, error: 'Invalid phone number' });

  const tempDir = path.join(__dirname, 'temp', id);
  let pairingDone = false;
  let pairTimeout;
  let restartAttempts = 0;
  const MAX_RESTART_ATTEMPTS = 3; // statusCode 515 is expected once per pairing; cap retries as a safety net

  // Wrapped in a function so we can rebuild the socket after a 515
  // "restart required" close without ever deleting the auth state or
  // asking WhatsApp for a new pairing code.
  async function connectSocket({ requestCode }) {
    const { state, saveCreds } = await useMultiFileAuthState(tempDir);

    let sock;
    try {
      const { version } = await fetchLatestBaileysVersion();
      sock = makeWASocket({
        auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'fatal' })) },
        printQRInTerminal: false,
        generateHighQualityLinkPreview: false,
        logger: pino({ level: 'fatal' }),
        syncFullHistory: false,
        version,
        browser: ["Ubuntu", "Chrome", "20.0.04"],
      });
    } catch (err) {
      removeFile(tempDir);
      if (!res.headersSent) res.status(503).json({ ok: false, error: 'Service unavailable' });
      return;
    }

    // Listeners attached BEFORE requesting the pairing code, so no
    // connection.update events fire unseen during the await window.
    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect } = update;
      const statusCode = lastDisconnect?.error?.output?.statusCode;

      if (connection) {
        console.log(
          `[CODE:${num}] connection=${connection}` +
          ` statusCode=${statusCode || '-'}` +
          ` err=${lastDisconnect?.error?.message || '-'}`
        );
      }

      if (connection === 'open') {
        pairingDone = true;
        clearTimeout(pairTimeout);
        try { await delay(2000); await persistConnectedSession(num, tempDir, sock); }
        catch (e) { console.error(`❌ [CODE] Save failed for ${num}:`, e.message); }
        try { sock.ws.close(); } catch (_) {}
        await delay(300);
        removeFile(tempDir);
        return;
      }

      if (connection === 'close') {
        if (pairingDone) { clearTimeout(pairTimeout); return; }

        const loggedOut = statusCode === 401 || statusCode === DisconnectReason.loggedOut;
        const restartRequired = statusCode === 515 || statusCode === DisconnectReason.restartRequired;

        if (loggedOut) {
          clearTimeout(pairTimeout);
          removeFile(tempDir);
          return;
        }

        if (restartRequired && restartAttempts < MAX_RESTART_ATTEMPTS) {
          // Expected step of the pairing-code flow: WA closes the stream
          // once to force a reconnect with the now-saved creds. Reuse the
          // same tempDir (same creds) and reconnect — do NOT request a
          // new pairing code, the number is already registered.
          restartAttempts++;
          console.log(`[CODE:${num}] 🔁 restart required, reconnecting (attempt ${restartAttempts}/${MAX_RESTART_ATTEMPTS})`);
          await delay(1000);
          connectSocket({ requestCode: false });
          return;
        }

        // Any other close reason, or we've exhausted retries: give up.
        clearTimeout(pairTimeout);
        removeFile(tempDir);
      }
    });

    if (requestCode && !sock.authState.creds.registered) {
      try {
        await delay(1500);
        const code = await sock.requestPairingCode(num);
        const formatted = code ? code.match(/.{1,4}/g)?.join('-') : code;
        if (!res.headersSent) res.json({ ok: true, status: 'success', code: formatted, number: num });
      } catch (err) {
        clearTimeout(pairTimeout);
        removeFile(tempDir);
        if (!res.headersSent) res.status(503).json({ ok: false, error: 'Service unavailable' });
        return;
      }
    }
  }

  // Overall safety-net timeout — covers the whole pairing attempt,
  // including any 515-triggered reconnects.
  pairTimeout = setTimeout(() => {
    if (!pairingDone) {
      console.log(`[CODE:${num}] ⏱ pairing timed out, cleaning up`);
      removeFile(tempDir);
    }
  }, 90000);

  connectSocket({ requestCode: true });
}

// ── /api/qr — QR-code flow ──────────────────────────────────────────────
async function handleQrCode(req, res) {
  const id      = makeid();
  const tempDir = path.join(__dirname, 'temp', id);
  const { state, saveCreds } = await useMultiFileAuthState(tempDir);
  let sock, responded = false, num = null;

  try {
    const { version } = await fetchLatestBaileysVersion();
    sock = makeWASocket({
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'fatal' })) },
      printQRInTerminal: false,
      logger: pino({ level: 'fatal' }),
      syncFullHistory: false,
      version,
      browser: ["Ubuntu", "Chrome", "20.0.04"],
    });
  } catch (err) {
    removeFile(tempDir);
    return res.status(503).json({ ok: false, error: 'Service unavailable' });
  }

  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', async (update) => {
    const { connection, qr, lastDisconnect } = update;

    if (connection) {
      console.log(
        `[QR] connection=${connection}` +
        ` statusCode=${lastDisconnect?.error?.output?.statusCode || '-'}` +
        ` err=${lastDisconnect?.error?.message || '-'}`
      );
    }

    if (qr && !responded) {
      responded = true;
      try {
        const dataUrl = await QRCode.toDataURL(qr);
        res.json({ ok: true, status: 'success', qr: dataUrl });
      } catch (e) {
        res.status(500).json({ ok: false, error: 'Failed to render QR' });
      }
      // Keep the socket alive after responding so the scan can complete.
    }

    if (connection === 'open') {
      num = sock.user?.id?.split(':')[0]?.split('@')[0] || null;
      try { await delay(2000); if (num) await persistConnectedSession(num, tempDir, sock); }
      catch (e) { console.error('❌ [QR] Save failed:', e.message); }
      try { sock.ws.close(); } catch (_) {}
      await delay(300);
      removeFile(tempDir);
    } else if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut  = statusCode === 401 || statusCode === DisconnectReason.loggedOut;
      if (loggedOut || !responded) removeFile(tempDir);
      if (!responded && !res.headersSent) {
        responded = true;
        res.status(503).json({ ok: false, error: 'Could not generate QR' });
      }
    }
  });
}

// ── /api/sessions — counts + daily growth chart + active shard, cached 30s ──
// Reads {updatedAt} off every doc (not just countDocuments) so callers like
// the web dashboard get the same `chart` / `activeShard` shape the old
// locally-hosted /api/sessions used to return — pair.js on Vercel now just
// proxies this response as-is instead of computing it itself.
let _sessionsCache = null, _sessionsCacheAt = 0;
const SESSIONS_CACHE_TTL = 30 * 1000;

app.get('/api/sessions', async (req, res) => {
  try {
    if (_sessionsCache && (Date.now() - _sessionsCacheAt) < SESSIONS_CACHE_TTL) {
      return res.json(_sessionsCache);
    }

    const shardResults = await Promise.all(SHARD_DBS.map(async (dbName) => {
      try {
        const client = await getShardClient(dbName);
        const col    = client.db(dbName).collection(COLLECTION);
        const docs   = await col.find({}, { projection: { updatedAt: 1, _id: 0 } }).toArray();
        return { db: dbName, count: docs.length, docs, full: docs.length >= DB_SHARD_SIZE };
      } catch (e) {
        return { db: dbName, count: null, docs: [], full: null, error: e.message };
      }
    }));

    let total = 0;
    const dayCounts = {};
    let activeShard = null;
    const shardBreakdown = [];

    for (const r of shardResults) {
      shardBreakdown.push({ db: r.db, count: r.count, full: r.full, ...(r.error ? { error: r.error } : {}) });

      if (r.count !== null) {
        total += r.count;
        for (const d of r.docs) {
          const ts  = d.updatedAt ? new Date(d.updatedAt) : null;
          const day = ts && !isNaN(ts) ? ts.toISOString().slice(0, 10) : 'unknown';
          dayCounts[day] = (dayCounts[day] || 0) + 1;
        }
        if (r.full) fullShardsCache.add(r.db); else fullShardsCache.delete(r.db);
        if (!r.full && activeShard === null) activeShard = r.db;
      }
    }

    if (activeShard === null) activeShard = SHARD_DBS[SHARD_DBS.length - 1];

    const sortedDays = Object.keys(dayCounts).filter(d => d !== 'unknown').sort();
    let running = 0;
    const chart = sortedDays.map(date => {
      running += dayCounts[date];
      return { date, count: dayCounts[date], total: running };
    });

    const payload = { ok: true, total, chart, activeShard, shards: shardBreakdown };
    _sessionsCache = payload; _sessionsCacheAt = Date.now();
    res.json(payload);
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/api/code', handlePairCode);
app.get('/api/qr',   handleQrCode);

// ── Root & anything else: plain JSON status, no API surface listed ─────
app.get('/ping', (req, res) => res.json({ status: 'alive', uptime: process.uptime() }));
app.get('*', (req, res) => {
  if (req.path.startsWith('/api')) return res.status(404).json({ ok: false, error: 'Not found' });
  res.json({ status: 'online' });
});

app.listen(PORT, () => {
  console.log(`🌐 Server running on port ${PORT}`);
  console.log(`📡 GET  /api/code?number=94XXXXXXXXX   (needs x-api-key header)`);
  console.log(`📡 GET  /api/qr                         (needs x-api-key header)`);
  console.log(`📡 GET  /api/sessions                   (needs x-api-key header)`);
});

