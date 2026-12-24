const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const fs = require('fs');
const nodemailer = require('nodemailer');
const { startGoldEngine } = require('./gold-engine');
const { attachLbankTrading } = require('./lbank-trade');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

const PORT = process.env.PORT || 3000;

// ═══════════════════════════
// CONFIG (SEGURO CON VARIABLES DE ENTORNO)
// ═══════════════════════════
const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID; // id del canal VIP (-100...), configurar en Render
const ADMIN_EMAIL = 'miguel.tradingm@gmail.com';
const ADMIN_SECRET = process.env.ADMIN_SECRET || 'cryptomike_admin_2026';

// NUEVO: buzón de la web (Google Apps Script)
const SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbyMKxaRS1yI9GCPXOVXywzr3cm8B-TIsVZILD2C35c2BOWlbe2YiK6LN-JJEzP68BXmPw/exec';
const CLAVE_CONTRASENA = process.env.CLAVE_CONTRASENA || '';

const DATA_FILE = '/tmp/cryptomike_users.json';

// ═══════════════════════════
// UTILIDADES
// ═══════════════════════════
function loadUsers() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    }
  } catch(e) {}
  return [];
}

function saveUsers(users) {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(users, null, 2));
  } catch(e) {
    console.error('Error saving users:', e.message);
  }
}

// ═══════════════════════════
// SISTEMA DE CONTRASEÑA AUTOMÁTICA
// ═══════════════════════════
function getCurrentPassword() {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const day = now.getDate();
  const period = day <= 15 ? 1 : 2;
  
  const seed = `cryptomike_${year}_${month}_${period}_vip2026`;
  const hash = crypto.createHash('sha256').update(seed).digest('hex');
  
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const numbers = '23456789';
  let pass = '';
  for (let i = 0; i < 4; i++) pass += letters[parseInt(hash.substring(i*2, i*2+2), 16) % letters.length];
  for (let i = 4; i < 8; i++) pass += numbers[parseInt(hash.substring(i*2, i*2+2), 16) % numbers.length];
  
  return pass;
}

function getPasswordExpiry() {
  const now = new Date();
  const day = now.getDate();
  const year = now.getFullYear();
  const month = now.getMonth();
  
  if (day <= 15) {
    return new Date(year, month, 16, 0, 0, 0);
  } else {
    return new Date(year, month + 1, 1, 0, 0, 0);
  }
}

function getDaysUntilExpiry() {
  const expiry = getPasswordExpiry();
  const now = new Date();
  const diff = expiry - now;
  return Math.ceil(diff / (1000 * 60 * 60 * 24));
}

// ═══════════════════════════
// NOTIFICACIONES
// ═══════════════════════════
// Señales de trading → canal VIP (y tema "Señales" si TELEGRAM_THREAD_ID está puesto).
// Foto de señal (PNG) con texto como pie → canal VIP, igual que sendTelegram.
function sendTelegramFoto(png, caption) {
  if (!TELEGRAM_TOKEN || !TELEGRAM_CHAT_ID) return sendTelegram(caption);
  const boundary = '----cmSenal' + Date.now();
  const campo = (nombre, valor) => `--${boundary}\r\nContent-Disposition: form-data; name="${nombre}"\r\n\r\n${valor}\r\n`;
  const partes = [
    Buffer.from(campo('chat_id', TELEGRAM_CHAT_ID) + campo('caption', caption) + campo('parse_mode', 'HTML') +
      (process.env.TELEGRAM_THREAD_ID ? campo('message_thread_id', process.env.TELEGRAM_THREAD_ID) : '') +
      `--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="senal.png"\r\nContent-Type: image/png\r\n\r\n`),
    png,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ];
  const cuerpo = Buffer.concat(partes);
  return new Promise((resolve) => {
    const req = https.request({
      hostname: 'api.telegram.org', path: `/bot${TELEGRAM_TOKEN}/sendPhoto`, method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': cuerpo.length },
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode !== 200) console.error('[TG] sendPhoto falló:', res.statusCode, data.slice(0, 200));
        resolve(data);
      });
    });
    req.on('error', (err) => { console.error('[TG] Error enviando foto:', err.message); resolve(null); });
    req.write(cuerpo); req.end();
  });
}

