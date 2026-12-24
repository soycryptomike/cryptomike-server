// Gráfico PNG de la señal (velas + entrada, SL y TP). Sin dependencias: solo zlib de Node.
const zlib = require('zlib');

const W = 900, H = 480, PAD = 30;
const BG = [11, 11, 13], GRID = [34, 34, 40];
const UP = [38, 166, 91], DOWN = [220, 53, 69];

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

// candles: [{t,o,h,l,c}] en orden. levels: {entry, sl, tps:[a,b,c], side}
function renderSignalPng(candles, levels) {
  const data = candles.slice(-80);
  const px = new Uint8Array(W * H * 3);
  const set = (x, y, col) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 3; px[i] = col[0]; px[i + 1] = col[1]; px[i + 2] = col[2];
  };
  const fill = (x0, y0, x1, y1, col) => {
    for (let y = Math.max(0, y0); y <= Math.min(H - 1, y1); y++)
      for (let x = Math.max(0, x0); x <= Math.min(W - 1, x1); x++) set(x, y, col);
  };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) set(x, y, BG);

  const prices = [...data.flatMap(c => [c.h, c.l]), levels.entry, levels.sl, ...levels.tps];
  let min = Math.min(...prices), max = Math.max(...prices);
  const span = (max - min) || 1; min -= span * 0.04; max += span * 0.04;
  const Y = (p) => Math.round(PAD + (max - p) / (max - min) * (H - 2 * PAD));

  for (let i = 1; i < 5; i++) { const y = PAD + Math.round(i * (H - 2 * PAD) / 5); fill(0, y, W - 1, y, GRID); }

  const slot = (W - 2 * PAD) / data.length;
  data.forEach((c, i) => {
    const cx = Math.round(PAD + slot * (i + 0.5));
    const col = c.c >= c.o ? UP : DOWN;
    fill(cx, Y(c.h), cx, Y(c.l), col);
    const bw = Math.max(1, Math.round(slot * 0.6));
    const yo = Y(c.o), yc = Y(c.c);
    fill(cx - Math.floor(bw / 2), Math.min(yo, yc), cx + Math.floor(bw / 2), Math.max(yo, yc) || Math.min(yo, yc) + 1, col);
  });

  const dashed = (y, col) => { for (let x = PAD; x < W - PAD; x += 12) fill(x, y, Math.min(x + 6, W - PAD), y, col); };
  dashed(Y(levels.entry), [240, 184, 0]);
  dashed(Y(levels.sl), [220, 53, 69]);
  levels.tps.forEach((tp) => dashed(Y(tp), [38, 166, 91]));

  const raw = Buffer.alloc((W * 3 + 1) * H);
  for (let y = 0; y < H; y++) {
    raw[y * (W * 3 + 1)] = 0;
    Buffer.from(px.buffer, y * W * 3, W * 3).copy(raw, y * (W * 3 + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

module.exports = { renderSignalPng };
