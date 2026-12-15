import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { isPathInside } from './userDataStore.ts';

export interface SafeZipExtractOptions {
  maxEntries?: number;
  maxTotalUncompressedBytes?: number;
  maxSingleFileBytes?: number;
}

export interface SafeZipExtractResult {
  extractedFiles: string[];
  totalUncompressedBytes: number;
}

export interface LocatedCoreBinaries {
  nodeExe: string;
  walletExe: string;
  binaryDir: string;
  siblingDlls: string[];
}

const DEFAULT_MAX_ENTRIES = 256;
const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024; // 512 MiB
const DEFAULT_MAX_SINGLE_FILE_BYTES = 256 * 1024 * 1024; // 256 MiB
const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;
const MAX_EOCD_SEARCH_WINDOW = 65_557; // 22-byte header + max 65535 comment

// Precomputed IEEE 802.3 CRC-32 table
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function findEocdOffset(buf: Buffer): number {
  if (buf.length < 22) {
    throw new Error('Invalid ZIP archive: file is too small to contain an EOCD header.');
  }
  const minOffset = Math.max(0, buf.length - MAX_EOCD_SEARCH_WINDOW);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIGNATURE) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        return i;
      }
    }
  }
  throw new Error('Invalid or truncated ZIP archive: EOCD signature not found.');
}

