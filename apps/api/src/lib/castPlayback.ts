import type { AppBindings } from '../types';

export const CAST_MEDIA_PATH = '/api/cast/media';
const PLAYBACK_TTL_SECONDS = 4 * 60 * 60;
const encoder = new TextEncoder();
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const directPath = new RegExp(`^direct/(${uuid})$`);
const hlsPath = new RegExp(`^hls/(${uuid})/playlist\\.m3u8$`);

export function castMediaTarget(path: string) {
  const direct = directPath.exec(path);
  if (direct) return { kind: 'direct' as const, scope: path, handle: direct[1]! };
  const manifest = hlsPath.exec(path);
  if (manifest) return { kind: 'hls' as const, scope: path, handle: manifest[1]! };
  const library = /^hls\/lib\/([a-z0-9-]{1,64}\.[a-f0-9]{32})\/([a-z0-9._/-]{1,200}\.(?:m3u8|ts|m4s|mp4|aac))$/i.exec(path);
  if (!library || library[2]!.includes('..')) return null;
  return { kind: 'library' as const, scope: `hls/lib/${library[1]}`, handle: library[1]!, file: library[2]! };
}

type CastMediaTarget = NonNullable<ReturnType<typeof castMediaTarget>>;

function signingKey(env: AppBindings, target: CastMediaTarget, usage: 'sign' | 'verify') {
  const secret = (target.kind === 'library' ? env.JELLYFIN_API_KEY : env.TORBOX_API_KEY)?.trim();
  return secret && crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

function signedValue(target: CastMediaTarget, expires: string) {
  return encoder.encode(`arrflix-cast-media:${expires}:${target.scope}`);
}

/** Issue a receiver URL only for an Arrflix proxy URL produced by the playback resolver. */
export async function createCastPlaybackUrl(env: AppBindings, playbackUrl?: string | null) {
  if (!playbackUrl?.startsWith('/api/stream/')) return undefined;
  const url = new URL(playbackUrl, 'https://arrflix.invalid');
  const path = url.pathname.slice('/api/stream/'.length);
  const target = castMediaTarget(path);
  if (!target) return undefined;
  const key = await signingKey(env, target, 'sign');
  if (!key) return undefined;

  const expires = String(Math.floor(Date.now() / 1000) + PLAYBACK_TTL_SECONDS);
  const signature = await crypto.subtle.sign('HMAC', key, signedValue(target, expires));
  const hex = Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${CAST_MEDIA_PATH}/${expires}.${hex}/${path}${url.search}`;
}

export async function verifyCastMediaToken(env: AppBindings, target: CastMediaTarget, token: string) {
  const match = /^(\d{10})\.([a-f0-9]{64})$/.exec(token);
  if (!match || Number(match[1]) <= Math.floor(Date.now() / 1000)) return false;
  const key = await signingKey(env, target, 'verify');
  if (!key) return false;
  const signature = Uint8Array.from(match[2]!.match(/../g)!, (byte) => Number.parseInt(byte, 16));
  return crypto.subtle.verify('HMAC', key, signature, signedValue(target, match[1]!));
}
