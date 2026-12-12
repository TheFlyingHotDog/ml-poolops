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
 * Encodes a 32-bit RGBA raw pixel buffer into a standard uncompressed Windows ICO BMP DIB
 * (40-byte BITMAPINFOHEADER with biHeight = size * 2, bottom-up BGRA XOR mask, and 1-bpp AND mask).
 * Required for maximum compatibility across Windows Explorer, Taskbar, Win32 LoadImage, and NSIS
 * on all icon sizes below 256x256.
 */
function buildBmpDibIconPayload(size, rgbaBuffer) {
  const headerSize = 40;
  const xorSize = size * size * 4;
  const andRowStride = Math.ceil(size / 32) * 4;
  const andSize = andRowStride * size;
  const out = Buffer.alloc(headerSize + xorSize + andSize);

  // BITMAPINFOHEADER
  out.writeUInt32LE(headerSize, 0); // biSize
  out.writeInt32LE(size, 4); // biWidth
  out.writeInt32LE(size * 2, 8); // biHeight (XOR + AND masks combined)
  out.writeUInt16LE(1, 12); // biPlanes
  out.writeUInt16LE(32, 14); // biBitCount (32-bit BGRA)
  out.writeUInt32LE(0, 16); // biCompression (BI_RGB)
  out.writeUInt32LE(xorSize + andSize, 20); // biSizeImage

  // Bottom-up 32-bit BGRA XOR bitmap + 1-bpp AND transparency mask
  const andBase = headerSize + xorSize;
  for (let y = 0; y < size; y += 1) {
    const srcY = size - 1 - y;
    const dstXorRow = headerSize + y * size * 4;
    const dstAndRow = andBase + y * andRowStride;
    for (let x = 0; x < size; x += 1) {
      const srcIdx = (srcY * size + x) * 4;
      const r = rgbaBuffer[srcIdx + 0];
      const g = rgbaBuffer[srcIdx + 1];
      const b = rgbaBuffer[srcIdx + 2];
      const a = rgbaBuffer[srcIdx + 3];

      const dstIdx = dstXorRow + x * 4;
      out[dstIdx + 0] = b;
      out[dstIdx + 1] = g;
      out[dstIdx + 2] = r;
      out[dstIdx + 3] = a;

      if (a === 0) {
        out[dstAndRow + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }

  return out;
}

/**
 * Encodes an array of icon frames into a standard Windows multi-resolution `.ico` container:
 *  - Sizes < 256px use uncompressed 32-bit BGRA BMP DIB payloads for universal Win32/NSIS/Shell compatibility.
 *  - 256x256 uses a PNG payload (standard Windows Vista/10/11 HiDPI icon format).
 */
function buildWindowsIcoBuffer(frames) {
  const count = frames.length;
  const headerSize = 6;
  const entrySize = 16;
  const directorySize = count * entrySize;

  let offset = headerSize + directorySize;
  const totalSize =
    offset + frames.reduce((acc, item) => acc + item.data.length, 0);

  const out = Buffer.alloc(totalSize);
  // ICONDIR header: reserved=0, type=1 (ICO), count
  out.writeUInt16LE(0, 0);
  out.writeUInt16LE(1, 2);
  out.writeUInt16LE(count, 4);

  frames.forEach((item, idx) => {
    const entryOffset = headerSize + idx * entrySize;
    const dimByte = item.size >= 256 ? 0 : item.size;
    out.writeUInt8(dimByte, entryOffset + 0); // width (0 means 256)
    out.writeUInt8(dimByte, entryOffset + 1); // height (0 means 256)
    out.writeUInt8(0, entryOffset + 2); // color palette
    out.writeUInt8(0, entryOffset + 3); // reserved
    out.writeUInt16LE(1, entryOffset + 4); // color planes
    out.writeUInt16LE(32, entryOffset + 6); // bits per pixel
    out.writeUInt32LE(item.data.length, entryOffset + 8); // byte size of image payload
    out.writeUInt32LE(offset, entryOffset + 12); // file offset of image payload

    item.data.copy(out, offset);
    offset += item.data.length;
  });

  return out;
}

function createRoundedSharpPipeline(size) {
  const radius = Math.round(size * 0.2);
  const maskSvg = Buffer.from(
    `<svg width="${size}" height="${size}" xmlns="http://www.w3.org/2000/svg"><rect x="0" y="0" width="${size}" height="${size}" rx="${radius}" ry="${radius}" fill="#ffffff"/></svg>`
  );

  return sharp(SOURCE_IMAGE)
    .resize(size, size, { fit: 'cover', kernel: 'lanczos3' })
    .ensureAlpha()
    .composite([{ input: maskSvg, blend: 'dest-in' }]);
}

async function createRoundedPng(size) {
  return createRoundedSharpPipeline(size)
    .png({ compressionLevel: 9 })
    .toBuffer();
}

async function createRoundedBmpDib(size) {
  const { data } = await createRoundedSharpPipeline(size)
    .raw()
    .toBuffer({ resolveWithObject: true });
  return buildBmpDibIconPayload(size, data);
}

async function main() {
  if (!fs.existsSync(SOURCE_IMAGE)) {
    throw new Error(`Missing source icon artwork: ${SOURCE_IMAGE}`);
  }
  fs.mkdirSync(BUILD_DIR, { recursive: true });

  // 1. High-res 512x512 desktop PNG icon (Notification / fallback / installer header)
  const icon512 = await createRoundedPng(512);
  fs.writeFileSync(path.join(BUILD_DIR, 'icon.png'), icon512);

  // 2. Crisp 32x32 tray PNG icon for Windows 11 notification area fallback
  const tray32 = await createRoundedPng(32);
  fs.writeFileSync(path.join(BUILD_DIR, 'tray-icon.png'), tray32);

  // 3. Multi-resolution Windows 11 .ico (16, 24, 32, 48, 64, 96, 128 BMP DIB + 256 PNG)
  //    Includes 96x96 for crisp 300% DPI scaling on 4K displays.
  const icoSizes = [16, 24, 32, 48, 64, 96, 128, 256];
  const frames = [];
  for (const size of icoSizes) {
    const data = size >= 256 ? await createRoundedPng(size) : await createRoundedBmpDib(size);
    frames.push({ size, data });
  }
  const icoBuffer = buildWindowsIcoBuffer(frames);
  fs.writeFileSync(path.join(BUILD_DIR, 'icon.ico'), icoBuffer);

  console.log(
    `Generated Windows 11 desktop icons in build/: icon.ico (${icoBuffer.length} bytes, ${icoSizes.length} resolutions: BMP DIB 16-128 + PNG 256), icon.png (512x512), tray-icon.png (32x32).`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
