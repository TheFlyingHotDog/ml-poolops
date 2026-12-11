import net from 'net';
import tls from 'tls';
import zlib from 'zlib';
import type { OutboundProxyConfig } from '../shared/types.ts';

/**
 * Zero-Dependency Pure-Node RFC 1928 SOCKS5h (Remote DNS) + TLS HTTPS Client.
 *
 * Security guarantees:
 *  - Strictly enforces loopback-only proxy hosts ('127.0.0.1' or '::1') and integer ports 1..65535.
 *  - Always sends ATYP = 0x03 (DOMAINNAME) in RFC 1928 CONNECT so DNS resolution happens remotely
 *    at the Tor/SOCKS5h proxy and NEVER leaks queries through the local OS resolver.
 *  - Upgrades https:// targets via tls.connect with strict certificate validation (rejectUnauthorized: true).
 *  - Rejects plain http:// targets unless explicitly permitted by allowPlainHttpForTest in test harnesses.
 *  - Enforces redirect: 'error' (rejects HTTP 3xx responses matching fetch(..., { redirect: 'error' })).
 *  - Completely ignores process.env.HTTP_PROXY / HTTPS_PROXY / ALL_PROXY.
 */

export const DEFAULT_OUTBOUND_PROXY_CONFIG: OutboundProxyConfig = {
  enabled: false,
  mode: 'direct',
  host: '127.0.0.1',
  port: 9050,
  applyToIndexer: true,
  applyToReleaseChecks: true,
  failClosedWhenProxyDown: true,
};

export interface Socks5ProxyOptions {
  host: '127.0.0.1' | '::1';
  port: number;
  timeoutMs?: number;
  allowPlainHttpForTest?: boolean;
}

export interface LoopbackProxyValidationResult {
  ok: boolean;
  host?: '127.0.0.1' | '::1';
  port?: number;
  error?: string;
}

export interface Socks5HandshakeProbeResult {
  reachable: boolean;
  latencyMs: number | null;
  error: string | null;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 250;
const MAX_TIMEOUT_MS = 60_000;
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_CHUNK_LINE_BYTES = 2 * 1024;
const MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;
const CRLF = Buffer.from('\r\n', 'ascii');
const HEADER_END = Buffer.from('\r\n\r\n', 'ascii');
const HTTP_METHOD_TOKEN_RE = /^[A-Z!#$%&'*+\-.^_`|~]{1,24}$/;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const SOCKS5_REPLY_ERRORS: Record<number, string> = {
  0x01: 'general SOCKS server failure',
  0x02: 'connection not allowed by ruleset',
  0x03: 'network unreachable',
  0x04: 'host unreachable',
  0x05: 'connection refused by destination host',
  0x06: 'TTL expired',
  0x07: 'command not supported',
  0x08: 'address type not supported',
};

/**
 * Strictly validates that an outbound SOCKS5h proxy target is a local loopback IP
 * ('127.0.0.1' or '::1') and an integer TCP port in 1..65535.
 * Rejects hostnames ('localhost'), non-loopback IPs, wildcard addresses, and out-of-range ports.
 */
export function validateLoopbackProxyHostPort(
  host: string,
  port: number
): LoopbackProxyValidationResult {
  if (typeof host !== 'string') {
    return { ok: false, error: "Proxy host must be strictly '127.0.0.1' or '::1'." };
  }
  const trimmed = host.trim();
  if (trimmed !== '127.0.0.1' && trimmed !== '::1') {
    return {
      ok: false,
      error: `Non-loopback proxy host '${trimmed || '(empty)'}' rejected. Only '127.0.0.1' or '::1' is allowed.`,
    };
  }
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      ok: false,
      error: `Invalid proxy port '${String(port)}'. Port must be an integer between 1 and 65535.`,
    };
  }
  return { ok: true, host: trimmed, port };
}

/**
 * Formats a validated loopback proxy host & port as a socks5h:// endpoint string.
 */
export function formatLoopbackProxyEndpoint(host: '127.0.0.1' | '::1', port: number): string {
  return host === '::1' ? `socks5h://[::1]:${port}` : `socks5h://${host}:${port}`;
}

