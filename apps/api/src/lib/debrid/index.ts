import type { DebridProviderId } from '@arrflix/shared';
import type { AppBindings } from '../../types';
import { AllDebridProvider } from './alldebrid';
import { PremiumizeProvider } from './premiumize';
import { RealDebridProvider } from './realdebrid';
import { TorBoxProvider } from './torbox';
import { isPlaceholderSecret, type DebridProvider } from './types';

export * from './types';

const PROVIDER_KEYS: Record<DebridProviderId, keyof AppBindings> = {
  torbox: 'TORBOX_API_KEY',
  realdebrid: 'REALDEBRID_API_KEY',
  alldebrid: 'ALLDEBRID_API_KEY',
  premiumize: 'PREMIUMIZE_API_KEY',
};

const PROVIDER_ORDER: DebridProviderId[] = ['torbox', 'realdebrid', 'premiumize', 'alldebrid'];

function isProviderId(value: string): value is DebridProviderId {
  return value in PROVIDER_KEYS;
}

/**
 * The active debrid service: `DEBRID_PROVIDER` when set, otherwise the first service with an
 * API key configured. Returns null when no service is configured.
 */
export function activeDebridProviderId(env: AppBindings): DebridProviderId | null {
  const requested = env.DEBRID_PROVIDER?.trim().toLowerCase().replace(/[^a-z]/g, '') ?? '';
  if (requested) {
    if (!isProviderId(requested)) throw new Error(`Unknown DEBRID_PROVIDER "${env.DEBRID_PROVIDER}".`);
    return requested;
  }
  return PROVIDER_ORDER.find((id) => !isPlaceholderSecret(env[PROVIDER_KEYS[id]] as string | undefined)) ?? null;
}

export function getDebridProvider(env: AppBindings): DebridProvider {
  const id = activeDebridProviderId(env);
  switch (id) {
    case 'torbox': return new TorBoxProvider(env);
    case 'realdebrid': return new RealDebridProvider(env);
    case 'alldebrid': return new AllDebridProvider(env);
    case 'premiumize': return new PremiumizeProvider(env);
    default: throw new Error('No debrid provider is configured. Set an API key for TorBox, Real-Debrid, Premiumize, or AllDebrid.');
  }
}

/** Like getDebridProvider, but null (instead of throwing) when nothing is configured. */
export function tryGetDebridProvider(env: AppBindings): DebridProvider | null {
  try {
    return getDebridProvider(env);
  } catch {
    return null;
  }
}