// Avisos de administración (admin: true) → chat privado del admin (TELEGRAM_ADMIN_CHAT_ID).
// Así la contraseña y los datos de usuarios nunca llegan al canal de suscriptores.
function sendTelegram(message, { admin = false } = {}) {
  if (!TELEGRAM_TOKEN) {
    console.warn('⚠️ TELEGRAM_TOKEN no configurado en las variables de entorno de Render.');
    return Promise.resolve(null);
  }
  const chatId = admin ? process.env.TELEGRAM_ADMIN_CHAT_ID : TELEGRAM_CHAT_ID;
  const thread = admin ? null : process.env.TELEGRAM_THREAD_ID;
  if (!chatId) {
    console.warn(`⚠️ ${admin ? 'TELEGRAM_ADMIN_CHAT_ID' : 'TELEGRAM_CHAT_ID'} no configurado: no se envía el mensaje.`);
    return Promise.resolve(null);
  }

  const text = encodeURIComponent(message);
  const url = `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage?chat_id=${chatId}&text=${text}&parse_mode=HTML${thread ? `&message_thread_id=${thread}` : ''}`;

  return new Promise((resolve) => {
    https.get(url, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (e) { json = null; }
        if (json && json.ok) {
          console.log('[TG] Mensaje enviado al chat.');
        } else {
          console.error(`[TG] Telegram rechazó el mensaje (HTTP ${res.statusCode}): ${json && json.description ? json.description : data.slice(0, 200)}`);
        }
        resolve(data);
      });
    }).on('error', (err) => {
      console.error('[TG] Error de conexión con Telegram:', err.message);
      resolve(null);
    });
  });
}

// NUEVO: envía la contraseña al script de la web (sigue redirecciones de Google)
function publicarContrasenaWeb(pass) {
  if (!CLAVE_CONTRASENA) {
    console.warn('⚠️ CLAVE_CONTRASENA no configurada en Render. No se sube a la web.');
    return Promise.resolve(null);
  }
  const url = `${SCRIPT_URL}?accion=contrasena&clave=${encodeURIComponent(CLAVE_CONTRASENA)}&texto=${encodeURIComponent(pass)}`;

  function pedir(u, saltos) {
    return new Promise((resolve) => {
      https.get(u, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && saltos > 0) {
          res.resume();
          return resolve(pedir(res.headers.location, saltos - 1));
        }
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => resolve(data));
      }).on('error', (err) => {
        console.error('Error subiendo contraseña a la web:', err.message);
        resolve(null);
      });
    });
  }
  return pedir(url, 5);
}

// NUEVO: envía cada señal del motor SMC-LB a la hoja Senales de la web
const SENALES_CLAVE = process.env.SENALES_CLAVE || '';
function enviarSenalWeb(texto) {
  if (!SENALES_CLAVE) {
    console.warn('⚠️ SENALES_CLAVE no configurada: la señal no llega a la web.');
    return Promise.resolve(null);
  }
  const url = `${SCRIPT_URL}?accion=senal&clave=${encodeURIComponent(SENALES_CLAVE)}&texto=${encodeURIComponent(texto)}`;

  function pedir(u, saltos) {
    return new Promise((resolve) => {
      https.get(u, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && saltos > 0) {
          res.resume();
          return resolve(pedir(res.headers.location, saltos - 1));
        }
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(data); } catch (e) { json = null; }
          if (!json || !json.ok) console.error('[WEB] La web no guardó la señal:', json && json.motivo ? json.motivo : res.statusCode);
          resolve(data);
        });
      }).on('error', (err) => {
        console.error('[WEB] Error enviando señal a la web:', err.message);
        resolve(null);
      });
    });
  }
  return pedir(url, 5);
}

