import { createLocalJWKSet, errors, jwtVerify, type JSONWebKeySet } from 'jose';
import type { AppBindings } from '../types';

export interface VerifiedAccessClaims {
  email: string;
  sub?: string;
}

const JWKS_KV_TTL_SECONDS = 3600;

/** Cloudflare Access is in front of this deployment (team domain + application AUD configured). */
export function isAccessConfigured(env: AppBindings): boolean {
  const domain = env.ACCESS_TEAM_DOMAIN?.trim() || '';
  const aud = env.ACCESS_AUD?.trim() || '';
  return Boolean(domain && aud) && !domain.includes('your-team') && !aud.startsWith('your_');
}

/** Normalize a Cloudflare Access team domain into an https:// origin without trailing slash. */
export function normalizeTeamDomain(rawDomain: string): string {
  const trimmed = rawDomain.trim().replace(/\/+$/, '');
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
    return trimmed;
  }
  if (trimmed.includes('.')) {
    return `https://${trimmed}`;
  }
  return `https://${trimmed}.cloudflareaccess.com`;
}

/** Extract the Cloudflare Access JWT from request headers or the CF_Authorization cookie. */
export function extractAccessToken(request: Request): string | null {
  const headerToken = request.headers.get('Cf-Access-Jwt-Assertion')?.trim();
  if (headerToken) {
    return headerToken;
  }

  const cookieHeader = request.headers.get('Cookie');
  if (!cookieHeader) {
    return null;
  }

  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    if (key === 'CF_Authorization') {
      const value = part.slice(eqIndex + 1).trim();
      return value ? decodeURIComponent(value) : null;
    }
  }

  return null;
}

