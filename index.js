const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { exec, execSync } = require('child_process');
const crypto = require('crypto');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers, fetchLatestWaWebVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const packageInfo = require('./package.json');

const app = express();
// Versi otomatis dari jumlah commit git: naik 1 patch tiap commit, format X.Y.Z (maks 2 digit).
// 1.0.0 = commit ke-69 (commit yang memperkenalkan skema ini). ponytail: batas 1.99.99 (~10k commit), naikkan major manual.
const VERSION_BASE_COMMIT_COUNT = 69;
const VERSION_SEGMENT_MAX = 100;

function buildAppVersion() {
    try {
        const count = parseInt(execSync('git rev-list --count HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(), 10);
        const offset = Math.min(VERSION_SEGMENT_MAX * VERSION_SEGMENT_MAX - 1, Math.max(0, count - VERSION_BASE_COMMIT_COUNT));
        return `1.${Math.floor(offset / VERSION_SEGMENT_MAX)}.${offset % VERSION_SEGMENT_MAX}`;
    } catch (_) {
        return packageInfo.version || '1.0.0';
    }
}

const APP_VERSION = buildAppVersion();

function getGitCommitHash() {
    try {
        return execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    } catch (_) {
        return 'unknown';
    }
}

const APP_COMMIT = getGitCommitHash();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve static files untuk UI Dashboard
app.use(express.static(path.join(__dirname, 'public')));

// ==========================================
// --- BASIC AUTHENTICATION MIDDLEWARE ---
// ==========================================
const CONFIG_FILE = path.join(__dirname, 'config.json');
const BAN_STATE_FILE = path.join(__dirname, '.ban-state.json');

const DEFAULT_CONFIG = {
    username: 'superadmin',
    password: 'admin123',
    queueDelayMs: 1500,
    autoDeleteUnconnectedHours: 24, // Hapus otomatis sesi yang tidak terhubung > 24 jam
    hermesWebhook: {
        enabled: false,
        url: '',
        authToken: '',
        signatureSecret: '',
        allowedIps: [],
        timeoutMs: 10000,
        retryCount: 2,
        retryDelayMs: 1200,
        rateLimitPerMinute: 20,
        sendIncoming: true,
        sendFromMe: false,
        autoReply: true,
        allowCommands: true,
        commandAllowBroadcast: false
    },
    autoUpdate: {
        enabled: true,
        branch: 'main'
    }
};

const WEBHOOK_LOG_LIMIT = 300;
const webhookLogs = [];

const webhookRateLimit = new Map();

function checkWebhookRateLimit(key, limit, windowMs) {
    const now = Date.now();
    const safeKey = String(key || 'global');
    const row = webhookRateLimit.get(safeKey) || [];
    const active = row.filter(ts => now - ts < windowMs);

    if (active.length >= limit) {
        webhookRateLimit.set(safeKey, active);
        return false;
    }

    active.push(now);
    webhookRateLimit.set(safeKey, active);
    return true;
}

function verifyHermesSignature(rawBody, signature, secret) {
    if (!secret) return true;
    if (!signature) return false;

    const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    const normalized = String(signature).replace(/^sha256=/i, '');

    try {
        return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(normalized));
    } catch (_) {
        return false;
    }
}

function pushWebhookLog(entry) {
    webhookLogs.push({
        id: Date.now() + '-' + Math.random().toString(36).slice(2, 8),
        createdAt: new Date().toISOString(),
        ...entry
    });
    if (webhookLogs.length > WEBHOOK_LOG_LIMIT) {
        webhookLogs.shift();
    }
}

function normalizePhoneToJid(phoneOrJid = '') {
    let val = String(phoneOrJid || '').trim();
    if (!val) return '';
    if (val.endsWith('@g.us') || val.endsWith('@s.whatsapp.net')) return val;
    if (val.startsWith('0')) val = '62' + val.slice(1);
    if (/^\d+$/.test(val)) return `${val}@s.whatsapp.net`;
    return '';
}

function loadConfig() {
    try {
        if (!fs.existsSync(CONFIG_FILE)) return { ...DEFAULT_CONFIG };
        const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
        return {
            ...DEFAULT_CONFIG,
            ...raw,
            queueDelayMs: Number(raw.queueDelayMs) || DEFAULT_CONFIG.queueDelayMs,
            autoDeleteUnconnectedHours: Number(raw.autoDeleteUnconnectedHours) || DEFAULT_CONFIG.autoDeleteUnconnectedHours,
            hermesWebhook: {
                ...DEFAULT_CONFIG.hermesWebhook,
                ...(raw.hermesWebhook || {})
            },
            autoUpdate: {
                ...DEFAULT_CONFIG.autoUpdate,
                ...(raw.autoUpdate || {})
            }
        };
    } catch (e) {
        console.error('Gagal membaca config.json', e);
        return { ...DEFAULT_CONFIG };
    }
}

function saveConfig(nextConfig) {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(nextConfig, null, 2));
}

function getWebhookConfig() {
    const cfg = loadConfig();
    return cfg.hermesWebhook || { ...DEFAULT_CONFIG.hermesWebhook };
}

function extractTextFromMessage(message = {}) {
    return (
        message.conversation ||
        message.extendedTextMessage?.text ||
        message.imageMessage?.caption ||
        message.videoMessage?.caption ||
        message.documentMessage?.caption ||
        message.buttonsResponseMessage?.selectedDisplayText ||
        message.listResponseMessage?.title ||
        message.templateButtonReplyMessage?.selectedDisplayText ||
        ''
    ).trim();
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function postToHermesWebhook(payload, webhookConfig) {
    const controller = new AbortController();
    const timeoutMs = Number(webhookConfig.timeoutMs) || 10000;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const payloadString = JSON.stringify(payload);
        const headers = { 'Content-Type': 'application/json' };
        if (webhookConfig.authToken) {
            headers['Authorization'] = `Bearer ${webhookConfig.authToken}`;
            headers['X-Hermes-Token'] = webhookConfig.authToken;
        }
        if (webhookConfig.signatureSecret) {
            const sign = crypto.createHmac('sha256', webhookConfig.signatureSecret).update(payloadString).digest('hex');
            headers['X-Netora-Signature'] = `sha256=${sign}`;
        }

        const response = await fetch(webhookConfig.url, {
            method: 'POST',
            headers,
            body: payloadString,
            signal: controller.signal
        });

        const bodyText = await response.text();
        let parsed = null;
        try { parsed = bodyText ? JSON.parse(bodyText) : null; } catch (_) {}

        return {
            ok: response.ok,
            status: response.status,
            data: parsed,
            raw: bodyText,
            error: null
        };
    } catch (err) {
        return {
            ok: false,
            status: 0,
            data: null,
            raw: '',
            error: err?.message || 'Webhook request failed'
        };
    } finally {
        clearTimeout(timeout);
    }
}