function validateAndNormalizeEntryPath(rawName: string): {
  relativePosix: string;
  isDirectory: boolean;
} {
  if (typeof rawName !== 'string' || rawName.length === 0) {
    throw new Error('Invalid ZIP entry: empty file name.');
  }
  if (/[\u0000-\u001f\u007f]/.test(rawName)) {
    throw new Error(`Unsafe ZIP entry contains control characters: ${JSON.stringify(rawName)}`);
  }
  const normalized = rawName.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized) || normalized.startsWith('//')) {
    throw new Error(`Unsafe absolute ZIP entry path rejected: "${rawName}"`);
  }
  const isDirectory = normalized.endsWith('/');
  const trimmed = isDirectory ? normalized.slice(0, -1) : normalized;
  if (!trimmed) {
    return { relativePosix: '', isDirectory: true };
  }
  const segments = trimmed.split('/');
  const windowsReservedNameRe = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\s*\.|$)/i;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Unsafe path traversal segment in ZIP entry: "${rawName}"`);
    }
    if (seg.includes(':') || /[<>:"|?*\x00-\x1f]/.test(seg)) {
      throw new Error(`Unsafe drive/stream or forbidden Windows character in ZIP entry: "${rawName}"`);
    }
    if (seg.endsWith('.') || seg.endsWith(' ')) {
      throw new Error(`Unsafe trailing dot/space in ZIP entry path: "${rawName}"`);
    }
    if (windowsReservedNameRe.test(seg)) {
      throw new Error(`Unsafe Windows reserved device name in ZIP entry: "${rawName}"`);
    }
  }
  return { relativePosix: segments.join('/'), isDirectory };
}

export function extractZipBufferSafely(
  zipBuffer: Buffer,
  destDir: string,
  options: SafeZipExtractOptions = {}
): SafeZipExtractResult {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxTotalBytes = options.maxTotalUncompressedBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const maxSingleBytes = options.maxSingleFileBytes ?? DEFAULT_MAX_SINGLE_FILE_BYTES;

  const eocdOffset = findEocdOffset(zipBuffer);
  const diskNumber = zipBuffer.readUInt16LE(eocdOffset + 4);
  const centralDirDisk = zipBuffer.readUInt16LE(eocdOffset + 6);
  if (diskNumber !== 0 || centralDirDisk !== 0) {
    throw new Error('Multi-disk ZIP archives are not supported.');
  }
  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0xffff || centralDirSize === 0xffffffff || centralDirOffset === 0xffffffff) {
    throw new Error('ZIP64 archives are not supported.');
  }
  if (totalEntries > maxEntries) {
    throw new Error(`ZIP archive exceeds max entries limit (${totalEntries} > ${maxEntries}).`);
  }
  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new Error('Corrupted ZIP archive: central directory extends past EOCD.');
  }

  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });
  const canonicalDest = fs.realpathSync(resolvedDest);

  const extractedFiles: string[] = [];
  const seenNormalizedPaths = new Set<string>();
  let totalUncompressedBytes = 0;
  let cursor = centralDirOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > centralDirOffset + centralDirSize) {
      throw new Error('Corrupted ZIP archive: truncated central directory entry.');
    }
    if (zipBuffer.readUInt32LE(cursor) !== CENTRAL_DIR_SIGNATURE) {
      throw new Error('Corrupted ZIP archive: invalid central directory signature.');
    }

    const versionMadeBy = zipBuffer.readUInt16LE(cursor + 4);
    const generalPurposeFlags = zipBuffer.readUInt16LE(cursor + 8);
    const compressionMethod = zipBuffer.readUInt16LE(cursor + 10);
    const expectedCrc32 = zipBuffer.readUInt32LE(cursor + 16);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24);
    const fileNameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const externalAttr = zipBuffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + fileNameLen;
    if (nameEnd + extraLen + commentLen > centralDirOffset + centralDirSize) {
      throw new Error('Corrupted ZIP archive: entry metadata exceeds central directory bounds.');
    }

    const rawName = zipBuffer.subarray(nameStart, nameEnd).toString('utf8');
    cursor = nameEnd + extraLen + commentLen;

    if ((generalPurposeFlags & 0x0001) !== 0) {
      throw new Error(`Encrypted ZIP entries are not supported: "${rawName}"`);
    }

    // Reject Unix symlinks (host OS 3 = Unix, S_IFLNK = 0o120000)
    const unixMode = (externalAttr >>> 16) & 0o170000;
    const madeByHost = versionMadeBy >>> 8;
    if (unixMode === 0o120000 || (madeByHost === 3 && unixMode === 0o120000)) {
      throw new Error(`Unsafe symlink entry rejected in ZIP archive: "${rawName}"`);
    }

    const { relativePosix, isDirectory } = validateAndNormalizeEntryPath(rawName);
    if (!relativePosix) {
      continue;
    }

    const targetPath = path.resolve(canonicalDest, ...relativePosix.split('/'));
    if (!isPathInside(targetPath, canonicalDest)) {
      throw new Error(`Unsafe ZIP entry resolves outside target directory: "${rawName}"`);
    }

    if (isDirectory) {
      fs.mkdirSync(targetPath, { recursive: true });
      continue;
    }

    const dedupeKey = relativePosix.toLowerCase();
    if (seenNormalizedPaths.has(dedupeKey)) {
      throw new Error(`Duplicate ZIP entry rejected: "${rawName}"`);
    }
    seenNormalizedPaths.add(dedupeKey);

    if (uncompressedSize > maxSingleBytes) {
      throw new Error(
        `ZIP entry "${rawName}" exceeds single-file size limit (${uncompressedSize} > ${maxSingleBytes}).`
      );
    }
    if (totalUncompressedBytes + uncompressedSize > maxTotalBytes) {
      throw new Error(
        `ZIP archive exceeds total uncompressed size limit (${totalUncompressedBytes + uncompressedSize} > ${maxTotalBytes}).`
      );
    }

    if (localHeaderOffset + 30 > zipBuffer.length) {
      throw new Error(`Corrupted ZIP archive: local header out of bounds for "${rawName}".`);
    }
    if (zipBuffer.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_SIGNATURE) {
      throw new Error(`Corrupted ZIP archive: invalid local file header for "${rawName}".`);
    }
    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > centralDirOffset) {
      throw new Error(`Corrupted ZIP archive: compressed data out of bounds for "${rawName}".`);
    }

    const compressedSlice = zipBuffer.subarray(dataStart, dataEnd);
    let fileContent: Buffer;
    if (compressionMethod === 0) {
      fileContent = Buffer.from(compressedSlice);
    } else if (compressionMethod === 8) {
      const remainingBudget = Math.min(maxSingleBytes, maxTotalBytes - totalUncompressedBytes);
      fileContent = zlib.inflateRawSync(compressedSlice, { maxOutputLength: remainingBudget });
    } else {
      throw new Error(
        `Unsupported ZIP compression method ${compressionMethod} for entry "${rawName}".`
      );
    }

    if (fileContent.length !== uncompressedSize) {
      throw new Error(
        `Corrupted ZIP entry "${rawName}": uncompressed size mismatch (${fileContent.length} !== ${uncompressedSize}).`
      );
    }
    const actualCrc = computeCrc32(fileContent);
    if (actualCrc !== expectedCrc32) {
      throw new Error(
        `Corrupted ZIP entry "${rawName}": CRC-32 mismatch (0x${actualCrc.toString(16)} !== 0x${expectedCrc32.toString(16)}).`
      );
    }

    totalUncompressedBytes += fileContent.length;
    if (totalUncompressedBytes > maxTotalBytes) {
      throw new Error(`ZIP archive exceeds total uncompressed size limit (${maxTotalBytes}).`);
    }

    const parentDir = path.dirname(targetPath);
    fs.mkdirSync(parentDir, { recursive: true });
    if (!isPathInside(fs.realpathSync(parentDir), canonicalDest)) {
      throw new Error(`Unsafe symlinked parent directory detected during ZIP extraction: "${rawName}"`);
    }

    fs.writeFileSync(targetPath, fileContent);
    extractedFiles.push(targetPath);
  }

  return { extractedFiles, totalUncompressedBytes };
}

export function extractZipFileSafely(
  zipFilePath: string,
  destDir: string,
  options: SafeZipExtractOptions = {}
): SafeZipExtractResult {
  const buf = fs.readFileSync(zipFilePath);
  return extractZipBufferSafely(buf, destDir, options);
}

/**
 * Locates `node-daemon.exe` and `wallet-rpc-daemon.exe` in either the extraction root
 * or a 1-level nested subdirectory (standard Mintlayer_Node_win_*.zip layout).
 */
export function locateExtractedCoreBinaries(extractRoot: string): LocatedCoreBinaries {
  const canonicalRoot = fs.realpathSync(path.resolve(extractRoot));
  const candidateDirs: string[] = [canonicalRoot];

  const rootEntries = fs.readdirSync(canonicalRoot, { withFileTypes: true });
  for (const entry of rootEntries) {
    if (entry.isDirectory()) {
      const sub = path.resolve(canonicalRoot, entry.name);
      if (isPathInside(fs.realpathSync(sub), canonicalRoot)) {
        candidateDirs.push(sub);
      }
    }
  }

  let foundNode: string | null = null;
  let foundWallet: string | null = null;
  let foundDir: string | null = null;

  for (const dir of candidateDirs) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    let dirNode: string | null = null;
    let dirWallet: string | null = null;
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (lower === 'node-daemon.exe') {
        dirNode = path.resolve(dir, entry.name);
      } else if (lower === 'wallet-rpc-daemon.exe') {
        dirWallet = path.resolve(dir, entry.name);
      }
    }
    if (dirNode && dirWallet) {
      foundNode = dirNode;
      foundWallet = dirWallet;
      foundDir = dir;
      break;
    }
    if (dirNode && !foundNode) foundNode = dirNode;
    if (dirWallet && !foundWallet) foundWallet = dirWallet;
  }

  if (!foundNode) {
    throw new Error('Extracted Mintlayer Core archive does not contain node-daemon.exe.');
  }
  if (!foundWallet) {
    throw new Error('Extracted Mintlayer Core archive does not contain wallet-rpc-daemon.exe.');
  }
  const binaryDir = foundDir ?? path.dirname(foundNode);
  const siblingDlls: string[] = [];
  const seenDllPaths = new Set<string>();
  const dllSearchDirs = Array.from(
    new Set([binaryDir, path.dirname(foundNode), path.dirname(foundWallet)])
  );
  for (const dllDir of dllSearchDirs) {
    if (!isPathInside(fs.realpathSync(dllDir), canonicalRoot)) continue;
    for (const entry of fs.readdirSync(dllDir, { withFileTypes: true })) {
      if (entry.isFile() && /\.dll$/i.test(entry.name)) {
        const dllPath = path.resolve(dllDir, entry.name);
        const dedupeKey = dllPath.toLowerCase();
        if (!seenDllPaths.has(dedupeKey) && isPathInside(dllPath, canonicalRoot)) {
          seenDllPaths.add(dedupeKey);
          siblingDlls.push(dllPath);
        }
      }
    }
  }

  return {
    nodeExe: foundNode,
    walletExe: foundWallet,
    binaryDir,
    siblingDlls,
  };
}
