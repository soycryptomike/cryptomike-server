// ═══════════════════════════
// EJECUCIÓN EN LBANK (futuros lineales, API v3)
// Requiere LBANK_TRADING_ENABLED=true en Render para aceptar órdenes.
// ═══════════════════════════
const https = require('https');
const crypto = require('crypto');

const HOST = 'openapi.lbank.com';

function nanoTimestamp() {
  return (BigInt(Date.now()) * 1000000n).toString();
}

// Firma HmacSHA256 según la guía v3 de LBank:
// método, ruta, query canónica, hash del body, timestamp y nonce, separados por \n
function signLbank(secret, method, path, query, body, ts, nonce) {
  const bodyHash = body ? crypto.createHash('sha256').update(body).digest('hex') : '';
  const signingString = [method, path, query || '', bodyHash, ts, nonce].join('\n');
  return crypto.createHmac('sha256', secret).update(signingString, 'utf8').digest('hex');
}

function lbankPrivatePost(apiKey, secret, path, bodyObj) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(bodyObj);
    const ts = nanoTimestamp();
    const nonce = crypto.randomBytes(16).toString('hex');
    const signature = signLbank(secret, 'POST', path, '', body, ts, nonce);

    const req = https.request({
      hostname: HOST, port: 443, path, method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'ex-api-key': apiKey,
        'ex-timestamp': ts,
        'ex-nonce': nonce,
        'ex-signature': signature,
        'ex-client-type': 'API',
      },
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { resolve({ raw: data, httpStatus: res.statusCode }); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function attachLbankTrading(app) {
  app.post('/lbank/order', async (req, res) => {
    if (process.env.LBANK_TRADING_ENABLED !== 'true') {
      return res.status(403).json({ error: 'Ejecución en LBank desactivada (LBANK_TRADING_ENABLED no es true)' });
    }

    const { apiKey, secret, symbol, side, qty, orderType, price, sl, tp, positionIdx, reduceOnly } = req.body || {};
    if (!apiKey || !secret) return res.status(400).json({ error: 'Faltan credenciales LBank' });
    if (!symbol || !side || !qty) return res.status(400).json({ error: 'Faltan symbol, side o qty' });

    // side es la dirección de la posición (LONG/SHORT). Para cerrar parcialmente se invierte.
    const isLong = side === 'LONG';
    const body = {
      category: 'linear',
      symbol,
      side: reduceOnly ? (isLong ? 'SELL' : 'BUY') : (isLong ? 'BUY' : 'SELL'),
      orderType: reduceOnly || orderType === 'limit' ? 'Limit' : 'Market',
      qty: String(qty),
      positionIdx: Number(positionIdx || 0),
    };

    if (body.orderType === 'Limit') {
      if (!price) return res.status(400).json({ error: 'Falta price para orden limit' });
      body.price = String(price);
      body.timeInForce = 'GTC';
    }

    if (reduceOnly) {
      // Take profit parcial: orden límite reduce-only, sin SL/TP adjuntos
      body.reduceOnly = true;
    } else {
      if (tp && parseFloat(tp) > 0) body.takeProfit = String(tp);
      if (sl && parseFloat(sl) > 0) body.stopLoss = String(sl);
    }

    try {
      res.json(await lbankPrivatePost(apiKey, secret, '/api/v3/order/create', body));
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });
}

module.exports = { attachLbankTrading, signLbank };