async function sendEmail(subject, body) {
  try {
    const transporter = nodemailer.createTransporter({
      service: 'gmail',
      auth: { user: process.env.EMAIL_USER || ADMIN_EMAIL, pass: process.env.EMAIL_PASS || '' }
    });
    await transporter.sendMail({ from: ADMIN_EMAIL, to: ADMIN_EMAIL, subject: `[CryptoMike VIP] ${subject}`, html: body });
  } catch(e) {}
}

// ═══════════════════════════
// MOTOR CUANTITATIVO SMC (AUTÓNOMO CON ALERTAS DETALLADAS)
// ═══════════════════════════
const ultimaAlertaPorActivo = {};

function binanceKlines(symbol, interval, limit) {
  return new Promise((resolve, reject) => {
    const url = `https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`;
    https.get(url, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } 
        catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

// Velas CERRADAS de un timeframe (Binance devuelve la vela en formación como última)
async function obtenerVelas(symbol, interval, limit) {
  const data = await binanceKlines(symbol, interval, limit);
  if (!Array.isArray(data)) throw new Error(`${symbol} ${interval}: Binance no devolvió velas`);
  return data.map(v => ({ openTime: v[0], open: +v[1], high: +v[2], low: +v[3], close: +v[4] })).slice(0, -1);
}

// Último pivote alto y bajo confirmado (mismo criterio que el script de Pine)
function ultimosPivotes(velas, periodo) {
  let lastHigh = null, lastLow = null;
  for (let i = periodo; i < velas.length - periodo; i++) {
    let isH = true, isL = true;
    for (let j = 1; j <= periodo; j++) {
      if (velas[i].high <= velas[i - j].high || velas[i].high <= velas[i + j].high) isH = false;
      if (velas[i].low >= velas[i - j].low || velas[i].low >= velas[i + j].low) isL = false;
    }
    if (isH) lastHigh = velas[i].high;
    if (isL) lastLow = velas[i].low;
  }
  return { lastHigh, lastLow };
}

// ATR real (RMA de 14 velas)
function atrUltimo(velas, len = 14) {
  let prev = null;
  for (let i = 0; i < velas.length; i++) {
    const v = velas[i];
    const tr = i === 0 ? v.high - v.low
      : Math.max(v.high - v.low, Math.abs(v.high - velas[i - 1].close), Math.abs(v.low - velas[i - 1].close));
    prev = prev === null ? tr : (prev * (len - 1) + tr) / len;
  }
  return prev;
}

// EMA del cierre (última valor)
function emaUltimo(velas, len) {
  const k = 2 / (len + 1);
  let e = velas[0].close;
  for (let i = 1; i < velas.length; i++) e = velas[i].close * k + e * (1 - k);
  return e;
}

// FVG reciente (últimas 10 velas) en la dirección de la señal y todavía sin rellenar
function hayFVG(velas, side) {
  const n = velas.length - 1;
  for (let i = Math.max(2, n - 10); i <= n; i++) {
    if (side === 'LONG') {
      const bajo = velas[i - 2].high, alto = velas[i].low;
      if (alto > bajo && velas[n].close > bajo) return true;
    } else {
      const alto = velas[i - 2].low, bajo = velas[i].high;
      if (bajo < alto && velas[n].close < alto) return true;
    }
  }
  return false;
}

async function escanearMercadoSMC(symbol) {
  try {
    const v15 = await obtenerVelas(symbol, '15m', 500);
    const v5 = await obtenerVelas(symbol, '5m', 300);
    const v1h = await obtenerVelas(symbol, '1h', 200);

    // 1) Ruptura de estructura en 15m (obligatoria)
    const piv15 = ultimosPivotes(v15, 15);
    const actual = v15[v15.length - 1], anterior = v15[v15.length - 2];
    let side = null;
    if (piv15.lastHigh && actual.close > piv15.lastHigh && anterior.close <= piv15.lastHigh) side = 'LONG';
    else if (piv15.lastLow && actual.close < piv15.lastLow && anterior.close >= piv15.lastLow) side = 'SHORT';
    if (!side) return;

    const claveAlerta = `${symbol}_${side}_${actual.openTime}`;
    if (ultimaAlertaPorActivo[symbol] === claveAlerta) return;
    ultimaAlertaPorActivo[symbol] = claveAlerta;

    // 2) Confirmaciones: FVG en 15m, tendencia en 1h y ruptura en 5m (últimos 30 min)
    const fvg = hayFVG(v15, side);
    const cierreH1 = v1h[v1h.length - 1].close;
    const emaH1 = emaUltimo(v1h, 50);
    const tendenciaH1 = side === 'LONG' ? cierreH1 > emaH1 : cierreH1 < emaH1;
    const piv5 = ultimosPivotes(v5, 10);
    const ultimas5 = v5.slice(-6);
    const ruptura5 = side === 'LONG'
      ? piv5.lastHigh !== null && ultimas5.some(v => v.close > piv5.lastHigh)
      : piv5.lastLow !== null && ultimas5.some(v => v.close < piv5.lastLow);

    // La ruptura de 15m vale 1 punto; cada confirmación suma 1 (máximo 4)
    const puntos = 1 + [fvg, tendenciaH1, ruptura5].filter(Boolean).length;
    if (puntos < 2) return;   // sin confirmación suficiente, no se envía

    const titulo = puntos === 4 ? '🔥 <b>SEÑAL FUERTE</b>'
      : puntos === 3 ? '✅ <b>SEÑAL CONFIRMADA</b>'
      : '⏳ <b>OPORTUNIDAD PENDIENTE DE CONFIRMACIÓN</b>';

    // 3) Niveles con ATR real de 15m
    const atr = atrUltimo(v15);
    const entry = actual.close;
    const dir = side === 'LONG' ? 1 : -1;
    const sl = entry - dir * 1.2 * atr;
    const tp1 = entry + dir * 1.0 * atr;
    const tp2 = entry + dir * 2.0 * atr;
    const tp3 = entry + dir * 3.5 * atr;

    const ok = (b) => b ? '✔' : '✖';
    const msg = `${titulo}\n\n` +
      `🔹 <b>Activo:</b> ${symbol}\n` +
      `📈 <b>Dirección:</b> <b>${side}</b>\n` +
      `📊 <b>Confirmaciones (${puntos}/4):</b> Ruptura 15m ✔ · FVG ${ok(fvg)} · Tendencia 1h ${ok(tendenciaH1)} · Ruptura 5m ${ok(ruptura5)}\n\n` +
      `🎯 <b>Entrada:</b> $${entry.toFixed(4)}\n` +
      `🛑 <b>Stop Loss:</b> $${sl.toFixed(4)}\n\n` +
      `🏆 <b>TP1:</b> $${tp1.toFixed(4)}\n` +
      `🏆 <b>TP2:</b> $${tp2.toFixed(4)}\n` +
      `🏆 <b>TP3:</b> $${tp3.toFixed(4)}\n\n` +
      (puntos === 2 ? `<i>Espera la confirmación antes de entrar.</i>\n\n` : '') +
      `<i>Señal generada por el motor autónomo de tu servidor.</i>`;

    console.log(`[ALERTA ENVIADA] ${symbol} ${side} puntos=${puntos}`);
    await sendTelegram(msg);
  } catch (e) {
    console.error(`Error escaneando ${symbol}:`, e.message);
  }
}

function iniciarMotorSMC() {
  const monedas = ['XRPUSDT', 'XLMUSDT', 'HBARUSDT', 'BTCUSDT', 'SOLUSDT'];
  console.log("Iniciando Motor Cuantitativo SMC interno...");
  
  setInterval(() => {
    monedas.forEach(m => escanearMercadoSMC(m));
  }, 60000);
}

// ═══════════════════════════
// HEALTH CHECK
// ═══════════════════════════
app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'CryptoMike VIP Server v28 (Secure Env)', password_expires_in_days: getDaysUntilExpiry() });
});

