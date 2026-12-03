/**
 * Shared hash, Base32->Hex magnet conversion, and size-parsing helpers
 * reused across `scraper.ts` and `anime.ts`.
 */

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32ToHex(base32: string): string | null {
  const cleaned = base32.trim().toUpperCase().replace(/=+$/, '');
  if (!/^[A-Z2-7]{32}$/.test(cleaned)) {
    return null;
  }

  let bits = 0;
  let value = 0;
  let hex = '';

  for (let i = 0; i < cleaned.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]!);
    if (idx === -1) return null;
    value = (value << 5) | idx;
    bits += 5;

    while (bits >= 4) {
      bits -= 4;
      hex += ((value >>> bits) & 0x0f).toString(16);
    }
  }

  return /^[a-f0-9]{40}$/.test(hex) ? hex : null;
}

export function normalizeHash(rawHash?: string | null): string | null {
  if (!rawHash) return null;
  const cleaned = rawHash.replace(/^urn:btih:/i, '').trim();
  if (/^[a-f0-9]{40}$/i.test(cleaned) || /^[a-f0-9]{64}$/i.test(cleaned)) {
    return cleaned.toLowerCase();
  }
  if (/^[a-z2-7]{32}$/i.test(cleaned)) {
    return base32ToHex(cleaned);
  }
  return /^[a-f0-9]{32}$/i.test(cleaned) ? cleaned.toLowerCase() : null;
}

export function extractHashFromMagnet(magnetOrUrl?: string | null): string | null {
  if (!magnetOrUrl) return null;
  const match = magnetOrUrl.match(/urn:btih:([a-f0-9]{40}|[a-z2-7]{32})/i);
  return match?.[1] ? normalizeHash(match[1]) : null;
}

export function parseSizeToBytes(sizeLabel?: string | null): number {
  if (!sizeLabel) return 0;
  const match = sizeLabel.match(/([\d.]+)\s*(TiB|GiB|MiB|KiB|TB|GB|MB|KB)/i);
  if (!match) return 0;
  const val = Number.parseFloat(match[1]!);
  if (!Number.isFinite(val)) return 0;
  const unit = match[2]!.toUpperCase();
  const multipliers: Record<string, number> = {
    KB: 1000,
    MB: 1000 ** 2,
    GB: 1000 ** 3,
    TB: 1000 ** 4,
    KIB: 1024,
    MIB: 1024 ** 2,
    GIB: 1024 ** 3,
    TIB: 1024 ** 4,
  };
  return Math.round(val * (multipliers[unit] ?? 1));
}