function clampTimeoutMs(timeoutMs?: number, fallback = DEFAULT_TIMEOUT_MS): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) return fallback;
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(timeoutMs)));
}

/**
 * Deterministic buffered byte reader for Node net.Socket / tls.TLSSocket streams.
 * Prevents TCP fragmentation bugs and preserves unread bytes across SOCKS5 -> TLS/HTTP handoff.
 */
class SocketByteReader {
  private readonly stream: net.Socket;
  private buffer: Buffer = Buffer.alloc(0);
  private ended = false;
  private terminalError: Error | null = null;
  private detached = false;
  private pending:
    | {
        mode: 'exact';
        needed: number;
        resolve: (buf: Buffer) => void;
        reject: (err: Error) => void;
      }
    | {
        mode: 'until';
        delimiter: Buffer;
        maxBytes: number;
        resolve: (buf: Buffer) => void;
        reject: (err: Error) => void;
      }
    | {
        mode: 'eof';
        maxBytes: number;
        resolve: (buf: Buffer) => void;
        reject: (err: Error) => void;
      }
    | null = null;

  private readonly onData = (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.length === 0) return;
    this.buffer = this.buffer.length === 0 ? buf : Buffer.concat([this.buffer, buf]);
    this.flushPending();
  };

  private readonly onEnd = () => {
    this.ended = true;
    this.flushPending();
  };

  private readonly onClose = () => {
    this.ended = true;
    this.flushPending();
  };

  private readonly onError = (err: Error) => {
    if (!this.terminalError) {
      this.terminalError = err instanceof Error ? err : new Error(String(err));
    }
    this.flushPending();
  };

  constructor(stream: net.Socket) {
    this.stream = stream;
    stream.on('data', this.onData);
    stream.on('end', this.onEnd);
    stream.on('close', this.onClose);
    stream.on('error', this.onError);
  }

  public abort(err: Error): void {
    if (!this.terminalError) {
      this.terminalError = err;
    }
    this.flushPending();
  }

  public detachAndUnshift(): void {
    if (this.detached) return;
    this.detached = true;
    this.stream.pause();
    this.stream.removeListener('data', this.onData);
    this.stream.removeListener('end', this.onEnd);
    this.stream.removeListener('close', this.onClose);
    this.stream.removeListener('error', this.onError);
    if (this.buffer.length > 0) {
      const leftover = this.buffer;
      this.buffer = Buffer.alloc(0);
      this.stream.unshift(leftover);
    }
  }

  public readExact(needed: number): Promise<Buffer> {
    if (needed <= 0) return Promise.resolve(Buffer.alloc(0));
    if (this.buffer.length >= needed) {
      const out = this.buffer.subarray(0, needed);
      this.buffer = this.buffer.subarray(needed);
      return Promise.resolve(out);
    }
    if (this.terminalError) return Promise.reject(this.terminalError);
    if (this.ended) {
      return Promise.reject(
        new Error(`Unexpected EOF while reading ${needed} bytes (received ${this.buffer.length}).`)
      );
    }
    return new Promise<Buffer>((resolve, reject) => {
      this.pending = { mode: 'exact', needed, resolve, reject };
      this.flushPending();
    });
  }

  public readUntil(delimiter: Buffer, maxBytes: number): Promise<Buffer> {
    const idx = this.buffer.indexOf(delimiter);
    if (idx !== -1) {
      const endPos = idx + delimiter.length;
      if (endPos > maxBytes) {
        return Promise.reject(new Error(`Stream frame exceeded ${maxBytes} byte limit.`));
      }
      const out = this.buffer.subarray(0, endPos);
      this.buffer = this.buffer.subarray(endPos);
      return Promise.resolve(out);
    }
    if (this.buffer.length > maxBytes) {
      return Promise.reject(new Error(`Stream frame exceeded ${maxBytes} byte limit.`));
    }
    if (this.terminalError) return Promise.reject(this.terminalError);
    if (this.ended) {
      return Promise.reject(new Error('Unexpected EOF before delimiter was received.'));
    }
    return new Promise<Buffer>((resolve, reject) => {
      this.pending = { mode: 'until', delimiter, maxBytes, resolve, reject };
      this.flushPending();
    });
  }

  public readToEnd(maxBytes: number): Promise<Buffer> {
    if (this.buffer.length > maxBytes) {
      return Promise.reject(new Error(`HTTP response body exceeded ${maxBytes} byte limit.`));
    }
    if (this.terminalError) return Promise.reject(this.terminalError);
    if (this.ended) {
      const out = this.buffer;
      this.buffer = Buffer.alloc(0);
      return Promise.resolve(out);
    }
    return new Promise<Buffer>((resolve, reject) => {
      this.pending = { mode: 'eof', maxBytes, resolve, reject };
      this.flushPending();
    });
  }

  private flushPending(): void {
    const req = this.pending;
    if (!req) return;

    if (this.terminalError) {
      this.pending = null;
      req.reject(this.terminalError);
      return;
    }

    if (req.mode === 'exact') {
      if (this.buffer.length >= req.needed) {
        const out = this.buffer.subarray(0, req.needed);
        this.buffer = this.buffer.subarray(req.needed);
        this.pending = null;
        req.resolve(out);
      } else if (this.ended) {
        this.pending = null;
        req.reject(
          new Error(
            `Unexpected EOF while reading ${req.needed} bytes (received ${this.buffer.length}).`
          )
        );
      }
      return;
    }

    if (req.mode === 'until') {
      const idx = this.buffer.indexOf(req.delimiter);
      if (idx !== -1) {
        const endPos = idx + req.delimiter.length;
        this.pending = null;
        if (endPos > req.maxBytes) {
          req.reject(new Error(`Stream frame exceeded ${req.maxBytes} byte limit.`));
          return;
        }
        const out = this.buffer.subarray(0, endPos);
        this.buffer = this.buffer.subarray(endPos);
        req.resolve(out);
      } else if (this.buffer.length > req.maxBytes) {
        this.pending = null;
        req.reject(new Error(`Stream frame exceeded ${req.maxBytes} byte limit.`));
      } else if (this.ended) {
        this.pending = null;
        req.reject(new Error('Unexpected EOF before delimiter was received.'));
      }
      return;
    }

    if (req.mode === 'eof') {
      if (this.buffer.length > req.maxBytes) {
        this.pending = null;
        req.reject(new Error(`HTTP response body exceeded ${req.maxBytes} byte limit.`));
      } else if (this.ended) {
        const out = this.buffer;
        this.buffer = Buffer.alloc(0);
        this.pending = null;
        req.resolve(out);
      }
    }
  }
}