// ═══════════════════════════
// AUTH
// ═══════════════════════════
app.post('/auth', async (req, res) => {
  const { password, uid, exchange } = req.body;
  if (!password || !uid) return res.status(400).json({ success: false, error: 'Faltan datos' });
  
  const currentPass = getCurrentPassword();
  if (password.toUpperCase() !== currentPass.toUpperCase()) {
    return res.json({ success: false, error: 'Contraseña incorrecta o expirada' });
  }
  
  const users = loadUsers();
  const existingIndex = users.findIndex(u => u.uid === uid);
  const isNew = existingIndex < 0;
  
  const userData = {
    uid, exchange: exchange || 'desconocido',
    lastAccess: new Date().toISOString(),
    firstAccess: existingIndex >= 0 ? users[existingIndex].firstAccess : new Date().toISOString()
  };
  
  if (existingIndex >= 0) users[existingIndex] = userData; else users.push(userData);
  saveUsers(users);
  
  if (isNew) {
    await sendTelegram(`🆕 <b>Nuevo usuario CryptoMike VIP</b>\n\n👤 UID: <code>${uid}</code>\n📊 Exchange: ${exchange}`, { admin: true });
  }
  
  res.json({ success: true, daysUntilExpiry: getDaysUntilExpiry(), message: `Acceso concedido.` });
});

