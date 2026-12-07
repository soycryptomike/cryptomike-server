// ═══════════════════════════
// MOTOR XAUUSD 1H — Smart Money Trades Pro [BOSWaves] (velas de LBank)
// ═══════════════════════════
const https = require('https');

const LBANK_HOST = 'openapi.lbank.com';
const SYMBOL = process.env.GOLD_SYMBOL || 'GOLDUSDT';   // contrato de oro perpetuo en LBank
const INTERVAL = '1h';
const HOUR_MS = 60 * 60 * 1000;
const STRUCTURE = 20;        // structurePeriod del script
const ATR_LEN = 14;          // ta.atr(14)
const POLL_MS = 5 * 60 * 1000;

// Niveles del script: SL = 2.4·ATR, TP1 = 1.6·ATR, TP2 = 3.2·ATR, TP3 = 5.6·ATR
const SL_K = 2.4;
const TP_K = [1.6, 3.2, 5.6];

let lastProcessedT = null;   // timestamp de la última vela cerrada ya revisada
let initialized = false;

function lbankKlines(limit) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ category: 'linear', symbol: SYMBOL, interval: INTERVAL, limit });
    const req = https.request({
      hostname: LBANK_HOST, port: 443, path: '/api/v3/market/kline', method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'ex-timestamp': (BigInt(Date.now()) * 1000000n).toString(),
      },
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        let json;
        try { json = JSON.parse(data); }
        catch (e) { return reject(new Error(`LBank JSON inválido (HTTP ${res.statusCode}): ${data.slice(0, 200)}`)); }
        if (json.code !== 200 || !json.data || !Array.isArray(json.data.list)) {
          return reject(new Error(`LBank respuesta inesperada (HTTP ${res.statusCode}): ${data.slice(0, 200)}`));
        }
        resolve(json.data.list);
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// Solo velas cerradas, ordenadas por tiempo
function toCandles(list) {
  const now = Date.now();
  return list
    .map(k => ({ t: Number(k.timestamp), o: +k.open, h: +k.high, l: +k.low, c: +k.close }))
    .sort((a, b) => a.t - b.t)
    .filter(k => k.t + HOUR_MS <= now);
}

// ATR con suavizado RMA (como ta.atr de Pine)
function atrSeries(c) {
  const out = new Array(c.length).fill(null);
  let prev = null;
  for (let i = 0; i < c.length; i++) {
    const tr = i === 0
      ? c[i].h - c[i].l
      : Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c));
    prev = prev === null ? tr : (prev * (ATR_LEN - 1) + tr) / ATR_LEN;
    out[i] = prev;
  }
  return out;
}

// Replica la lógica del script: pivotes confirmados N velas después,
// ruptura por cierre, y solo se marca la primera ruptura de cada pivote.
function scan(c) {
  const pivHigh = {}, pivLow = {};
  for (let i = STRUCTURE; i < c.length - STRUCTURE; i++) {
    let isH = true, isL = true;
    for (let j = 1; j <= STRUCTURE; j++) {
      if (c[i].h < c[i - j].h || c[i].h < c[i + j].h) isH = false;
      if (c[i].l > c[i - j].l || c[i].l > c[i + j].l) isL = false;
    }
    if (isH) pivHigh[i + STRUCTURE] = c[i].h;
    if (isL) pivLow[i + STRUCTURE] = c[i].l;
  }

  const signals = [];
  let lastHigh = null, lastLow = null, hiPend = false, loPend = false;
  for (let t = 0; t < c.length; t++) {
    if (pivHigh[t] !== undefined) { lastHigh = pivHigh[t]; hiPend = true; }
    if (pivLow[t] !== undefined) { lastLow = pivLow[t]; loPend = true; }
    const bull = hiPend && lastHigh !== null && c[t].c > lastHigh;
    const bear = !bull && loPend && lastLow !== null && c[t].c < lastLow;
    if (bull) { hiPend = false; signals.push({ t, side: 'LONG' }); }
    else if (bear) { loPend = false; signals.push({ t, side: 'SHORT' }); }
  }
  return signals;
}

async function checkGold(sendTelegram) {
  const c = toCandles(await lbankKlines(500));
  if (c.length < 2 * STRUCTURE + 5) throw new Error(`Pocas velas cerradas: ${c.length}`);

  const lastT = c[c.length - 1].t;

  // Primera ejecución: fija el punto de partida y no envía historial
  if (!initialized) {
    initialized = true;
    lastProcessedT = lastT;
    console.log(`[GOLD] Motor ${SYMBOL} ${INTERVAL} listo. Última vela cerrada: ${new Date(lastT).toISOString()}`);
    return;
  }

  const atr = atrSeries(c);
  for (const s of scan(c)) {
    const candle = c[s.t];
    if (candle.t <= lastProcessedT) continue;

    // Entrada al cierre de la vela de ruptura; SL y TP calculados desde ahí con ATR real
    const entry = candle.c;
    const a = atr[s.t];
    const dir = s.side === 'LONG' ? 1 : -1;
    const sl = entry - dir * SL_K * a;
    const tps = TP_K.map(k => entry + dir * k * a);
    const titulo = s.side === 'LONG' ? '🟢 LONG' : '🔴 SHORT';

    const msg =
      `${titulo} | XAUUSD 1H\n` +
      `Entrada (cierre): ${entry.toFixed(2)}\n` +
      `SL: ${sl.toFixed(2)}\n` +
      `TP1: ${tps[0].toFixed(2)}\n` +
      `TP2: ${tps[1].toFixed(2)}\n` +
      `TP3: ${tps[2].toFixed(2)}\n\n` +
      `Fuente: LBank ${SYMBOL}. Gestiona tu riesgo.`;

    console.log(`[GOLD] Señal ${s.side} ${new Date(candle.t).toISOString()} entrada ${entry}`);
    await sendTelegram(msg);
  }

  lastProcessedT = lastT;
}

function startGoldEngine(sendTelegram) {
  const run = () => checkGold(sendTelegram)
    .catch(e => console.error('[GOLD] Error:', e.message));
  console.log(`[GOLD] Iniciando motor ${SYMBOL} ${INTERVAL} (cada ${POLL_MS / 60000} min)`);
  run();
  setInterval(run, POLL_MS);
}

module.exports = { startGoldEngine };
