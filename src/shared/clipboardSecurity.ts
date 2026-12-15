export type SafePasteKind = 'address' | 'tx_hex';

export interface SecretClipboardCheck {
  isSecret: boolean;
  reason?: string;
}

export interface SafePasteResult {
  ok: boolean;
  value: string;
  blockedSecret?: boolean;
  reason?: string;
}

const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
const PRIVATE_KEY_PREFIX_RE =
  /(?:^|[\s:=,"'(\[{])(xprv|tprv|yprv|zprv|uprv|vprv|mprv1|tmprv1|msk1|tmsk1|nsec1)[a-zA-Z0-9]{20,}/i;
const WIF_PRIVATE_KEY_TOKEN_RE =
  /(?:^|[\s:=,"'(\[{])([5KLc9][1-9A-HJ-NP-Za-km-z]{50,51})(?:$|[\s,;"')\]}])/g;
const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;
const VAULT_SECRET_JSON_RE =
  /"(encryptedAtRestEnvelope|ciphertextBase64|cipherTextBase64|ciphertextHex|dpapiProtectedKeyBase64|dpapiProtectedTokenBase64|mnemonic|hotSigningKeyHex|privateKeyHex)"\s*:|"schema"\s*:\s*"ml-poolops\.(?:mlvault\.v1|local-vault\.v2)"/i;
const COMPANION_SECRET_TOKEN_RE =
  /\bmlpo_(?:live|pair)_[0-9a-f]{20,}\b|(?:mintlayeraio|mlsurveillance):\/\/pair-poolops\?[^\s]*\btoken=/i;

function containsWifPrivateKey(trimmed: string): boolean {
  WIF_PRIVATE_KEY_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = WIF_PRIVATE_KEY_TOKEN_RE.exec(trimmed)) !== null) {
    const token = match[1];
    // Real Base58Check WIF keys contain non-hex Base58 characters (g-k, m-z, G-K, M-Z)
    if (/[g-km-zG-KM-Z]/.test(token)) {
      return true;
    }
  }
  return false;
}

function extractCandidateSeedWords(trimmed: string): string[] | null {
  const tryExtract = (candidate: string): string[] | null => {
    const cleaned = candidate.trim();
    if (!cleaned) return null;
    // Handle plain space-separated phrases AND numbered recovery lists (e.g. "01. abandon\n02. anchor" or "#1) abandon")
    const lines = cleaned
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length >= 12 && lines.length <= 24) {
      const cleanedLines = lines.map((line) =>
        line.replace(/^(?:word\s*)?#?\s*\d{1,2}\s*[.):\-]+\s*/i, '').trim()
      );
      if (cleanedLines.every((w) => /^[a-zA-Z]{2,12}$/.test(w))) {
        return cleanedLines;
      }
    }
    const strippedInline = cleaned
      .replace(/(?:^|\s)(?:word\s*)?#?\s*\d{1,2}\s*[.):\-]+\s*/gi, ' ')
      .trim();
    const words = strippedInline.split(/\s+/).filter(Boolean);
    if (words.length >= 12 && words.length <= 24 && words.every((w) => /^[a-zA-Z]{2,12}$/.test(w))) {
      return words;
    }
    return null;
  };

  const direct = tryExtract(trimmed);
  if (direct) return direct;

  // Handle prefixed phrases such as "Seed: abandon ... about" or "Recovery Phrase:\n1. abandon\n..."
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0 && colonIdx <= 48 && !trimmed.slice(0, colonIdx).includes('\n')) {
    const afterLabel = trimmed.slice(colonIdx + 1).trim();
    const fromAfterLabel = tryExtract(afterLabel);
    if (fromAfterLabel) return fromAfterLabel;
  }

  return null;
}

export function detectSecretClipboardPayload(raw: string): SecretClipboardCheck {
  if (typeof raw !== 'string') return { isSecret: false };
  const trimmed = raw.replace(CONTROL_CHARS_RE, '').trim();
  if (!trimmed) return { isSecret: false };

  if (
    PRIVATE_KEY_PREFIX_RE.test(trimmed) ||
    containsWifPrivateKey(trimmed) ||
    PEM_PRIVATE_KEY_RE.test(trimmed) ||
    VAULT_SECRET_JSON_RE.test(trimmed) ||
    COMPANION_SECRET_TOKEN_RE.test(trimmed)
  ) {
    return {
      isSecret: true,
      reason:
        'Paste blocked for your safety: clipboard contains private key, companion token, or .mlvault secret material. Never paste secrets into public fields.',
    };
  }

  if (extractCandidateSeedWords(trimmed) !== null) {
    return {
      isSecret: true,
      reason:
        'Paste blocked for your safety: clipboard contains a 12–24 word recovery seed phrase. Never paste recovery phrases into public fields.',
    };
  }

  return { isSecret: false };
}

export function sanitizePastedValue(raw: string, kind: SafePasteKind): SafePasteResult {
  if (typeof raw !== 'string') {
    return { ok: false, value: '' };
  }
  const cleaned = raw.replace(CONTROL_CHARS_RE, '').trim();
  if (!cleaned) {
    return { ok: false, value: '' };
  }

  const secretCheck = detectSecretClipboardPayload(cleaned);
  if (secretCheck.isSecret) {
    return {
      ok: false,
      value: '',
      blockedSecret: true,
      reason: secretCheck.reason,
    };
  }

  const maxLen = kind === 'address' ? 256 : 200_000;
  if (cleaned.length > maxLen) {
    return {
      ok: false,
      value: '',
      reason:
        kind === 'address'
          ? 'Clipboard text exceeds maximum Mintlayer address length (256 chars).'
          : 'Clipboard text exceeds maximum signed transaction hex length.',
    };
  }

  return { ok: true, value: cleaned };
}

export function formatAddressPreviewEnds(address: string): string {
  const t = (address || '').trim();
  if (t.length <= 22) return t;
  return `${t.slice(0, 10)}…${t.slice(-8)}`;
}