async function postToHermesWebhookWithRetry(payload, webhookConfig) {
    const retryCount = Math.max(0, Number(webhookConfig.retryCount) || 0);
    const retryDelayMs = Math.max(200, Number(webhookConfig.retryDelayMs) || 1200);

    let lastResp = null;
    for (let attempt = 0; attempt <= retryCount; attempt++) {
        lastResp = await postToHermesWebhook(payload, webhookConfig);
        if (lastResp.ok) return { ...lastResp, attempts: attempt + 1 };
        if (attempt < retryCount) {
            await sleep(retryDelayMs * (attempt + 1));
        }
    }

    return { ...(lastResp || { ok: false, status: 0, data: null, raw: '', error: 'Unknown error' }), attempts: retryCount + 1 };
}

app.use(['/api', '/send'], (req, res, next) => {
    const config = loadConfig();
    const AUTH_USER = config.username;
    const AUTH_PASS = config.password;

    const b64auth = (req.headers.authorization || '').split(' ')[1] || '';
    const [login, password] = Buffer.from(b64auth, 'base64').toString().split(':');

    if (login === AUTH_USER && password === AUTH_PASS) {
        return next();
    }

    // Jika gagal, kembalikan 401 tanpa WWW-Authenticate untuk mencegah popup browser bawaan
    res.status(401).json({ error: 'Akses Ditolak. Authentication required.' });
});

// Tempat menyimpan data semua sesi aktif di memori
const sessions = new Map();

// ==========================================
// --- E2EE RETRY MESSAGE STORE (ANTI "WAITING FOR THIS MESSAGE") ---
// ==========================================
const MAX_MESSAGE_CACHE = 5000;
const messageStore = new Map(); // messageId -> proto.IMessage

function saveMessageToStore(id, messageProto) {
    if (!id || !messageProto) return;
    messageStore.set(String(id), messageProto);
    if (messageStore.size > MAX_MESSAGE_CACHE) {
        const oldestKey = messageStore.keys().next().value;
        messageStore.delete(oldestKey);
    }
}

function cleanStaleSessionCache(sessionDir) {
    try {
        if (!fs.existsSync(sessionDir)) return;
        const files = fs.readdirSync(sessionDir);
        const appStateFiles = files.filter(f => f.startsWith('app-state-sync-'));
        if (appStateFiles.length > 50) {
            const sorted = appStateFiles
                .map(f => ({ name: f, time: fs.statSync(path.join(sessionDir, f)).mtimeMs }))
                .sort((a, b) => a.time - b.time);
            const toRemove = sorted.slice(0, sorted.length - 20);
            for (const item of toRemove) {
                try { fs.unlinkSync(path.join(sessionDir, item.name)); } catch (_) {}
            }
        }
    } catch (err) {
        console.warn(`[CleanCache] Gagal membersihkan cache sesi:`, err.message);
    }
}

// ==========================================
// --- MESSAGE QUEUE SYSTEM PER DEVICE ---
// ==========================================
const messageQueues = new Map(); // sessionId -> Array of queue items
const queueWorkers = new Map(); // sessionId -> boolean (is processing)
const queueStats = new Map(); // sessionId -> { totalProcessed, totalFailed, lastProcessedAt }

function getQueue(sessionId) {
    if (!messageQueues.has(sessionId)) {
        messageQueues.set(sessionId, []);
    }
    return messageQueues.get(sessionId);
}

function getQueueStats(sessionId) {
    if (!queueStats.has(sessionId)) {
        queueStats.set(sessionId, { totalProcessed: 0, totalFailed: 0, lastProcessedAt: null });
    }
    return queueStats.get(sessionId);
}

async function processQueue(sessionId) {
    if (queueWorkers.get(sessionId)) return;
    queueWorkers.set(sessionId, true);

    const queue = getQueue(sessionId);
    const stats = getQueueStats(sessionId);
    const cfg = loadConfig();
    const baseDelay = Math.max(500, Number(cfg.queueDelayMs) || 1500);

    try {
        while (queue.length > 0) {
            const session = sessions.get(sessionId);
            if (!session || !session.connected) {
                console.warn(`[Queue:${sessionId}] Device terputus atau sesi tidak aktif. Antrean dijeda (${queue.length} pesan tersisa).`);
                break;
            }

            const item = queue[0];
            try {
                const sentMsg = await session.sock.sendMessage(item.phone, { text: item.message });
                if (sentMsg?.key?.id) {
                    saveMessageToStore(sentMsg.key.id, sentMsg.message || { conversation: item.message });
                }
                stats.totalProcessed++;
                stats.lastProcessedAt = new Date().toISOString();
                queue.shift(); // Selesai, hapus dari antrean
                console.log(`[Queue:${sessionId}] ✅ Pesan terkirim ke ${item.phone} (Sisa antrean: ${queue.length})`);
            } catch (err) {
                item.attempts = (item.attempts || 0) + 1;
                console.error(`[Queue:${sessionId}] ❌ Gagal kirim ke ${item.phone} (Percobaan ${item.attempts}/3):`, err.message);
                if (item.attempts >= 3) {
                    stats.totalFailed++;
                    queue.shift(); // Hapus setelah 3 kali gagal agar tidak macet
                }
            }

            if (queue.length > 0) {
                // Jeda alami + jitter 200-500ms untuk menyerupai pengetikan manusia & hindari deteksi spam WA
                const jitter = Math.floor(Math.random() * 400);
                await sleep(baseDelay + jitter);
            }
        }
    } finally {
        queueWorkers.set(sessionId, false);
    }
}

// Direktori root untuk menyimpan autentikasi masing-masing device
const SESSIONS_DIR = path.join(__dirname, 'sessions');
if (!fs.existsSync(SESSIONS_DIR)) {
    fs.mkdirSync(SESSIONS_DIR);
}

