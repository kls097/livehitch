// 生成扩展图标（16/48/128 PNG）与商店 logo（300 PNG）。独立脚本，无外部依赖。
import zlib from 'node:zlib';
import { writeFile, mkdir } from 'node:fs/promises';

function makeIcon(size) {
  const bg1 = [37, 99, 235];   // 顶蓝
  const bg2 = [13, 148, 136];  // 底青
  const fg = [255, 255, 255];  // 白
  const r = Math.round(size * 0.22);
  const px = new Uint8Array(size * size * 4);

  const inCorner = (x, y, cx, cy) => {
    const dx = x - cx, dy = y - cy;
    return dx * dx + dy * dy <= r * r;
  };

  const inRoundedRect = (x, y) => {
    if (x < r && y < r) return inCorner(x, y, r, r);
    if (x >= size - r && y < r) return inCorner(x, y, size - 1 - r, r);
    if (x < r && y >= size - r) return inCorner(x, y, r, size - 1 - r);
    if (x >= size - r && y >= size - r) return inCorner(x, y, size - 1 - r, size - 1 - r);
    return true;
  };

  // 笔画宽度（归一化）。0.14 时斜线与竖笔重叠，M 中间的两个空隙会被填死成一个方块；
  // 0.09 刚好让斜线顶端接上竖笔、底端留出空隙。
  const stroke = 0.09;
  const left = 0.28, right = 0.72, top = 0.26, bottom = 0.74;
  const mid = (left + right) / 2;

  const isM = (nx, ny) => {
    // 左/右竖
    if (nx >= left && nx <= left + stroke && ny >= top && ny <= bottom) return true;
    if (nx >= right - stroke && nx <= right && ny >= top && ny <= bottom) return true;
    // 两条斜线（中下汇聚）
    if (ny >= top && ny <= bottom) {
      const t = (ny - top) / (bottom - top);
      const lx = left + stroke + (mid - (left + stroke)) * t;
      const rxv = right - stroke + (mid - (right - stroke)) * t;
      if (Math.abs(nx - lx) <= stroke / 2) return true;
      if (Math.abs(nx - rxv) <= stroke / 2) return true;
    }
    return false;
  };

  // 每个像素采 SS×SS 个子像素算覆盖率做抗锯齿：商店 logo 是 300px，硬边斜线和圆角会有明显锯齿。
  const SS = 4;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      // m = 落在字形上的子像素数，bg = 落在渐变底上的子像素数，其余为圆角外的透明区。
      let m = 0;
      let bg = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const ox = x + (sx + 0.5) / SS;
          const oy = y + (sy + 0.5) / SS;
          if (!inRoundedRect(ox, oy)) continue;
          if (isM(ox / (size - 1), oy / (size - 1))) m++;
          else bg++;
        }
      }
      const cover = m + bg;
      if (cover === 0) continue; // 透明
      const t = y / (size - 1);
      const base = [
        Math.round(bg1[0] + (bg2[0] - bg1[0]) * t),
        Math.round(bg1[1] + (bg2[1] - bg1[1]) * t),
        Math.round(bg1[2] + (bg2[2] - bg1[2]) * t),
      ];
      // 边缘像素按覆盖率混合字形色与底色，alpha 取不透明覆盖率。
      px.set([
        Math.round((m * fg[0] + bg * base[0]) / cover),
        Math.round((m * fg[1] + bg * base[1]) / cover),
        Math.round((m * fg[2] + bg * base[2]) / cover),
        Math.round((255 * cover) / (SS * SS)),
      ], idx);
    }
  }
  return Buffer.from(px.buffer);
}

function crc32() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
}

function chunk(type, data, crcFn) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crcFn(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePNG(rgba, size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const idat = zlib.deflateSync(raw);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const crcFn = crc32();
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([sig, chunk('IHDR', ihdr, crcFn), chunk('IDAT', idat, crcFn), chunk('IEND', Buffer.alloc(0), crcFn)]);
}

await mkdir('packages/extension/icons', { recursive: true });
await mkdir('packages/store-assets', { recursive: true });
for (const s of [16, 48, 128, 300]) {
  const png = encodePNG(makeIcon(s), s);
  // 300px 是商店 listing 的 logo 规格，单独存放，不进扩展包。
  const out = s === 300 ? `packages/store-assets/logo-${s}.png` : `packages/extension/icons/icon${s}.png`;
  await writeFile(out, png);
  console.log(`${out} (${png.length} bytes)`);
}