// ═══════════════════════════
// REGISTRO DE NUEVOS USUARIOS (RESPALDO)
// ═══════════════════════════
app.post('/registro', async (req, res) => {
  const { email, uid, exchange, telegramUser } = req.body;
  if (!email || !uid || !telegramUser) return res.status(400).json({ success: false, error: 'Faltan datos' });

  const cleanTelegram = telegramUser.startsWith('@') ? telegramUser : '@' + telegramUser;

  const msg = `📝 <b>NUEVA SOLICITUD DE REGISTRO</b>\n\n📧 Correo: <code>${email}</code>\n👤 UID: <code>${uid}</code>\n📊 Exchange: ${exchange}\n✈️ Telegram: ${cleanTelegram}\n\n<i>Revisa tu panel de referidos. Si todo está OK, mándale un correo dándole la bienvenida.</i>`;

  await sendTelegram(msg, { admin: true });

  res.json({ success: true, message: 'En 24/48h recibirás un correo por parte del equipo de CryptoMike.' });
});

// ═══════════════════════════
// BITUNIX CORE
// ═══════════════════════════
function signBitunix(apiKey, secret, nonce, timestamp, queryStr, bodyStr) {
  const digestInput = nonce + timestamp + apiKey + (queryStr || '') + (bodyStr || '');
  const digest = crypto.createHash('sha256').update(digestInput).digest('hex');
  return crypto.createHash('sha256').update(digest + secret).digest('hex');
}

function buildQueryStr(params) {
  if (!params || Object.keys(params).length === 0) return '';
  return Object.keys(params).sort().map(k => k + params[k]).join('');
}