// Fungsi utama untuk menginisialisasi sesi WA baru / me-resume yang sudah ada
async function initSession(sessionId) {
    const sessionDir = path.join(SESSIONS_DIR, sessionId);
    
    // Bersihkan penumpukan file app-state-sync jika terlalu banyak
    cleanStaleSessionCache(sessionDir);

    // Inisialisasi state dari file auth spesifik folder sessionId
    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
    const { version } = await fetchLatestWaWebVersion();

    // Bikin socket
    const sock = makeWASocket({
        version,
        auth: state,
        browser: Browsers.macOS('Desktop'),
        logger: pino({ level: 'error' }),
        syncFullHistory: false, // Cegah download riwayat chat masif yang memicu desync & membesarkan disk
        markOnlineOnConnect: true,
        getMessage: async (key) => {
            if (key?.id && messageStore.has(key.id)) {
                return messageStore.get(key.id);
            }
            return undefined;
        }
    });

    let folderCreatedAt = Date.now();
    try {
        if (fs.existsSync(sessionDir)) {
            const stat = fs.statSync(sessionDir);
            folderCreatedAt = stat.birthtimeMs || stat.mtimeMs || Date.now();
        }
    } catch (_) {}

    const existingSession = sessions.get(sessionId);
    const createdAt = existingSession?.createdAt || folderCreatedAt;
    const disconnectedSince = existingSession?.disconnectedSince || Date.now();

    // Simpan ke memory map
    sessions.set(sessionId, {
        sock: sock,
        qr: null,
        qrUpdatedAt: null,
        connected: false,
        createdAt,
        disconnectedSince
    });

    // Event Listener
    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;
        const currentSession = sessions.get(sessionId);
        if (!currentSession) return;

        if (qr) {
            currentSession.qr = qr;
            currentSession.qrUpdatedAt = Date.now();
            console.log(`[${sessionId}] Menunggu Scan QR Code... (QR updated)`);
        }

        if (connection === 'close') {
            currentSession.connected = false;
            currentSession.qr = null;
            if (!currentSession.disconnectedSince) {
                currentSession.disconnectedSince = Date.now();
            }

            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const isLoggedOut = statusCode === DisconnectReason.loggedOut;

            // 405 = WA menolak koneksi (IP temporarily banned / rate-limited)
            // 403 = Forbidden (IP blocked)
            // Jangan reconnect terus menerus — gunakan exponential backoff
            const isBanned = statusCode === 405 || statusCode === 403;

            if (!currentSession.reconnectCount) currentSession.reconnectCount = 0;
            const delay = isBanned
                ? Math.min(300000, 30000 * Math.pow(2, currentSession.reconnectCount)) // 30s, 60s, 120s, ... max 5 menit
                : 5000; // normal reconnect: 5 detik

            const shouldReconnect = !isLoggedOut;

            if (isBanned) {
                currentSession.reconnectCount++;
                setBanned(statusCode);
                console.log(`[${sessionId}] ⛔ WA menolak koneksi (${statusCode}). Backoff ${Math.round(delay/1000)}s (attempt #${currentSession.reconnectCount})`);
            } else {
                currentSession.reconnectCount = 0;
                console.log(`[${sessionId}] Koneksi terputus (${statusCode ?? 'unknown'}), reconnecting: ${shouldReconnect}`);
            }

            if (shouldReconnect) {
                setTimeout(() => initSession(sessionId), delay);
            } else {
                console.log(`[${sessionId}] Anda telah logout / Sesi Dicabut.`);
                sessions.delete(sessionId);
                fs.rmSync(sessionDir, { recursive: true, force: true });
            }
        } else if (connection === 'open') {
            currentSession.connected = true;
            currentSession.qr = null;
            currentSession.disconnectedSince = null;
            currentSession.reconnectCount = 0;
            clearBanned();
            console.log(`[${sessionId}] ✅ WA Berhasil Terhubung!`);
            if (getQueue(sessionId).length > 0) {
                processQueue(sessionId);
            }
        }
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('messages.upsert', async ({ messages = [] }) => {
        // Simpan semua pesan ke cache memory untuk melayani retry WhatsApp E2EE
        for (const msg of messages) {
            if (msg?.key?.id && msg?.message) {
                saveMessageToStore(msg.key.id, msg.message);
            }
        }

        const webhookConfig = getWebhookConfig();
        if (!webhookConfig.enabled || !webhookConfig.url) return;

        for (const msg of messages) {
            try {
                if (!msg || !msg.message || !msg.key) continue;

                const fromMe = !!msg.key.fromMe;
                if (fromMe && !webhookConfig.sendFromMe) continue;
                if (!fromMe && !webhookConfig.sendIncoming) continue;

                const text = extractTextFromMessage(msg.message);
                if (!text) continue;

                const remoteJid = msg.key.remoteJid || '';
                if (!remoteJid || remoteJid === 'status@broadcast') continue;

                const payload = {
                    event: 'incoming_message',
                    source: 'netora-wa',
                    sessionId,
                    fromMe,
                    remoteJid,
                    senderJid: msg.key.participant || remoteJid,
                    pushName: msg.pushName || null,
                    text,
                    messageId: msg.key.id,
                    timestamp: msg.messageTimestamp || Math.floor(Date.now() / 1000)
                };

                const hookResp = await postToHermesWebhookWithRetry(payload, webhookConfig);
                pushWebhookLog({
                    sessionId,
                    remoteJid,
                    fromMe,
                    requestText: text,
                    ok: hookResp.ok,
                    status: hookResp.status,
                    attempts: hookResp.attempts || 1,
                    error: hookResp.error || null,
                    responsePreview: hookResp.data?.reply || hookResp.data?.message || String(hookResp.raw || '').slice(0, 180)
                });

                if (!hookResp.ok) {
                    console.error(`[${sessionId}] Hermes webhook gagal (${hookResp.status}) ${hookResp.error || ''}`);
                    continue;
                }

                const command = hookResp.data?.command;
                if (webhookConfig.allowCommands && command && typeof command === 'object') {
                    const action = String(command.action || '').toLowerCase();
                    const limitPerMinute = Math.max(5, Number(webhookConfig.rateLimitPerMinute) || 20);

                    if (action === 'send' && command.to && command.message) {
                        if (!checkWebhookRateLimit(`cmd:send:${sessionId}`, limitPerMinute, 60_000)) {
                            console.warn(`[${sessionId}] Command send ditolak (rate limit)`);
                        } else {
                            const toJid = normalizePhoneToJid(command.to);
                            if (toJid) {
                                const queue = getQueue(sessionId);
                                queue.push({
                                    id: Date.now() + '-cmd',
                                    phone: toJid,
                                    message: String(command.message),
                                    attempts: 0,
                                    createdAt: Date.now()
                                });
                                processQueue(sessionId);
                            }
                        }
                    }

                    if (action === 'broadcast' && Array.isArray(command.targets) && command.message) {
                        if (!webhookConfig.commandAllowBroadcast) {
                            console.warn(`[${sessionId}] Command broadcast ditolak (disabled)`);
                        } else if (!checkWebhookRateLimit(`cmd:broadcast:${sessionId}`, Math.max(1, Math.floor(limitPerMinute / 2)), 60_000)) {
                            console.warn(`[${sessionId}] Command broadcast ditolak (rate limit)`);
                        } else {
                            const queue = getQueue(sessionId);
                            for (const target of command.targets) {
                                const jid = normalizePhoneToJid(target);
                                if (!jid) continue;
                                queue.push({
                                    id: Date.now() + '-' + Math.random().toString(36).slice(2, 6),
                                    phone: jid,
                                    message: String(command.message),
                                    attempts: 0,
                                    createdAt: Date.now()
                                });
                            }
                            processQueue(sessionId);
                        }
                    }
                }

                if (!webhookConfig.autoReply || fromMe) continue;

                const aiReply = hookResp.data?.reply || hookResp.data?.message || hookResp.data?.data?.reply;
                if (!aiReply || typeof aiReply !== 'string' || !aiReply.trim()) continue;

                const aiSent = await sock.sendMessage(remoteJid, { text: aiReply.trim() });
                if (aiSent?.key?.id) {
                    saveMessageToStore(aiSent.key.id, aiSent.message || { conversation: aiReply.trim() });
                }
            } catch (err) {
                pushWebhookLog({
                    sessionId,
                    remoteJid: msg?.key?.remoteJid || null,
                    fromMe: !!msg?.key?.fromMe,
                    requestText: extractTextFromMessage(msg?.message || {}),
                    ok: false,
                    status: 0,
                    attempts: 1,
                    error: err?.message || 'Unknown processing error'
                });
                console.error(`[${sessionId}] Error proses Hermes webhook:`, err.message);
            }
        }
    });
}

