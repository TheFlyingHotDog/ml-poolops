export type SafePasteKind = 'address' | 'tx_hex';

export interface SecretClipboardCheck {
  isSecret: boolean;
  cloudSyncForbidden?: boolean;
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
const COMPANION_LIVE_TOKEN_RE =
  /mlpo_live_[0-9a-f]{20,}|(?:mintlayeraio|mlsurveillance):\/\/pair-poolops\?[^\s]*\btoken=mlpo_live_/i;
const COMPANION_PAIRING_TOKEN_RE =
  /mlpo_pair_[0-9a-f]{20,}|(?:mintlayeraio|mlsurveillance):\/\/pair-poolops\?[^\s]*\btoken=/i;
const STRICT_CLOUD_SYNC_PAIRING_URI_RE =
  /^(?:mintlayeraio|mlsurveillance):\/\/pair-poolops\?(?=(?:[^\s]*&)?token=mlpo_pair_[0-9a-f]{20,}(?:&|$))[^\s]+$/i;
const STRICT_CLOUD_SYNC_PAIRING_TOKEN_RE = /^mlpo_pair_[0-9a-f]{20,}$/i;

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
  if (typeof raw !== 'string') return { isSecret: false, cloudSyncForbidden: false };
  const trimmed = raw.replace(CONTROL_CHARS_RE, '').trim();
  if (!trimmed) return { isSecret: false, cloudSyncForbidden: false };

  if (
    PRIVATE_KEY_PREFIX_RE.test(trimmed) ||
    containsWifPrivateKey(trimmed) ||
    PEM_PRIVATE_KEY_RE.test(trimmed) ||
    VAULT_SECRET_JSON_RE.test(trimmed) ||
    COMPANION_LIVE_TOKEN_RE.test(trimmed)
  ) {
    return {
      isSecret: true,
      cloudSyncForbidden: true,
      reason:
        'Paste blocked for your safety: clipboard contains private key, live companion token, or .mlvault secret material. Never paste secrets into public fields.',
    };
  }

  if (
    extractCandidateSeedWords(trimmed) !== null ||
    trimmed.split(/\r?\n/).some((line) => extractCandidateSeedWords(line) !== null)
  ) {
    return {
      isSecret: true,
      cloudSyncForbidden: true,
      reason:
        'Paste blocked for your safety: clipboard contains a 12–24 word recovery seed phrase. Never paste recovery phrases into public fields.',
    };
  }

  if (COMPANION_PAIRING_TOKEN_RE.test(trimmed)) {
    const allowedPairingOnly =
      STRICT_CLOUD_SYNC_PAIRING_URI_RE.test(trimmed) ||
      STRICT_CLOUD_SYNC_PAIRING_TOKEN_RE.test(trimmed);
    return {
      isSecret: true,
      cloudSyncForbidden: !allowedPairingOnly,
      reason:
        'Paste blocked for your safety: clipboard contains a Mobile Companion pairing token/URI. Never paste pairing secrets into public fields.',
    };
  }

  return { isSecret: false, cloudSyncForbidden: false };
}

export function isCloudSyncAllowedPairingPayload(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.replace(CONTROL_CHARS_RE, '').trim();
  if (!trimmed || /[\r\n\s]/.test(trimmed)) return false;
  const check = detectSecretClipboardPayload(trimmed);
  if (check.cloudSyncForbidden) return false;
  return (
    STRICT_CLOUD_SYNC_PAIRING_URI_RE.test(trimmed) ||
    STRICT_CLOUD_SYNC_PAIRING_TOKEN_RE.test(trimmed)
  );
}

