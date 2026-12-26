// 앱 아이콘 PNG 생성 (외부 라이브러리 없음): 파란 둥근 사각형 + 흰 비디오카메라
//   node scripts/make-icon.mjs
// 결과: desktop/build/icon.png (512, 설치 파일/실행 파일 아이콘), desktop/assets/icon.png (256, 창/트레이),
//       server/public/icon.png (256, 웹 페이지/알림)
import { writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function crc32(buf) {
  let c;
  const table = crc32.table ??= Array.from({ length: 256 }, (_, n) => {
    c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  let crc = 0xffffffff;
  for (const b of buf) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 단위 좌표(0~1)에서 도형 안인지 */
function inRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

function inTriangle(x, y, [ax, ay], [bx, by], [cx, cy]) {
  const s = (px, py, qx, qy, rx, ry) => (px - rx) * (qy - ry) - (qx - rx) * (py - ry);
  const d1 = s(x, y, ax, ay, bx, by);
  const d2 = s(x, y, bx, by, cx, cy);
  const d3 = s(x, y, cx, cy, ax, ay);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

function render(size) {
  const SS = 4; // 안티에일리어싱용 슈퍼샘플링
  const out = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let bg = 0, fg = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = (px + (sx + 0.5) / SS) / size;
          const y = (py + (sy + 0.5) / SS) / size;
          if (!inRoundRect(x, y, 0.04, 0.04, 0.96, 0.96, 0.22)) continue;
          bg++;
          const body = inRoundRect(x, y, 0.2, 0.32, 0.64, 0.68, 0.07);
          const lens = inTriangle(x, y, [0.6, 0.5], [0.82, 0.34], [0.82, 0.66]);
          if (body || lens) fg++;
        }
      }
      const n = SS * SS;
      const a = bg / n;
      const f = bg ? fg / bg : 0;
      // 위에서 아래로 밝은 파랑 -> 진한 파랑
      const t = py / size;
      const br = 0x4a + (0x2b - 0x4a) * t, bgc = 0x7d + (0x52 - 0x7d) * t, bb = 0xff + (0xd6 - 0xff) * t;
      const i = (py * size + px) * 4;
      out[i] = Math.round(br + (255 - br) * f);
      out[i + 1] = Math.round(bgc + (255 - bgc) * f);
      out[i + 2] = Math.round(bb + (255 - bb) * f);
      out[i + 3] = Math.round(a * 255);
    }
  }
  return png(size, out);
}

const targets = [
  [path.join(ROOT, 'build', 'icon.png'), 512],
  [path.join(ROOT, 'assets', 'icon.png'), 256],
  [path.join(ROOT, '..', 'server', 'public', 'icon.png'), 256],
];
for (const [file, size] of targets) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, render(size));
  console.log('생성:', path.relative(path.join(ROOT, '..'), file), `${size}x${size}`);
}