// ==========================================
// --- BAN GUARD: DETEKSI IP BAN WA ---
// ==========================================
function loadBanState() {
    try {
        if (fs.existsSync(BAN_STATE_FILE)) {
            const data = JSON.parse(fs.readFileSync(BAN_STATE_FILE, 'utf8'));
            // Jika ban tersimpan > 6 jam lalu, anggap sudah expired
            if (data.since && (Date.now() - new Date(data.since).getTime()) > 6 * 60 * 60 * 1000) {
                fs.unlinkSync(BAN_STATE_FILE);
                return { banned: false, since: null, lastCode: null, clearTimer: null };
            }
            return { ...data, clearTimer: null };
        }
    } catch (_) {}
    return { banned: false, since: null, lastCode: null, clearTimer: null };
}

function saveBanState() {
    try {
        fs.writeFileSync(BAN_STATE_FILE, JSON.stringify({
            banned: banState.banned,
            since: banState.since,
            lastCode: banState.lastCode,
        }));
    } catch (_) {}
}

const banState = loadBanState();
if (banState.banned) {
    console.log(`[BanGuard] ⚠️  Memuat ban state dari disk: masih banned sejak ${banState.since} (kode ${banState.lastCode})`);
}

function setBanned(code) {
    banState.banned = true;
    banState.lastCode = code;
    if (!banState.since) banState.since = new Date().toISOString();
    saveBanState();
    if (banState.clearTimer) clearTimeout(banState.clearTimer);
    banState.clearTimer = setTimeout(() => {
        banState.banned = false;
        banState.since = null;
        banState.lastCode = null;
        banState.clearTimer = null;
        saveBanState();
        console.log('[BanGuard] ⏰ 10 menit tanpa 405 — ban state di-clear otomatis.');
    }, 10 * 60 * 1000);
}

function clearBanned() {
    if (banState.clearTimer) clearTimeout(banState.clearTimer);
    banState.banned = false;
    banState.since = null;
    banState.lastCode = null;
    banState.clearTimer = null;
    saveBanState();
    console.log('[BanGuard] ✅ Koneksi berhasil — ban state di-clear.');
}

// ==========================================
// --- HELPER CEK STATUS REGISTRASI SESI ---
// ==========================================
function isSessionRegistered(sessionDir) {
    try {
        const credsFile = path.join(sessionDir, 'creds.json');
        if (!fs.existsSync(credsFile)) return false;
        const creds = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
        // Sesi yang sudah scan QR memiliki creds.me ({ id, name }), atau creds.registered === true
        return !!(creds.me || creds.registered);
    } catch (_) {
        return false;
    }
}

