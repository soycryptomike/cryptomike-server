// ═══════════════════════════
// MOTOR 1H — Smart Money Trades Pro [BOSWaves] (velas de Binance)
// Símbolos: XAUUSD (PAXGUSDT en Binance), XRPUSDT, XLMUSDT
// ═══════════════════════════
const https = require('https');
const { renderSignalPng } = require('./chart-png');

const MAX_VELAS_ABIERTA = 72;   // una señal sin cerrar se descarta tras 72 velas (3 días)

const INTERVAL = '1h';
const HOUR_MS = 60 * 60 * 1000;
const STRUCTURE = 20;        // structurePeriod del script
const ATR_LEN = 14;          // ta.atr(14)
const POLL_MS = 5 * 60 * 1000;
const PAUSE_MS = 400;        // pausa entre símbolos

// Niveles del script: SL = 2.4·ATR, TP1 = 1.6·ATR, TP2 = 3.2·ATR, TP3 = 5.6·ATR
const SL_K = 2.4;
const TP_K = [1.6, 3.2, 5.6];

// symbol: contrato en LBank · name: nombre que sale en Telegram · dec: decimales del precio
const MARKETS = [
  { symbol: 'PAXGUSDT', name: 'XAUUSDT', dec: 0 },   // PAXG sigue el oro (en Binance no hay XAUUSD)
  { symbol: 'XRPUSDT',  name: 'XRPUSDT', dec: 4 },
  { symbol: 'XLMUSDT',  name: 'XLMUSDT', dec: 5 },
];

const state = new Map();     // symbol -> { initialized, lastProcessedT, abiertas: [] }

// Velas de Binance (API pública, sin clave). Devuelve el mismo formato que usaba toCandles.
function binanceKlines(symbol, limit) {
  return new Promise((resolve, reject) => {
    https.get(`https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=${INTERVAL}&limit=${limit}`, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        let json;
        try { json = JSON.parse(data); }
        catch (e) { return reject(new Error(`${symbol}: JSON inválido (HTTP ${res.statusCode}): ${data.slice(0, 200)}`)); }
        if (!Array.isArray(json)) {
          return reject(new Error(`${symbol}: respuesta inesperada (HTTP ${res.statusCode}): ${data.slice(0, 200)}`));
        }
        resolve(json.map(k => ({ timestamp: k[0], open: k[1], high: k[2], low: k[3], close: k[4] })));
      });
    }).on('error', reject);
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

// Sigue cada señal abierta: avisa de cada objetivo alcanzado y del stop, y cierra la señal al tocar SL o TP3.
function seguirAbiertas(market, st, c, publicar) {
  const fmt = (x) => x.toFixed(market.dec);
  st.abiertas = st.abiertas.filter((sig) => {
    const velas = c.filter((k) => k.t > sig.t);
    for (const k of velas) {
      const alcanzado = sig.dir === 1 ? k.l <= sig.sl : k.h >= sig.sl;
      if (alcanzado) {
        publicar(`#${market.name} ${sig.side === 'LONG' ? 'Long' : 'Short'}\n\nStop loss tocado en ${fmt(sig.sl)}. Señal cerrada.`);
        return false;
      }
      for (let i = 0; i < sig.tps.length; i++) {
        if (sig.hit[i]) continue;
        const tocado = sig.dir === 1 ? k.h >= sig.tps[i] : k.l <= sig.tps[i];
        if (tocado) {
          sig.hit[i] = true;
          publicar(`#${market.name} ${sig.side === 'LONG' ? 'Long' : 'Short'}\n\nTp${i + 1} alcanzado en ${fmt(sig.tps[i])} ✅`);
          if (i === sig.tps.length - 1) return false;
        }
      }
    }
    const ultima = c[c.length - 1].t;
    return (ultima - sig.t) / HOUR_MS < MAX_VELAS_ABIERTA;
  });
}

async function checkMarket(market, publicar) {
  const st = state.get(market.symbol);
  const c = toCandles(await binanceKlines(market.symbol, 500));
  if (c.length < 2 * STRUCTURE + 5) throw new Error(`${market.symbol}: pocas velas cerradas (${c.length})`);

  const lastT = c[c.length - 1].t;

  // Primera ejecución: fija el punto de partida y no envía historial
  if (!st.initialized) {
    st.initialized = true;
    st.lastProcessedT = lastT;
    console.log(`[SMC-LB] ${market.symbol} ${INTERVAL} listo. Última vela cerrada: ${new Date(lastT).toISOString()}`);
    return;
  }

  const fmt = (x) => x.toFixed(market.dec);
  const atr = atrSeries(c);
  for (const s of scan(c)) {
    const candle = c[s.t];
    if (candle.t <= st.lastProcessedT) continue;

    // Entrada al cierre de la vela de ruptura; SL y TP calculados desde ahí con ATR real
    const a = atr[s.t];
    const dir = s.side === 'LONG' ? 1 : -1;
    const entry = fmt(candle.c);
    const sl = fmt(candle.c - dir * SL_K * a);
    const tps = TP_K.map(k => fmt(candle.c + dir * k * a));

    const levels = { entry: candle.c, sl: candle.c - dir * SL_K * a, tps: TP_K.map(k => candle.c + dir * k * a) };
    const msg =
      `#${market.name} ${s.side === 'LONG' ? 'Long' : 'Short'}\n\n` +
      `Entrada: ${entry}\n\n` +
      `Tp1: ${tps[0]}\n` +
      `Tp2: ${tps[1]}\n` +
      `Tp3: ${tps[2]}\n\n` +
      `Sl: ${sl}\n\n` +
      `Gestiona tu riesgo.`;

    console.log(`[SMC-LB] Señal ${market.symbol} ${s.side} ${new Date(candle.t).toISOString()} entrada ${entry}`);
    let png = null;
    try { png = renderSignalPng(c.filter(k => k.t <= candle.t), levels); }
    catch (e) { console.error(`[SMC-LB] No se pudo dibujar la señal ${market.symbol}:`, e.message); }
    await publicar(msg, png);
    st.abiertas.push({ t: candle.t, dir, side: s.side, sl: levels.sl, tps: levels.tps, hit: [false, false, false] });
  }

  seguirAbiertas(market, st, c, (texto) => publicar(texto));
  st.lastProcessedT = lastT;
}

async function checkAll(publicar) {
  for (const market of MARKETS) {
    try {
      await checkMarket(market, publicar);
    } catch (e) {
      console.error(`[SMC-LB] Error ${market.symbol}:`, e.message);
    }
    await new Promise(r => setTimeout(r, PAUSE_MS));
  }
}

// publicar(texto, png?): envía a Telegram (con foto si la hay) y a la web.
function startGoldEngine(publicar) {
  for (const m of MARKETS) state.set(m.symbol, { initialized: false, lastProcessedT: null, abiertas: [] });
  const run = () => checkAll(publicar);
  console.log(`[SMC-LB] Iniciando motores ${MARKETS.map(m => m.symbol).join(', ')} ${INTERVAL} (cada ${POLL_MS / 60000} min)`);
  run();
  setInterval(run, POLL_MS);
}

module.exports = { startGoldEngine };