function writeAll(socket: net.Socket, payload: Buffer): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (socket.destroyed) {
      reject(new Error('Socket destroyed before write completed.'));
      return;
    }
    socket.write(payload, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function connectLoopbackSocket(
  host: '127.0.0.1' | '::1',
  port: number,
  onCancelRegister: (fn: (err: Error) => void) => void
): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    let settled = false;
    const socket = net.createConnection({
      host,
      port,
      family: host === '::1' ? 6 : 4,
    });
    socket.setNoDelay(true);

    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      socket.removeListener('connect', onConnect);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      if (err) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        reject(err);
      } else {
        resolve(socket);
      }
    };

    const onConnect = () => finish(null);
    const onError = (err: Error) =>
      finish(new Error(`SOCKS5 proxy connection failed (${host}:${port}): ${err.message}`));
    const onClose = () =>
      finish(new Error(`SOCKS5 proxy closed connection before handshake (${host}:${port}).`));

    socket.once('connect', onConnect);
    socket.once('error', onError);
    socket.once('close', onClose);

    onCancelRegister((cancelErr) => {
      finish(cancelErr);
    });
  });
}

async function performSocks5Greeting(socket: net.Socket, reader: SocketByteReader): Promise<void> {
  // RFC 1928 Greeting: VER=0x05, NMETHODS=0x01, METHOD=0x00 (NO AUTHENTICATION REQUIRED)
  await writeAll(socket, Buffer.from([0x05, 0x01, 0x00]));
  const reply = await reader.readExact(2);
  if (reply[0] !== 0x05) {
    throw new Error(`Invalid SOCKS5 greeting version byte: 0x${reply[0].toString(16)}.`);
  }
  if (reply[1] === 0xff) {
    throw new Error('SOCKS5 proxy rejected no-authentication method (0xFF).');
  }
  if (reply[1] !== 0x00) {
    throw new Error(`Unsupported SOCKS5 authentication method selected: 0x${reply[1].toString(16)}.`);
  }
}