// ==========================================
// --- AUTO-DELETE STALE SESSIONS (> 24 JAM BELUM SCAN QR / TIDAK TERHUBUNG) ---
// ==========================================
function cleanupStaleSessions() {
    const cfg = loadConfig();
    const maxHours = Number(cfg.autoDeleteUnconnectedHours) || 24;
    const maxAgeMs = maxHours * 60 * 60 * 1000;
    const now = Date.now();

    let cleanedCount = 0;

    // 1. Periksa sesi yang aktif di memori
    sessions.forEach((session, sessionId) => {
        if (!session) return;
        const sessionDir = path.join(SESSIONS_DIR, sessionId);
        const isRegistered = isSessionRegistered(sessionDir);

        // Hanya bersihkan sesi yang BELUM PERNAH scan QR / belum terdaftar dan umurnya > maxHours
        if (!isRegistered) {
            const sessionAge = now - (session.createdAt || now);
            if (sessionAge > maxAgeMs) {
                console.log(`[AutoCleanup] 🗑️ Menghapus sesi belum scan QR [${sessionId}] (> ${maxHours} jam).`);
                try {
                    if (session.sock) {
                        session.sock.ev.removeAllListeners('connection.update');
                        if (session.sock.ws) session.sock.ws.close();
                    }
                } catch (_) {}

                sessions.delete(sessionId);
                if (fs.existsSync(sessionDir)) {
                    try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch (_) {}
                }
                cleanedCount++;
            }
        }
    });

    // 2. Periksa folder sesi di disk yang belum terdaftar dan umurnya > maxHours
    try {
        if (fs.existsSync(SESSIONS_DIR)) {
            const dirs = fs.readdirSync(SESSIONS_DIR);
            for (const dir of dirs) {
                const dirPath = path.join(SESSIONS_DIR, dir);
                const stat = fs.statSync(dirPath);
                if (stat.isDirectory()) {
                    const isRegistered = isSessionRegistered(dirPath);
                    const dirAgeMs = now - (stat.birthtimeMs || stat.mtimeMs || now);
                    if (!isRegistered && dirAgeMs > maxAgeMs) {
                        console.log(`[AutoCleanup] 🗑️ Menghapus folder sesi belum scan QR [${dir}] (> ${maxHours} jam).`);
                        const s = sessions.get(dir);
                        if (s && s.sock) {
                            try {
                                s.sock.ev.removeAllListeners('connection.update');
                                if (s.sock.ws) s.sock.ws.close();
                            } catch (_) {}
                        }
                        sessions.delete(dir);
                        try { fs.rmSync(dirPath, { recursive: true, force: true }); } catch (_) {}
                        cleanedCount++;
                    }
                }
            }
        }
    } catch (err) {
        console.error('[AutoCleanup] Gagal memindai direktori sesi:', err.message);
    }

    if (cleanedCount > 0) {
        console.log(`[AutoCleanup] Selesai: ${cleanedCount} sesi kedaluwarsa berhasil dibersihkan.`);
    }
    return cleanedCount;
}

// Fungsi untuk me-resume semua sesi yang tersimpan di disk saat server Node di-restart
function resumeAllSessions() {
    console.log('Membaca sesi tersimpan...');
    const cfg = loadConfig();
    const maxHours = Number(cfg.autoDeleteUnconnectedHours) || 24;
    const maxAgeMs = maxHours * 60 * 60 * 1000;
    const now = Date.now();

    const dirs = fs.readdirSync(SESSIONS_DIR);
    dirs.forEach(dir => {
        const dirPath = path.join(SESSIONS_DIR, dir);
        const stat = fs.statSync(dirPath);
        if (stat.isDirectory()) {
            // Hanya hapus sesi yang belum pernah scan QR dan umurnya > 24 jam
            const isRegistered = isSessionRegistered(dirPath);
            const dirAgeMs = now - (stat.birthtimeMs || stat.mtimeMs || now);
            if (!isRegistered && dirAgeMs > maxAgeMs) {
                console.log(`[Startup] 🗑️ Menghapus sesi kedaluwarsa belum scan QR: ${dir}`);
                try { fs.rmSync(dirPath, { recursive: true, force: true }); } catch (_) {}
                return;
            }

            console.log(`Menghidupkan ulang sesi: ${dir}`);
            initSession(dir);
        }
    });
}
resumeAllSessions();

// Jalankan auto-cleanup periodik setiap 1 jam
setInterval(cleanupStaleSessions, 60 * 60 * 1000);
// Jalankan pengecekan pertama 30 detik setelah startup
setTimeout(cleanupStaleSessions, 30 * 1000);


// ==========================================
// --- ENDPOINTS REST API (MULTI-DEVICE) ---
// ==========================================

// 1. Memulai Sesi Baru (Men-generate QR)
app.post('/api/session/start', (req, res) => {
    const { sessionId } = req.body;

    if (!sessionId) {
        return res.status(400).json({ status: false, message: 'Parameter sessionId wajib diisi' });
    }

    const regex = /^[a-z0-9\-]+$/;
    if (!regex.test(sessionId)) {
        return res.status(400).json({ status: false, message: 'Sesi ID hanya boleh berisi huruf kecil, angka, dan tanda strip (-).' });
    }

    if (sessions.has(sessionId)) {
        return res.status(400).json({ status: false, message: `Sesi ${sessionId} sudah aktif atau dalam proses.` });
    }

    // Ban guard: jangan buat sesi baru saat IP kena ban WA
    if (banState.banned) {
        return res.status(503).json({
            status: false,
            banned: true,
            message: `Server WA Gateway sedang dalam masa ban sementara dari WhatsApp (kode ${banState.lastCode}). Harap tunggu beberapa saat lalu coba lagi.`,
            since: banState.since,
        });
    }

    initSession(sessionId);
    res.json({ status: true, message: `Proses inisialisasi sesi [${sessionId}] dimulai. Silakan hit endpoint /api/qr untuk melihat QR Code.` });
});

// 2. Cek Status Sesi
app.get('/api/status', (req, res) => {
    const { sessionId } = req.query;
    
    if (!sessionId) return res.status(400).json({ status: false, message: 'Parameter ?sessionId= wajib disematkan' });

    const session = sessions.get(sessionId);
    if (!session) {
        return res.status(404).json({ status: false, message: 'Sesi tidak ditemukan atau belum dimulai.' });
    }

    res.json({
        sessionId: sessionId,
        status: session.connected ? 'Connected' : 'Disconnected',
    });
});

// 3. Tampilkan QR (Ambil string base64 qr)
app.get('/api/qr', (req, res) => {
    const { sessionId } = req.query;

    if (!sessionId) return res.status(400).json({ status: false, message: 'Parameter ?sessionId= wajib disematkan' });

    const session = sessions.get(sessionId);
    if (!session) return res.status(404).json({ status: false, message: 'Sesi tidak ditemukan.' });

    if (session.connected) {
        return res.json({ status: 'Connected', message: 'Sesi sudah terhubung, tidak butuh scan.' });
    }

    if (session.qr) {
        res.json({ status: 'Scan', qr_string: session.qr, qrUpdatedAt: session.qrUpdatedAt });
    } else {
        res.json({ status: 'Waiting', message: 'Sedang men-generate QR Code...' });
    }
});