export function isCloudSyncForbiddenSecret(raw: string): boolean {
  return Boolean(detectSecretClipboardPayload(raw).cloudSyncForbidden);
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

export interface SanitizedPassphraseResult {
  value: string;
  strippedControlChars: boolean;
}

const SPACE_LIKE_UNICODE_CHARS = new Set([
  '\u00A0', // Non-breaking space
  '\u2007', // Figure space
  '\u202F', // Narrow no-break space
  '\u3000', // Ideographic full-width space
]);

const INVISIBLE_UNICODE_CHARS = new Set([
  '\uFEFF', // BOM / ZWNBSP
  '\u200B', // Zero-width space
  '\u200C', // Zero-width non-joiner
  '\u200D', // Zero-width joiner
  '\u2060', // Word joiner
  '\u00AD', // Soft hyphen
]);

export function hasAsciiControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if ((code >= 0x00 && code <= 0x1f) || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Strips ASCII control characters (\r, \n, \t, \0, etc.) from password or BIP-39 passphrase inputs
 * while preserving spaces and full UTF-8 characters verbatim for Mintlayer Core / Mojito parity.
 */
export function sanitizePassphraseInput(raw: string): SanitizedPassphraseResult {
  if (!raw) return { value: '', strippedControlChars: false };
  let stripped = false;
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if ((code >= 0x00 && code <= 0x1f) || code === 0x7f) {
      stripped = true;
    } else {
      out += raw[i];
    }
  }
  return {
    value: stripped ? out : raw,
    strippedControlChars: stripped,
  };
}

/**
 * Detects silent-typo hazards in passwords or optional BIP-39 passphrases (leading/trailing spaces
 * or invisible Unicode formatting characters) without mutating the user's secret.
 */
export function detectPassphraseHazards(
  secret: string,
  label: 'password' | 'passphrase' = 'passphrase'
): string[] {
  if (!secret) return [];
  const warnings: string[] = [];
  const first = secret[0];
  const last = secret[secret.length - 1];
  const startsOrEndsWithSpace =
    first === ' ' ||
    last === ' ' ||
    SPACE_LIKE_UNICODE_CHARS.has(first) ||
    SPACE_LIKE_UNICODE_CHARS.has(last);
  if (startsOrEndsWithSpace) {
    warnings.push(
      label === 'passphrase'
        ? 'Passphrase starts or ends with a space — spaces are significant in BIP-39 and change derived wallet addresses.'
        : 'Password starts or ends with a space — spaces are preserved verbatim and required on every future unlock.'
    );
  }
  let hasInvisible = false;
  for (let i = 0; i < secret.length; i += 1) {
    const ch = secret[i];
    if (INVISIBLE_UNICODE_CHARS.has(ch) || SPACE_LIKE_UNICODE_CHARS.has(ch)) {
      hasInvisible = true;
      break;
    }
  }
  if (hasInvisible) {
    warnings.push(
      `Contains invisible or non-standard Unicode whitespace characters that are hidden when masked.`
    );
  }
  return warnings;
}

/**
 * Redacts credentials, RPC cookies, Bearer tokens, CLI password flags, JSON secret values,
 * private keys, and candidate 12–24 word BIP-39 recovery phrases from error or log strings.
 */
export function sanitizeSecretErrorText(raw: string, maxLen = 400): string {
  if (typeof raw !== 'string') return '';
  let text = raw.trim();
  if (!text) return '';

  text = text
    .replace(/__cookie__:[^\s"']+/gi, '__cookie__:[REDACTED]')
    .replace(/\bmlpo_(?:live|pair)_[0-9a-f]+\b/gi, '[REDACTED_TOKEN]')
    .replace(
      /(--(?:rpc-)?(?:password|passphrase|token|secret)\s*(?:=|\s))\s*(?:"[^"]*"|'[^']*'|\S+)/gi,
      '$1[REDACTED]'
    )
    .replace(
      /("(?:password|passphrase|mnemonic|seed|seed_phrase|token|privateKeyPem|privateKeyHex)"\s*:\s*)"[^"]*"/gi,
      '$1"[REDACTED]"'
    )
    .replace(
      /\b(password|passphrase|mnemonic|seed_phrase|seed|token)\s*[:=]\s*(?:"[^"]*"|'[^']*'|(?:[a-z]{2,12}\s+){11,23}[a-z]{2,12}|\S+)/gi,
      '$1=[REDACTED]'
    )
    .replace(
      /(?:^|[\s:=,"'(\[{])(xprv|tprv|yprv|zprv|uprv|vprv|mprv1|tmprv1|msk1|tmsk1|nsec1)[a-zA-Z0-9]{20,}/gi,
      ' [REDACTED_KEY]'
    )
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, '[REDACTED_PEM_KEY]');

  // Scrub any embedded 12–24 lowercase word run that looks like a BIP-39 recovery seed
  text = text.replace(/\b(?:[a-z]{2,12}\s+){11,23}[a-z]{2,12}\b/g, (match) =>
    extractCandidateSeedWords(match) !== null ? '[REDACTED_SEED_PHRASE]' : match
  );

  if (text.length > maxLen) {
    return `${text.slice(0, maxLen)}…`;
  }
  return text;
}