async function performSocks5ConnectDomain(
  socket: net.Socket,
  reader: SocketByteReader,
  targetHost: string,
  targetPort: number
): Promise<void> {
  const hostBytes = Buffer.from(targetHost, 'ascii');
  if (hostBytes.length < 1 || hostBytes.length > 255) {
    throw new Error('Target hostname length must be between 1 and 255 bytes for SOCKS5h CONNECT.');
  }
  // RFC 1928 CONNECT with ATYP = 0x03 (DOMAINNAME -> remote DNS resolution at proxy)
  const req = Buffer.allocUnsafe(7 + hostBytes.length);
  req[0] = 0x05; // VER
  req[1] = 0x01; // CMD = CONNECT
  req[2] = 0x00; // RSV
  req[3] = 0x03; // ATYP = DOMAINNAME (socks5h remote DNS)
  req[4] = hostBytes.length;
  hostBytes.copy(req, 5);
  req.writeUInt16BE(targetPort, 5 + hostBytes.length);

  await writeAll(socket, req);

  const head = await reader.readExact(4);
  if (head[0] !== 0x05) {
    throw new Error(`Invalid SOCKS5 CONNECT reply version byte: 0x${head[0].toString(16)}.`);
  }
  if (head[1] !== 0x00) {
    const desc = SOCKS5_REPLY_ERRORS[head[1]] || `error code 0x${head[1].toString(16)}`;
    throw new Error(`SOCKS5h CONNECT rejected for ${targetHost}:${targetPort} (${desc}).`);
  }

  const atyp = head[3];
  if (atyp === 0x01) {
    // IPv4 (4 bytes) + port (2 bytes)
    await reader.readExact(6);
  } else if (atyp === 0x03) {
    // Domain length (1 byte) + domain + port (2 bytes)
    const lenBuf = await reader.readExact(1);
    await reader.readExact(lenBuf[0] + 2);
  } else if (atyp === 0x04) {
    // IPv6 (16 bytes) + port (2 bytes)
    await reader.readExact(18);
  } else {
    throw new Error(`Unsupported SOCKS5 reply ATYP: 0x${atyp.toString(16)}.`);
  }
}

function upgradeToTls(
  rawSocket: net.Socket,
  targetHost: string,
  onCancelRegister: (fn: (err: Error) => void) => void
): Promise<tls.TLSSocket> {
  return new Promise<tls.TLSSocket>((resolve, reject) => {
    let settled = false;
    const isIpLiteral = net.isIP(targetHost) !== 0;
    const tlsSocket = tls.connect({
      socket: rawSocket,
      host: targetHost,
      ...(isIpLiteral ? {} : { servername: targetHost }),
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    });

    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      tlsSocket.removeListener('secureConnect', onSecureConnect);
      tlsSocket.removeListener('error', onError);
      tlsSocket.removeListener('close', onClose);
      if (err) {
        try {
          tlsSocket.destroy();
        } catch {
          // ignore
        }
        try {
          rawSocket.destroy();
        } catch {
          // ignore
        }
        reject(err);
      } else {
        resolve(tlsSocket);
      }
    };

    const onSecureConnect = () => {
      if (!tlsSocket.authorized) {
        const authErr = tlsSocket.authorizationError
          ? String(tlsSocket.authorizationError)
          : 'certificate verification failed';
        finish(new Error(`TLS certificate validation failed for ${targetHost}: ${authErr}`));
        return;
      }
      finish(null);
    };
    const onError = (err: Error) =>
      finish(new Error(`TLS handshake failed for ${targetHost}: ${err.message}`));
    const onClose = () =>
      finish(new Error(`TLS socket closed before handshake completed for ${targetHost}.`));

    tlsSocket.once('secureConnect', onSecureConnect);
    tlsSocket.once('error', onError);
    tlsSocket.once('close', onClose);

    onCancelRegister((cancelErr) => {
      finish(cancelErr);
    });
  });
}