// 4. Kirim Pesan Multi-Device (Mendukung JSON dan URL-Encoded dengan Antrean)
app.post(['/api/send', '/send/message'], async (req, res) => {
    // Dukung parameter dari body maupun query string (kompatibilitas MikroTik lama)
    const sessionId = req.body.sessionId || req.query.sessionId || req.query.device_id;
    const phone = req.body.phone || req.query.phone;
    const message = req.body.message || req.query.message;

    if (!sessionId || !phone || !message) {
        return res.status(400).json({ status: false, message: 'Parameter sessionId/device_id, phone, dan message wajib diisi!' });
    }

    const session = sessions.get(sessionId);
    if (!session || !session.connected) {
        return res.status(503).json({ status: false, message: `Device [${sessionId}] belum terkoneksi / terputus.` });
    }

    const formattedPhone = normalizePhoneToJid(phone);
    if (!formattedPhone) {
        return res.status(400).json({ status: false, message: 'Format phone/JID tidak valid.' });
    }

    const queue = getQueue(sessionId);
    const MAX_QUEUE_LIMIT = 5000;
    if (queue.length >= MAX_QUEUE_LIMIT) {
        return res.status(429).json({ status: false, message: `Antrean device [${sessionId}] penuh (${queue.length} pesan). Silakan coba beberapa saat lagi.` });
    }

    const jobId = Date.now() + '-' + Math.random().toString(36).slice(2, 7);
    queue.push({
        id: jobId,
        phone: formattedPhone,
        message: String(message),
        attempts: 0,
        createdAt: Date.now()
    });

    // Jalankan background worker antrean
    processQueue(sessionId);

    // Respon instan agar pemanggil (Laravel, MikroTik, cURL) tidak timeout saat burst request
    res.json({
        status: true,
        message: `Pesan berhasil dimasukkan ke antrean [${sessionId}]!`,
        queueId: jobId,
        queuePosition: queue.length
    });
});

// 4.1 Monitoring & Status Antrean
app.get('/api/queue/status', (req, res) => {
    const { sessionId } = req.query;
    if (!sessionId) {
        const summary = {};
        messageQueues.forEach((q, sid) => {
            const stats = getQueueStats(sid);
            summary[sid] = {
                pending: q.length,
                isProcessing: !!queueWorkers.get(sid),
                totalProcessed: stats.totalProcessed,
                totalFailed: stats.totalFailed,
                lastProcessedAt: stats.lastProcessedAt
            };
        });
        return res.json({ status: true, data: summary });
    }

    const queue = getQueue(sessionId);
    const stats = getQueueStats(sessionId);
    res.json({
        status: true,
        sessionId,
        pending: queue.length,
        isProcessing: !!queueWorkers.get(sessionId),
        totalProcessed: stats.totalProcessed,
        totalFailed: stats.totalFailed,
        lastProcessedAt: stats.lastProcessedAt
    });
});

// 4.2 Bersihkan Antrean (Emergency Clear)
app.post('/api/queue/clear', (req, res) => {
    const { sessionId } = req.body;
    if (!sessionId) return res.status(400).json({ status: false, message: 'Parameter sessionId wajib diisi' });

    if (messageQueues.has(sessionId)) {
        const count = messageQueues.get(sessionId).length;
        messageQueues.set(sessionId, []);
        return res.json({ status: true, message: `Antrean [${sessionId}] sebanyak ${count} pesan berhasil dikosongkan.` });
    }
    res.json({ status: true, message: `Antrean [${sessionId}] kosong.` });
});

// 4.5 Ambil Data Grup dari Device
app.get('/api/groups', async (req, res) => {
    const { sessionId } = req.query;
    if (!sessionId) return res.status(400).json({ status: false, message: 'Parameter ?sessionId= wajib disematkan' });

    const session = sessions.get(sessionId);
    if (!session || !session.connected) return res.status(503).json({ status: false, message: 'Device belum terkoneksi.' });

    try {
        const groups = await session.sock.groupFetchAllParticipating();
        const groupList = Object.values(groups).map(g => ({ id: g.id, name: g.subject }));
        res.json({ status: true, data: groupList });
    } catch (error) {
        console.error('Error fetching groups:', error);
        res.status(500).json({ status: false, message: 'Gagal mengambil data grup.', error: error.message });
    }
});

// 5. Get All Sessions (Untuk UI Dashboard)
app.get('/api/sessions', (req, res) => {
    const allSessions = [];
    sessions.forEach((session, sessionId) => {
        let phone = null;
        let name = null;
        if (session.sock && session.sock.user) {
            // sock.user.id format: "62812345678:12@s.whatsapp.net"
            phone = session.sock.user.id.split(':')[0].split('@')[0];
            name = session.sock.user.name || null;
        }
        allSessions.push({
            sessionId: sessionId,
            status: session.connected ? 'Connected' : 'Disconnected',
            hasQr: !!session.qr,
            phone: phone,
            name: name
        });
    });
    res.json({ status: true, data: allSessions });
});

// 6. Pengaturan Ganti Akun Login (Dinamic Auth)
app.post('/api/settings/auth', (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) {
        return res.status(400).json({ status: false, message: 'Username dan Password tidak boleh kosong!' });
    }

    try {
        const current = loadConfig();
        const configData = {
            ...current,
            username,
            password
        };
        saveConfig(configData);
        res.json({ status: true, message: 'Kredensial berhasil diperbarui. Halaman akan dimuat ulang, silakan login dengan akun baru Anda.' });
    } catch (error) {
        res.status(500).json({ status: false, message: 'Gagal menyimpan konfigurasi.', error: error.message });
    }
});
// 7. Pengaturan Integrasi Hermes Webhook
app.get('/api/settings/hermes-webhook', (req, res) => {
    try {
        const webhook = getWebhookConfig();
        res.json({ status: true, data: webhook });
    } catch (error) {
        res.status(500).json({ status: false, message: 'Gagal membaca pengaturan webhook.', error: error.message });
    }
});