async function fetchJwks(teamOrigin: string, cache: KVNamespace, bypassCache = false): Promise<JSONWebKeySet> {
  const cacheKey = `cf_access_jwks:${teamOrigin}`;

  if (!bypassCache) {
    const cached = await cache.get<JSONWebKeySet>(cacheKey, 'json');
    if (cached && Array.isArray(cached.keys) && cached.keys.length > 0) {
      return cached;
    }
  }

  const certsUrl = `${teamOrigin}/cdn-cgi/access/certs`;
  const response = await fetch(certsUrl, {
    headers: { Accept: 'application/json' },
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch Cloudflare Access JWKS (${response.status})`);
  }

  const jwks = (await response.json()) as JSONWebKeySet;
  if (!jwks || !Array.isArray(jwks.keys) || jwks.keys.length === 0) {
    throw new Error('Cloudflare Access JWKS response contained no signing keys');
  }

  await cache.put(cacheKey, JSON.stringify(jwks), {
    expirationTtl: JWKS_KV_TTL_SECONDS,
  });

  return jwks;
}

/**
 * Verify a Cloudflare Zero Trust Access JWT using KV-cached JWKS and Web Crypto.
 * Automatically refreshes JWKS once if a key rotation (`JWKSNoMatchingKey`) occurs.
 */
export async function verifyAccessJwt(
  token: string,
  teamDomain: string,
  audience: string,
  cache: KVNamespace,
): Promise<VerifiedAccessClaims> {
  const issuer = normalizeTeamDomain(teamDomain);

  const verifyWithJwks = async (bypassCache: boolean) => {
    const jwks = await fetchJwks(issuer, cache, bypassCache);
    const localJwks = createLocalJWKSet(jwks);
    return jwtVerify(token, localJwks, {
      issuer,
      audience,
    });
  };

  let verified;
  try {
    verified = await verifyWithJwks(false);
  } catch (err) {
    if (err instanceof errors.JWKSNoMatchingKey) {
      verified = await verifyWithJwks(true);
    } else {
      throw err;
    }
  }

  const emailRaw = verified.payload.email;
  if (typeof emailRaw !== 'string' || !emailRaw.includes('@')) {
    throw new Error('Cloudflare Access JWT missing valid email claim');
  }

  return {
    email: emailRaw.trim().toLowerCase(),
    sub: typeof verified.payload.sub === 'string' ? verified.payload.sub : undefined,
  };
}

interface CfAccessPolicy {
  id: string;
  name: string;
  decision: string;
  reusable?: boolean;
  app_count?: number;
  precedence?: number;
  include: Array<Record<string, unknown>>;
  exclude?: Array<Record<string, unknown>>;
  require?: Array<Record<string, unknown>>;
  approval_groups?: Array<Record<string, unknown>>;
  approval_required?: boolean;
  connection_rules?: Record<string, unknown> | null;
  isolation_required?: boolean;
  mfa_config?: Record<string, unknown> | null;
  policy_resolution_account_id?: string;
  purpose_justification_prompt?: string;
  purpose_justification_required?: boolean;
  session_duration?: string;
}

interface CfApiEnvelope<T> {
  success: boolean;
  errors?: Array<{ code: number; message: string }>;
  result: T;
}

/** Check whether Cloudflare Access API credentials are configured for automated allowlist sync. */
export function isCloudflareAccessApiConfigured(env: AppBindings): boolean {
  return Boolean(
    env.CF_API_TOKEN?.trim() && env.CF_ACCOUNT_ID?.trim() && env.CF_ACCESS_APP_ID?.trim(),
  );
}

/**
 * Shared Cloudflare Zero Trust Access allow-policy updater for adding or removing an email.
 * Fails gracefully with manual instructions when CF_API_TOKEN is absent or a policy is shared.
 */
async function updateAccessAllowPolicyEmail(
  env: AppBindings,
  email: string,
  operation: 'add' | 'remove',
): Promise<{ synced: boolean; note: string }> {
  const normalizedEmail = email.trim().toLowerCase();

  if (!isCloudflareAccessApiConfigured(env)) {
    return {
      synced: false,
      note:
        operation === 'add'
          ? `Add ${normalizedEmail} to your Cloudflare Zero Trust Access application's Email Allowlist policy (or set CF_API_TOKEN, CF_ACCOUNT_ID, and CF_ACCESS_APP_ID to automate this).`
          : `Cloudflare Access API not configured; remove ${normalizedEmail} manually if present in Zero Trust.`,
    };
  }

  const accessUrl = `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID!.trim()}/access`;
  const appPoliciesUrl = `${accessUrl}/apps/${env.CF_ACCESS_APP_ID!.trim()}/policies`;
  const headers = {
    Authorization: `Bearer ${env.CF_API_TOKEN!.trim()}`,
    'Content-Type': 'application/json',
  };

  try {
    const listRes = await fetch(appPoliciesUrl, { headers, signal: AbortSignal.timeout(8000) });
    if (!listRes.ok) {
      return {
        synced: false,
        note: `Cloudflare Access policy lookup failed (${listRes.status}). Update ${normalizedEmail} manually in Zero Trust.`,
      };
    }

    const listData = (await listRes.json()) as CfApiEnvelope<CfAccessPolicy[]>;
    if (!listData.success || !Array.isArray(listData.result)) {
      return {
        synced: false,
        note: `Unexpected Cloudflare Access API response. Update ${normalizedEmail} manually in Zero Trust.`,
      };
    }

    const attachedPolicy = listData.result.find((p) => p.decision === 'allow');

    if (!attachedPolicy) {
      if (operation === 'remove') {
        return { synced: true, note: 'No Access allow policy found.' };
      }

      const createRes = await fetch(appPoliciesUrl, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({
          name: 'Arrflix Invited Users',
          decision: 'allow',
          precedence: 1,
          include: [{ email: { email: normalizedEmail } }],
        }),
      });
      if (!createRes.ok) {
        return {
          synced: false,
          note: `Failed to create Access allow policy (${createRes.status}). Add ${normalizedEmail} manually in Zero Trust.`,
        };
      }
      return {
        synced: true,
        note: `Created Access allow policy and added ${normalizedEmail} to Cloudflare Zero Trust.`,
      };
    }

    const reusable = attachedPolicy.reusable === true;
    const policyUrl = `${reusable ? `${accessUrl}/policies` : appPoliciesUrl}/${attachedPolicy.id}`;
    let allowPolicy = attachedPolicy;

    if (reusable) {
      // Read the account policy's current rules and usage count before updating the shared resource.
      const policyRes = await fetch(policyUrl, { headers, signal: AbortSignal.timeout(8000) });
      const policyData = (await policyRes.json().catch(() => null)) as CfApiEnvelope<CfAccessPolicy> | null;
      if (!policyRes.ok || !policyData?.success || policyData.result?.decision !== 'allow') {
        return {
          synced: false,
          note: `Could not verify the reusable Access policy. Update ${normalizedEmail} manually in Zero Trust.`,
        };
      }
      allowPolicy = policyData.result;
    }

    const matchesEmail = (rule: Record<string, unknown>) => {
      const emailRule = rule.email as { email?: string } | undefined;
      return emailRule?.email?.toLowerCase() === normalizedEmail;
    };
    const alreadyIncluded = allowPolicy.include.some(matchesEmail);

    if (operation === 'add' && alreadyIncluded) {
      return {
        synced: true,
        note: `${normalizedEmail} is already present in Access policy "${allowPolicy.name}".`,
      };
    }
    if (operation === 'remove' && !alreadyIncluded) {
      return {
        synced: true,
        note: `${normalizedEmail} is not present in Access policy "${allowPolicy.name}".`,
      };
    }

    if (reusable && allowPolicy.app_count !== 1) {
      return {
        synced: false,
        note: `Automatic sync requires a reusable policy assigned only to Arrflix. Update ${normalizedEmail} manually in an Arrflix-only Access policy.`,
      };
    }

    const updatedInclude =
      operation === 'add'
        ? [...allowPolicy.include, { email: { email: normalizedEmail } }]
        : allowPolicy.include.filter((rule) => !matchesEmail(rule));

    const updateRes = await fetch(policyUrl, {
      method: 'PUT',
      headers,
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        name: allowPolicy.name,
        decision: allowPolicy.decision,
        precedence: reusable ? undefined : allowPolicy.precedence ?? 1,
        include: updatedInclude,
        exclude: allowPolicy.exclude ?? [],
        require: allowPolicy.require ?? [],
        approval_groups: allowPolicy.approval_groups,
        approval_required: allowPolicy.approval_required,
        connection_rules: allowPolicy.connection_rules ?? undefined,
        isolation_required: allowPolicy.isolation_required,
        mfa_config: allowPolicy.mfa_config ?? undefined,
        policy_resolution_account_id: reusable ? allowPolicy.policy_resolution_account_id : undefined,
        purpose_justification_prompt: allowPolicy.purpose_justification_prompt,
        purpose_justification_required: allowPolicy.purpose_justification_required,
        session_duration: allowPolicy.session_duration,
      }),
    });

    const updateData = (await updateRes.json().catch(() => null)) as CfApiEnvelope<CfAccessPolicy> | null;
    if (!updateRes.ok || !updateData?.success) {
      return {
        synced: false,
        note: `Failed to update Access policy (${updateRes.status}). Update ${normalizedEmail} manually in Zero Trust.`,
      };
    }

    return {
      synced: true,
      note:
        operation === 'add'
          ? `Added ${normalizedEmail} to Cloudflare Zero Trust policy "${allowPolicy.name}".`
          : `Removed ${normalizedEmail} from Cloudflare Zero Trust policy "${allowPolicy.name}".`,
    };
  } catch (err) {
    console.error(
      JSON.stringify({
        message: 'cf access policy sync error',
        operation,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return {
      synced: false,
      note: `Could not reach Cloudflare Access API. Update ${normalizedEmail} manually in Zero Trust.`,
    };
  }
}

/**
 * Optionally add an invited email to the Cloudflare Zero Trust Access allowlist policy.
 * Falls back cleanly with manual Zero Trust dashboard instructions when CF_API_TOKEN is absent.
 */
export function syncEmailToCloudflareAccessPolicy(
  env: AppBindings,
  email: string,
): Promise<{ synced: boolean; note: string }> {
  return updateAccessAllowPolicyEmail(env, email, 'add');
}

/**
 * Best-effort removal of a deleted user's email from the Cloudflare Zero Trust Access allowlist policy.
 */
export function removeEmailFromCloudflareAccessPolicy(
  env: AppBindings,
  email: string,
): Promise<{ synced: boolean; note: string }> {
  return updateAccessAllowPolicyEmail(env, email, 'remove');
}