function serializeRequestBody(body: RequestInit['body']): Buffer {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof ArrayBuffer) {
    return Buffer.from(body);
  }
  if (body instanceof URLSearchParams) {
    return Buffer.from(body.toString(), 'utf8');
  }
  throw new Error('Unsupported request body type for SOCKS5h HTTPS client.');
}

function buildHttp11RequestBytes(
  parsedUrl: URL,
  init: RequestInit | undefined
): { method: string; payload: Buffer } {
  const method = (init?.method || 'GET').trim().toUpperCase();
  if (!HTTP_METHOD_TOKEN_RE.test(method)) {
    throw new Error(`Invalid HTTP method '${method}'.`);
  }

  const requestTarget = `${parsedUrl.pathname || '/'}${parsedUrl.search || ''}`;
  if (/[\r\n\0]/.test(requestTarget)) {
    throw new Error('Invalid control characters in HTTP request target.');
  }

  const bodyBuf = serializeRequestBody(init?.body);
  const reqHeaders = new Headers(init?.headers);

  // Enforce safe defaults without injecting browser Origin headers
  const hostHeaderValue = parsedUrl.port ? `${parsedUrl.hostname}:${parsedUrl.port}` : parsedUrl.hostname;
  if (!reqHeaders.has('host')) {
    reqHeaders.set('Host', hostHeaderValue);
  }
  reqHeaders.set('Connection', 'close');
  if (!reqHeaders.has('user-agent')) {
    reqHeaders.set('User-Agent', 'ML-PoolOps');
  }
  if (!reqHeaders.has('accept-encoding')) {
    reqHeaders.set('Accept-Encoding', 'identity');
  }
  if (bodyBuf.length > 0 || method === 'POST' || method === 'PUT' || method === 'PATCH') {
    reqHeaders.set('Content-Length', String(bodyBuf.length));
  }

  const lines: string[] = [`${method} ${requestTarget} HTTP/1.1`];
  reqHeaders.forEach((value, name) => {
    if (!HEADER_NAME_RE.test(name)) {
      throw new Error(`Invalid HTTP header name '${name}'.`);
    }
    if (/[\r\n\0]/.test(value)) {
      throw new Error(`Invalid control characters in HTTP header '${name}'.`);
    }
    lines.push(`${name}: ${value}`);
  });
  lines.push('', '');

  const headBuf = Buffer.from(lines.join('\r\n'), 'latin1');
  return {
    method,
    payload: bodyBuf.length > 0 ? Buffer.concat([headBuf, bodyBuf]) : headBuf,
  };
}

function parseContentLengthHeader(values: string[]): number | null {
  if (values.length === 0) return null;
  let parsedLength: number | null = null;
  for (const rawVal of values) {
    for (const part of rawVal.split(',')) {
      const trimmed = part.trim();
      if (!/^\d+$/.test(trimmed)) {
        throw new Error(`Malformed Content-Length header '${trimmed}'.`);
      }
      const num = Number.parseInt(trimmed, 10);
      if (!Number.isSafeInteger(num) || num < 0) {
        throw new Error(`Out-of-range Content-Length header '${trimmed}'.`);
      }
      if (parsedLength !== null && parsedLength !== num) {
        throw new Error('Conflicting duplicate Content-Length headers rejected.');
      }
      parsedLength = num;
    }
  }
  return parsedLength;
}

async function readChunkedBody(reader: SocketByteReader): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  while (true) {
    const lineBuf = await reader.readUntil(CRLF, MAX_CHUNK_LINE_BYTES);
    const lineStr = lineBuf.subarray(0, lineBuf.length - 2).toString('ascii');
    const semiIdx = lineStr.indexOf(';');
    const sizeHex = (semiIdx >= 0 ? lineStr.slice(0, semiIdx) : lineStr).trim();
    if (!/^[0-9a-fA-F]+$/.test(sizeHex)) {
      throw new Error(`Malformed HTTP chunk size '${sizeHex}'.`);
    }
    const chunkSize = Number.parseInt(sizeHex, 16);
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 0) {
      throw new Error('Invalid HTTP chunk size.');
    }

    if (chunkSize === 0) {
      // Consume optional trailer header lines terminated by empty CRLF line
      while (true) {
        const trailerBuf = await reader.readUntil(CRLF, MAX_HEADER_BYTES);
        if (trailerBuf.length === 2) break;
      }
      break;
    }

    if (totalBytes + chunkSize > MAX_RESPONSE_BODY_BYTES) {
      throw new Error(`Chunked HTTP response exceeded ${MAX_RESPONSE_BODY_BYTES} byte limit.`);
    }
    const chunkData = await reader.readExact(chunkSize);
    const trailingCrlf = await reader.readExact(2);
    if (trailingCrlf[0] !== 0x0d || trailingCrlf[1] !== 0x0a) {
      throw new Error('Malformed HTTP chunk terminator (expected CRLF).');
    }
    chunks.push(chunkData);
    totalBytes += chunkSize;
  }

  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
}