function bitunixCall(method, path, apiKey, secret, queryParams, bodyObj) {
  return new Promise((resolve, reject) => {
    const ts = Date.now().toString();
    const nonce = crypto.randomBytes(16).toString('hex').substring(0, 32);
    const bodyStr = bodyObj ? JSON.stringify(bodyObj) : '';
    const queryStr = buildQueryStr(queryParams);
    const sign = signBitunix(apiKey, secret, nonce, ts, queryStr, bodyStr);

    let fullPath = path;
    if (queryParams && Object.keys(queryParams).length > 0) {
      fullPath = `${path}?${new URLSearchParams(queryParams).toString()}`;
    }

    const req = https.request({
      hostname: 'fapi.bitunix.com', port: 443, path: fullPath, method: method,
      headers: { 'Content-Type': 'application/json', 'api-key': apiKey, 'nonce': nonce, 'timestamp': ts, 'sign': sign, 'language': 'en-US' }
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch(e) { resolve({ raw: data }); } });
    });

    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

app.post('/bitunix/positions', async (req, res) => {
  const { apiKey, secret } = req.body;
  if (!apiKey || !secret) return res.status(400).json({ error: 'Faltan credenciales' });
  try { res.json(await bitunixCall('GET', '/api/v1/futures/position/get_pending_positions', apiKey, secret, {}, null)); } 
  catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/bitunix/leverage', async (req, res) => {
  const { apiKey, secret, symbol, leverage } = req.body;
  try { res.json(await bitunixCall('POST', '/api/v1/futures/account/change_leverage', apiKey, secret, null, { symbol, leverage: parseInt(leverage), marginCoin: 'USDT' })); } 
  catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/bitunix/orders', async (req, res) => {
  const { apiKey, secret } = req.body;
  if (!apiKey || !secret) return res.status(400).json({ error: 'Faltan credenciales' });
  try {
    let orders = [];
    try { 
      const open = await bitunixCall('GET', '/api/v1/futures/trade/open_orders', apiKey, secret, {}, null); 
      if (open && open.data) orders = orders.concat(open.data.list || open.data); 
    } catch(e) {}
    try { 
      const plan = await bitunixCall('GET', '/api/v1/futures/trade/plan_open_orders', apiKey, secret, {}, null); 
      if (plan && plan.data) orders = orders.concat(plan.data.list || plan.data); 
    } catch(e) {}
    res.json({ code: 0, data: orders });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/bitunix/order', async (req, res) => {
  const { apiKey, secret, symbol, side, qty, sl, tp, orderType, price, triggerPrice } = req.body;
  
  try {
    const body = {
      symbol,
      qty: String(qty),
      side: side === 'LONG' ? 'BUY' : 'SELL',
      tradeSide: 'OPEN',
      effect: 'GTC',
      reduceOnly: false
    };

    if (orderType === 'stop_market') {
      if (price && parseFloat(price) !== parseFloat(triggerPrice)) {
        body.orderType = 'STOP'; 
        body.price = String(price);
      } else {
        body.orderType = 'STOP_MARKET'; 
      }
      body.stopPrice = String(triggerPrice); 
    } else if (orderType === 'limit') {
      body.orderType = 'LIMIT';
      body.price = String(price);
    } else {
      body.orderType = 'MARKET';
    }

    if (tp && parseFloat(tp) > 0) { body.tpPrice = String(tp); body.tpStopType = 1; }
    if (sl && parseFloat(sl) > 0) { body.slPrice = String(sl); body.slStopType = 1; }
    
    res.json(await bitunixCall('POST', '/api/v1/futures/trade/place_order', apiKey, secret, null, body));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/bitunix/close', async (req, res) => {
  const { apiKey, secret, symbol } = req.body;
  try { res.json(await bitunixCall('POST', '/api/v1/futures/trade/close_all_position', apiKey, secret, null, { symbol })); } 
  catch(e) { res.status(500).json({ error: e.message }); }
});

attachLbankTrading(app);

app.listen(PORT, async () => {
  console.log(`CryptoMike VIP Server running`);
  
  iniciarMotorSMC();
  startGoldEngine(async (msg, png) => {
    if (png) await sendTelegramFoto(png, msg);
    else await sendTelegram(msg);
    await enviarSenalWeb(msg);   // la señal también llega a la web
  });

  const currentPass = getCurrentPassword();
  
  console.log(`=================================`);
  console.log(`🔑 CONTRASEÑA ACTUAL: ${currentPass}`);
  console.log(`=================================`);
  
  await sendTelegram(`🔑 <b>SISTEMA REINICIADO / NUEVA QUINCENA</b>\n\nTu contraseña VIP actual es:\n<code>${currentPass}</code>\n\n<i>Cópiala y pégala en la web.</i>`, { admin: true });

  // NUEVO: la sube también a la web (y el script la publica en el canal VIP)
  const r = await publicarContrasenaWeb(currentPass);
  console.log('Contraseña enviada a la web:', r ? String(r).slice(0, 120) : 'sin respuesta');
});
