import fs from 'fs';
import path from 'path';
import sharp from 'sharp';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const SOURCE_IMAGE = path.join(
  ROOT,
  'src',
  'assets',
  'images',
  'ml_poolops_app_icon_1795222591661.jpg'
);
const BUILD_DIR = path.join(ROOT, 'build');

/**
 * Encodes an array of PNG buffers into a standard Windows multi-resolution `.ico` container
 * (Windows Vista/10/11 native PNG-in-ICO format supported by Explorer, Start Menu, Taskbar, and NSIS).
 */
function buildWindowsIcoBuffer(pngBuffers) {
  const count = pngBuffers.length;
  const headerSize = 6;
  const entrySize = 16;
  const directorySize = count * entrySize;

  let offset = headerSize + directorySize;
  const totalSize =
    offset + pngBuffers.reduce((acc, item) => acc + item.data.length, 0);

  const out = Buffer.alloc(totalSize);
  // ICONDIR header: reserved=0, type=1 (ICO), count
  out.writeUInt16LE(0, 0);
  out.writeUInt16LE(1, 2);
  out.writeUInt16LE(count, 4);

  pngBuffers.forEach((item, idx) => {
    const entryOffset = headerSize + idx * entrySize;
    const dimByte = item.size >= 256 ? 0 : item.size;
    out.writeUInt8(dimByte, entryOffset + 0); // width (0 means 256)
    out.writeUInt8(dimByte, entryOffset + 1); // height (0 means 256)
    out.writeUInt8(0, entryOffset + 2); // color palette
    out.writeUInt8(0, entryOffset + 3); // reserved
    out.writeUInt16LE(1, entryOffset + 4); // color planes
    out.writeUInt16LE(32, entryOffset + 6); // bits per pixel
    out.writeUInt32LE(item.data.length, entryOffset + 8); // byte size of PNG payload
    out.writeUInt32LE(offset, entryOffset + 12); // file offset of PNG payload

    item.data.copy(out, offset);
    offset += item.data.length;
  });

  return out;
}

async function createRoundedPng(size) {
  const radius = Math.round(size * 0.2);
  const maskSvg = Buffer.from(
    `<svg width="${size}" height="${size}" xmlns="http://www.w3.org/2000/svg"><rect x="0" y="0" width="${size}" height="${size}" rx="${radius}" ry="${radius}" fill="#ffffff"/></svg>`
  );

  return sharp(SOURCE_IMAGE)
    .resize(size, size, { fit: 'cover', kernel: 'lanczos3' })
    .composite([{ input: maskSvg, blend: 'dest-in' }])
    .png({ compressionLevel: 9 })
    .toBuffer();
}

async function main() {
  if (!fs.existsSync(SOURCE_IMAGE)) {
    throw new Error(`Missing source icon artwork: ${SOURCE_IMAGE}`);
  }
  fs.mkdirSync(BUILD_DIR, { recursive: true });

  // 1. High-res 512x512 desktop PNG icon (BrowserWindow + installer header)
  const icon512 = await createRoundedPng(512);
  fs.writeFileSync(path.join(BUILD_DIR, 'icon.png'), icon512);

  // 2. Crisp 32x32 tray PNG icon for Windows 11 notification area
  const tray32 = await createRoundedPng(32);
  fs.writeFileSync(path.join(BUILD_DIR, 'tray-icon.png'), tray32);

  // 3. Multi-resolution Windows 11 .ico (16, 24, 32, 48, 64, 128, 256)
  const icoSizes = [16, 24, 32, 48, 64, 128, 256];
  const frames = [];
  for (const size of icoSizes) {
    const data = await createRoundedPng(size);
    frames.push({ size, data });
  }
  const icoBuffer = buildWindowsIcoBuffer(frames);
  fs.writeFileSync(path.join(BUILD_DIR, 'icon.ico'), icoBuffer);

  console.log(
    `Generated Windows 11 desktop icons in build/: icon.ico (${icoBuffer.length} bytes, ${icoSizes.length} resolutions), icon.png (512x512), tray-icon.png (32x32).`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