app.post('/api/settings/hermes-webhook', (req, res) => {
    try {
        const {
            enabled,
            url,
            authToken,
            signatureSecret,
            allowedIps,
            timeoutMs,
            retryCount,
            retryDelayMs,
            rateLimitPerMinute,
            sendIncoming,
            sendFromMe,
            autoReply,
            allowCommands,
            commandAllowBroadcast
        } = req.body || {};

        const current = loadConfig();
        const nextWebhook = {
            ...current.hermesWebhook,
            enabled: !!enabled,
            url: String(url || '').trim(),
            authToken: String(authToken || '').trim(),
            signatureSecret: String(signatureSecret || '').trim(),
            allowedIps: Array.isArray(allowedIps)
                ? allowedIps.map(ip => String(ip || '').trim()).filter(Boolean)
                : String(allowedIps || '').split(',').map(ip => ip.trim()).filter(Boolean),
            timeoutMs: Number(timeoutMs) > 0 ? Number(timeoutMs) : current.hermesWebhook.timeoutMs,
            retryCount: Number.isFinite(Number(retryCount)) ? Math.max(0, Math.min(5, Number(retryCount))) : (current.hermesWebhook.retryCount ?? 2),
            retryDelayMs: Number(retryDelayMs) > 0 ? Math.max(200, Number(retryDelayMs)) : (current.hermesWebhook.retryDelayMs ?? 1200),
            rateLimitPerMinute: Number(rateLimitPerMinute) > 0 ? Math.max(5, Math.min(120, Number(rateLimitPerMinute))) : (current.hermesWebhook.rateLimitPerMinute ?? 20),
            sendIncoming: typeof sendIncoming === 'boolean' ? sendIncoming : current.hermesWebhook.sendIncoming,
            sendFromMe: typeof sendFromMe === 'boolean' ? sendFromMe : current.hermesWebhook.sendFromMe,
            autoReply: typeof autoReply === 'boolean' ? autoReply : current.hermesWebhook.autoReply,
            allowCommands: typeof allowCommands === 'boolean' ? allowCommands : (current.hermesWebhook.allowCommands ?? true),
            commandAllowBroadcast: typeof commandAllowBroadcast === 'boolean' ? commandAllowBroadcast : (current.hermesWebhook.commandAllowBroadcast ?? false)
        };

        if (nextWebhook.enabled && !nextWebhook.url) {
            return res.status(400).json({ status: false, message: 'Webhook URL wajib diisi saat mode aktif.' });
        }

        if (nextWebhook.url && !/^https?:\/\//i.test(nextWebhook.url)) {
            return res.status(400).json({ status: false, message: 'Webhook URL harus diawali http:// atau https://' });
        }

        const nextConfig = {
            ...current,
            hermesWebhook: nextWebhook
        };
        saveConfig(nextConfig);

        res.json({ status: true, message: 'Pengaturan Hermes webhook berhasil disimpan.', data: nextWebhook });
    } catch (error) {
        res.status(500).json({ status: false, message: 'Gagal menyimpan pengaturan webhook.', error: error.message });
    }
});

app.post('/api/settings/hermes-webhook/test', async (req, res) => {
    try {
        const webhookConfig = getWebhookConfig();
        if (!webhookConfig.url) {
            return res.status(400).json({ status: false, message: 'Webhook URL belum diisi.' });
        }

        const callerIp = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').toString().split(',')[0].trim();
        if (Array.isArray(webhookConfig.allowedIps) && webhookConfig.allowedIps.length > 0) {
            const matchIp = webhookConfig.allowedIps.includes(callerIp);
            if (!matchIp) {
                return res.status(403).json({ status: false, message: `IP ${callerIp} tidak diizinkan untuk test webhook.` });
            }
        }

        const payload = {
            event: 'test_ping',
            source: 'netora-wa',
            sessionId: req.body?.sessionId || null,
            text: req.body?.text || 'PING TEST dari NETORA WA Gateway',
            timestamp: Math.floor(Date.now() / 1000)
        };
        const hookResp = await postToHermesWebhookWithRetry(payload, webhookConfig);
        pushWebhookLog({
            sessionId: payload.sessionId,
            remoteJid: null,
            fromMe: true,
            requestText: payload.text,
            ok: hookResp.ok,
            status: hookResp.status,
            attempts: hookResp.attempts || 1,
            error: hookResp.error || null,
            responsePreview: hookResp.data?.reply || hookResp.data?.message || String(hookResp.raw || '').slice(0, 180),
            isTest: true
        });

        res.status(hookResp.ok ? 200 : 502).json({
            status: hookResp.ok,
            message: hookResp.ok ? 'Webhook Hermes terhubung.' : 'Webhook Hermes gagal diakses.',
            webhookStatus: hookResp.status,
            attempts: hookResp.attempts || 1,
            error: hookResp.error || null,
            data: hookResp.data,
            raw: hookResp.raw
        });
    } catch (error) {
        res.status(500).json({ status: false, message: 'Gagal test webhook.', error: error.message });
    }
});

app.get('/api/settings/hermes-webhook/logs', (req, res) => {
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
    const data = webhookLogs.slice(-limit).reverse();
    res.json({ status: true, total: webhookLogs.length, data });
});

// 8. Logout Sesi (Cabut Akses)
app.post('/api/session/logout', async (req, res) => {
    const { sessionId } = req.body;
    if (!sessionId) return res.status(400).json({ status: false, message: 'Parameter sessionId wajib diisi' });

    const session = sessions.get(sessionId);
    if (!session) {
        const sessionDir = path.join(SESSIONS_DIR, sessionId);
        if (fs.existsSync(sessionDir)) fs.rmSync(sessionDir, { recursive: true, force: true });
        return res.status(404).json({ status: false, message: 'Sesi tidak ditemukan' });
    }

    try {
        if (session.sock) await session.sock.logout();
        res.json({ status: true, message: `Berhasil logout sesi [${sessionId}].` });
    } catch (e) {
        sessions.delete(sessionId);
        const sessionDir = path.join(SESSIONS_DIR, sessionId);
        if (fs.existsSync(sessionDir)) fs.rmSync(sessionDir, { recursive: true, force: true });
        res.json({ status: true, message: `Sesi [${sessionId}] dipaksa berhenti dan dihapus.` });
    }
});

// 8. Reconnect Sesi (Mulai Ulang WS)
app.post('/api/session/reconnect', (req, res) => {
    const { sessionId } = req.body;
    if (!sessionId) return res.status(400).json({ status: false, message: 'Parameter sessionId wajib diisi' });

    const session = sessions.get(sessionId);
    if (!session) return res.status(404).json({ status: false, message: 'Sesi tidak ditemukan' });

    try {
        if (session.sock && session.sock.ws) session.sock.ws.close();
        res.json({ status: true, message: `Mencoba menghubungkan ulang sesi [${sessionId}]...` });
    } catch (e) {
        res.status(500).json({ status: false, message: 'Gagal menghubungkan ulang.', error: e.message });
    }
});

