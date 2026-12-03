import type { ServerFeatures } from '@arrflix/shared';
import type { AppBindings } from '../types';
import { activeDebridProviderId } from './debrid';
import { isJellyfinConfigured } from './library/jellyfin';
import { activeRequestProvider } from './library/requests';

/** Which optional integrations are configured, so clients can tailor what they show. */
export function serverFeatures(env: AppBindings): ServerFeatures {
  let debrid: ServerFeatures['debrid'] = null;
  try {
    debrid = activeDebridProviderId(env);
  } catch {
    debrid = null;
  }
  return {
    debrid,
    library: isJellyfinConfigured(env) ? 'jellyfin' : null,
    requests: activeRequestProvider(env),
  };
}