async function parseHttp11Response(
  reader: SocketByteReader,
  requestMethod: string
): Promise<Response> {
  let status = 0;
  let statusText = '';
  let headers = new Headers();
  let contentLengthValues: string[] = [];
  let transferEncodingValues: string[] = [];

  // Skip interim 1xx responses (e.g. 100 Continue) if any
  for (let interimAttempt = 0; interimAttempt < 4; interimAttempt += 1) {
    const headerBlock = await reader.readUntil(HEADER_END, MAX_HEADER_BYTES);
    const headerText = headerBlock.subarray(0, headerBlock.length - 4).toString('latin1');
    const lines = headerText.split('\r\n');
    const statusLine = lines[0] || '';
    const match = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/.exec(statusLine);
    if (!match) {
      throw new Error(`Malformed HTTP status line: '${statusLine.slice(0, 80)}'.`);
    }

    status = Number.parseInt(match[1], 10);
    statusText = (match[2] || '').trim();
    headers = new Headers();
    contentLengthValues = [];
    transferEncodingValues = [];

    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line) continue;
      const colonIdx = line.indexOf(':');
      if (colonIdx <= 0) continue;
      const name = line.slice(0, colonIdx).trim();
      const value = line.slice(colonIdx + 1).trim();
      if (!HEADER_NAME_RE.test(name)) continue;
      const lower = name.toLowerCase();
      if (lower === 'content-length') {
        contentLengthValues.push(value);
      } else if (lower === 'transfer-encoding') {
        transferEncodingValues.push(value);
      }
      try {
        headers.append(name, value);
      } catch {
        // Ignore unrepresentable response header values cleanly
      }
    }

    if (status >= 100 && status < 200 && status !== 101) {
      continue;
    }
    break;
  }

  if (status < 200 || status > 599) {
    throw new Error(`Unsupported HTTP status code ${status}.`);
  }

  // Strictly enforce redirect: 'error' matching standard fetch(..., { redirect: 'error' })
  if (status >= 300 && status < 400) {
    throw new TypeError(
      `SOCKS5h fetch rejected HTTP ${status} redirect response (redirect policy is 'error').`
    );
  }

  const isBodylessStatus = requestMethod === 'HEAD' || status === 204 || status === 205;
  let bodyBuf: Buffer;

  if (isBodylessStatus) {
    bodyBuf = Buffer.alloc(0);
  } else {
    const isChunked = transferEncodingValues.some((v) =>
      v
        .split(',')
        .map((tok) => tok.trim().toLowerCase())
        .includes('chunked')
    );
    if (isChunked) {
      bodyBuf = await readChunkedBody(reader);
    } else {
      const contentLength = parseContentLengthHeader(contentLengthValues);
      if (contentLength !== null) {
        if (contentLength > MAX_RESPONSE_BODY_BYTES) {
          throw new Error(`HTTP response Content-Length (${contentLength}) exceeds maximum limit.`);
        }
        bodyBuf = await reader.readExact(contentLength);
      } else {
        bodyBuf = await reader.readToEnd(MAX_RESPONSE_BODY_BYTES);
      }
    }
  }

  // Decompress if server sent gzip/deflate/br despite Accept-Encoding: identity
  const contentEncoding = (headers.get('content-encoding') || '').trim().toLowerCase();
  if (bodyBuf.length > 0 && contentEncoding && contentEncoding !== 'identity') {
    if (contentEncoding === 'gzip' || contentEncoding === 'x-gzip') {
      bodyBuf = zlib.gunzipSync(bodyBuf, { maxOutputLength: MAX_RESPONSE_BODY_BYTES });
      headers.delete('content-encoding');
      headers.delete('content-length');
    } else if (contentEncoding === 'deflate') {
      bodyBuf = zlib.inflateSync(bodyBuf, { maxOutputLength: MAX_RESPONSE_BODY_BYTES });
      headers.delete('content-encoding');
      headers.delete('content-length');
    } else if (contentEncoding === 'br') {
      bodyBuf = zlib.brotliDecompressSync(bodyBuf, { maxOutputLength: MAX_RESPONSE_BODY_BYTES });
      headers.delete('content-encoding');
      headers.delete('content-length');
    }
  }

  const responseBody = isBodylessStatus ? null : new Uint8Array(bodyBuf);
  return new Response(responseBody, {
    status,
    statusText,
    headers,
  });
}