// 8.1 Repair Sesi (Bersihkan cache kunci chat desync tanpa logout creds)
app.post('/api/session/repair', (req, res) => {
    const { sessionId } = req.body;
    if (!sessionId) return res.status(400).json({ status: false, message: 'Parameter sessionId wajib diisi' });

    const sessionDir = path.join(SESSIONS_DIR, sessionId);
    if (!fs.existsSync(sessionDir)) {
        return res.status(404).json({ status: false, message: 'Direktori sesi tidak ditemukan' });
    }

    try {
        const session = sessions.get(sessionId);
        if (session && session.sock) {
            session.sock.ev.removeAllListeners('connection.update');
            if (session.sock.ws) session.sock.ws.close();
        }
        sessions.delete(sessionId);

        // Hapus session-*.json (ratchet kunci chat yang desync) dan app-state-sync-*.json
        // Pertahankan creds.json agar device tidak logout
        const files = fs.readdirSync(sessionDir);
        let cleaned = 0;
        for (const file of files) {
            if (file.startsWith('session-') || file.startsWith('app-state-sync-')) {
                try {
                    fs.unlinkSync(path.join(sessionDir, file));
                    cleaned++;
                } catch (_) {}
            }
        }

        console.log(`[Repair:${sessionId}] Membersihkan ${cleaned} cache kunci chat desync, menghubungkan ulang...`);
        setTimeout(() => initSession(sessionId), 1500);

        res.json({
            status: true,
            message: `Sesi [${sessionId}] berhasil diperbaiki (${cleaned} cache kunci dibersihkan). Menghubungkan ulang...`
        });
    } catch (e) {
        res.status(500).json({ status: false, message: 'Gagal mereparasi sesi.', error: e.message });
    }
});

// 9. Delete Sesi (Hapus Paksa)
app.post('/api/session/delete', (req, res) => {
    const { sessionId } = req.body;
    if (!sessionId) return res.status(400).json({ status: false, message: 'Parameter sessionId wajib diisi' });

    try {
        const session = sessions.get(sessionId);
        if (session && session.sock) {
            session.sock.ev.removeAllListeners('connection.update');
            if(session.sock.ws) session.sock.ws.close();
        }
        
        sessions.delete(sessionId);
        const sessionDir = path.join(SESSIONS_DIR, sessionId);
        if (fs.existsSync(sessionDir)) fs.rmSync(sessionDir, { recursive: true, force: true });

        res.json({ status: true, message: `Sesi [${sessionId}] berhasil dihapus permanen.` });
    } catch (e) {
        res.status(500).json({ status: false, message: 'Gagal menghapus sesi.', error: e.message });
    }
});

// 9.1 Bersihkan Sesi Kedaluwarsa Manual (> 24 jam belum terhubung)
app.post('/api/sessions/cleanup', (req, res) => {
    try {
        const cleanedCount = cleanupStaleSessions();
        res.json({
            status: true,
            message: `Pembersihan sesi kedaluwarsa selesai. ${cleanedCount} sesi berhasil dibersihkan.`,
            cleanedCount
        });
    } catch (e) {
        res.status(500).json({ status: false, message: 'Gagal menjalankan pembersihan sesi.', error: e.message });
    }
});

// ==========================================
// --- SYSTEM UPDATE API ---
// ==========================================
const BAILEYS_PKG = '@whiskeysockets/baileys';
const NPM_VIEW_TIMEOUT_MS = 15000;

function installedBaileysVersion() {
    try {
        return require(`${BAILEYS_PKG}/package.json`).version;
    } catch (e) {
        console.error('[System] Gagal baca versi Baileys:', e.message);
        return null;
    }
}

// Versi terbaru dalam major 6.x (7.x masih RC dan breaking)
function latestBaileysVersion(cb) {
    exec(`npm view ${BAILEYS_PKG}@^6 version --json`, { timeout: NPM_VIEW_TIMEOUT_MS }, (err, stdout) => {
        if (err) return cb(null);
        try {
            const parsed = JSON.parse(stdout);
            cb(Array.isArray(parsed) ? parsed[parsed.length - 1] : parsed);
        } catch (e) {
            cb(null);
        }
    });
}

app.get('/api/system/check-update', (req, res) => {
    const cfg = loadConfig();
    const branch = cfg.autoUpdate?.branch || 'main';

    exec(`git fetch origin && git rev-list HEAD...origin/${branch} --count`, { timeout: NPM_VIEW_TIMEOUT_MS }, (err, stdout) => {
        const base = { version: APP_VERSION, commit: APP_COMMIT, branch };
        const count = err ? 0 : (parseInt(stdout.trim(), 10) || 0);
        const gitError = err ? err.message : undefined;

        latestBaileysVersion((latest) => {
            const installed = installedBaileysVersion();
            const baileysOutdated = !!(installed && latest && installed !== latest);
            res.json({
                ...base,
                available: count > 0 || baileysOutdated,
                commits_behind: count,
                baileys: { installed, latest, outdated: baileysOutdated },
                ...(gitError && { error: gitError }),
            });
        });
    });
});

app.get('/api/system/ban-status', (req, res) => {
    res.json({
        status: true,
        banned: banState.banned,
        since: banState.since,
        code: banState.lastCode,
        message: banState.banned
            ? `IP server sedang di-ban sementara oleh WhatsApp (kode ${banState.lastCode}). QR tidak bisa di-generate. Harap tunggu beberapa saat.`
            : 'Server normal, tidak ada ban aktif.',
    });
});

app.get('/api/system/version', (req, res) => {
    const cfg = loadConfig();
    res.json({
        status: true,
        version: APP_VERSION,
        commit: APP_COMMIT,
        branch: cfg.autoUpdate?.branch || 'main'
    });
});

app.post('/api/system/trigger-update', (req, res) => {
    const cfg = loadConfig();
    const branch = cfg.autoUpdate?.branch || 'main';

    // Respond first to avoid frontend timeout
    res.json({ success: true, message: `Update triggered from branch ${branch}, system will restart...` });
    
    setTimeout(() => {
        console.log('[System] Triggering Auto-Update...');
        exec(`git pull origin ${branch} && npm install --omit=dev && npm update @whiskeysockets/baileys --omit=dev && pm2 restart netora-wa`, (err, stdout, stderr) => {
            if (err) console.error('[System] Auto-Update failed:', err);
            else console.log('[System] Auto-Update success:', stdout);
        });
    }, 2000);
});

const PORT = 3000;
app.listen(PORT, () => {
    console.log(`🚀 WA Gateway (Multi-Device) berjalan di http://localhost:${PORT}`);
});