/**
 * Performs an HTTPS (or loopback-test HTTP) request over a local loopback RFC 1928 SOCKS5h proxy,
 * resolving target hostnames remotely via ATYP = 0x03 and verifying TLS certificates strictly.
 */
export async function socks5hFetch(
  url: string,
  init: RequestInit | undefined,
  proxy: Socks5ProxyOptions
): Promise<Response> {
  const validProxy = validateLoopbackProxyHostPort(proxy?.host, proxy?.port);
  if (!validProxy.ok || !validProxy.host || !validProxy.port) {
    throw new Error(validProxy.error || 'Invalid loopback SOCKS5h proxy configuration.');
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error(`Invalid target URL for SOCKS5h fetch: '${String(url)}'.`);
  }

  if (parsedUrl.username || parsedUrl.password) {
    throw new Error('URLs with embedded credentials are rejected by SOCKS5h client.');
  }

  const isHttps = parsedUrl.protocol === 'https:';
  const isHttp = parsedUrl.protocol === 'http:';
  if (!isHttps && !(isHttp && proxy.allowPlainHttpForTest === true)) {
    throw new Error(
      `SOCKS5h client requires https:// URLs (received '${parsedUrl.protocol}').`
    );
  }

  const rawHost =
    parsedUrl.hostname.startsWith('[') && parsedUrl.hostname.endsWith(']')
      ? parsedUrl.hostname.slice(1, -1)
      : parsedUrl.hostname;
  if (!rawHost || /[\r\n\0\s]/.test(rawHost)) {
    throw new Error('Invalid target hostname for SOCKS5h fetch.');
  }
  const targetPort = parsedUrl.port
    ? Number.parseInt(parsedUrl.port, 10)
    : isHttps
      ? 443
      : 80;
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    throw new Error(`Invalid target port '${parsedUrl.port}' for SOCKS5h fetch.`);
  }

  const signal = init?.signal;
  if (signal?.aborted) {
    const reason =
      signal.reason instanceof Error
        ? signal.reason
        : new Error(String(signal.reason || 'The operation was aborted.'));
    throw reason;
  }

  const timeoutMs = clampTimeoutMs(proxy.timeoutMs, DEFAULT_TIMEOUT_MS);
  let rawSocket: net.Socket | null = null;
  let activeStream: net.Socket | null = null;
  let activeReader: SocketByteReader | null = null;
  let cancelCurrentStep: ((err: Error) => void) | null = null;
  let abortError: Error | null = null;

  const triggerAbort = (err: Error) => {
    if (abortError) return;
    abortError = err;
    if (cancelCurrentStep) {
      cancelCurrentStep(err);
    }
    if (activeReader) {
      activeReader.abort(err);
    }
    if (activeStream && activeStream !== rawSocket) {
      try {
        activeStream.destroy(err);
      } catch {
        // ignore
      }
    }
    if (rawSocket) {
      try {
        rawSocket.destroy(err);
      } catch {
        // ignore
      }
    }
  };

  const onSignalAbort = () => {
    const reason =
      signal?.reason instanceof Error
        ? signal.reason
        : new Error(String(signal?.reason || 'SOCKS5h request aborted.'));
    triggerAbort(reason);
  };

  if (signal) {
    signal.addEventListener('abort', onSignalAbort, { once: true });
  }

  const timeoutTimer = setTimeout(() => {
    triggerAbort(
      new Error(`SOCKS5h request timed out after ${timeoutMs}ms (${rawHost}:${targetPort}).`)
    );
  }, timeoutMs);
  timeoutTimer.unref?.();

  try {
    const { method, payload } = buildHttp11RequestBytes(parsedUrl, init);

    rawSocket = await connectLoopbackSocket(validProxy.host, validProxy.port, (fn) => {
      cancelCurrentStep = fn;
    });
    cancelCurrentStep = null;
    if (abortError) throw abortError;

    // Attach silent fallback error listener so post-teardown RST never becomes an unhandled error
    rawSocket.on('error', () => {
      // handled by reader / cleanup
    });

    const socksReader = new SocketByteReader(rawSocket);
    activeReader = socksReader;

    await performSocks5Greeting(rawSocket, socksReader);
    await performSocks5ConnectDomain(rawSocket, socksReader, rawHost, targetPort);

    socksReader.detachAndUnshift();
    activeReader = null;
    if (abortError) throw abortError;

    if (isHttps) {
      const tlsSocket = await upgradeToTls(rawSocket, rawHost, (fn) => {
        cancelCurrentStep = fn;
      });
      cancelCurrentStep = null;
      if (abortError) throw abortError;
      tlsSocket.on('error', () => {
        // handled by reader / cleanup
      });
      activeStream = tlsSocket;
    } else {
      activeStream = rawSocket;
    }

    const httpReader = new SocketByteReader(activeStream);
    activeReader = httpReader;
    activeStream.resume();

    await writeAll(activeStream, payload);
    const response = await parseHttp11Response(httpReader, method);
    return response;
  } finally {
    clearTimeout(timeoutTimer);
    if (signal) {
      signal.removeEventListener('abort', onSignalAbort);
    }
    if (activeStream && activeStream !== rawSocket) {
      try {
        activeStream.destroy();
      } catch {
        // ignore
      }
    }
    if (rawSocket) {
      try {
        rawSocket.destroy();
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Probes a local loopback SOCKS5 proxy via a real TCP connect + RFC 1928 greeting
 * (0x05 0x01 0x00 -> verifies 0x05 0x00) without sending CONNECT or any external traffic.
 */
export async function probeSocks5ProxyHandshake(
  host: '127.0.0.1' | '::1',
  port: number,
  timeoutMs = 3_000
): Promise<Socks5HandshakeProbeResult> {
  const validProxy = validateLoopbackProxyHostPort(host, port);
  if (!validProxy.ok || !validProxy.host || !validProxy.port) {
    return {
      reachable: false,
      latencyMs: null,
      error: validProxy.error || 'Invalid loopback SOCKS5 proxy host or port.',
    };
  }

  const effectiveTimeoutMs = clampTimeoutMs(timeoutMs, 3_000);
  const startMs = Date.now();
  let rawSocket: net.Socket | null = null;
  let reader: SocketByteReader | null = null;
  let cancelConnect: ((err: Error) => void) | null = null;

  const timer = setTimeout(() => {
    const err = new Error(
      `SOCKS5 handshake timed out after ${effectiveTimeoutMs}ms (${validProxy.host}:${validProxy.port}).`
    );
    if (cancelConnect) cancelConnect(err);
    if (reader) reader.abort(err);
    if (rawSocket) {
      try {
        rawSocket.destroy(err);
      } catch {
        // ignore
      }
    }
  }, effectiveTimeoutMs);
  timer.unref?.();

  try {
    rawSocket = await connectLoopbackSocket(validProxy.host, validProxy.port, (fn) => {
      cancelConnect = fn;
    });
    cancelConnect = null;
    rawSocket.on('error', () => {
      // handled by reader / catch
    });
    reader = new SocketByteReader(rawSocket);
    await performSocks5Greeting(rawSocket, reader);
    const latencyMs = Math.max(1, Date.now() - startMs);
    return { reachable: true, latencyMs, error: null };
  } catch (err) {
    return {
      reachable: false,
      latencyMs: null,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
    if (rawSocket) {
      try {
        rawSocket.destroy();
      } catch {
        // ignore
      }
    }
  }
}
