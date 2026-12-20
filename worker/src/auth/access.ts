/**
 * Cloudflare Access service-token validation for the VM plane (`/api/vm/*`, SoW Phase 0).
 *
 * The Azure VM engine authenticates with a Cloudflare Access service token; Access injects a
 * signed `Cf-Access-Jwt-Assertion` header. We verify:
 *  - the RS256 signature against the team-domain JWKS (`<team>/cdn-cgi/access/certs`, cached),
 *  - `aud` contains CF_ACCESS_AUD (the audience tag of the VM service-token application),
 *  - `iss` is the team domain, and `exp`/`nbf`/`iat`,
 *  - the identity is a SERVICE TOKEN (`common_name` set, no `email`): an interactive Access user
 *    who happens to pass the application's policy is not the engine and is rejected
 *    (docs/security.md: "browser routes reject service tokens and vice-versa"),
 *  - optionally, `common_name` is one of CF_ACCESS_SERVICE_TOKEN_IDS (the service token Client ID),
 *    so only the engine's own token is accepted even if the Access app's policy is broadened.
 *
 * The Worker fails CLOSED if the Access configuration is missing or still a placeholder.
 *
 * NOTE: in a real deployment Cloudflare Access sits IN FRONT of the Worker and only forwards
 * requests that already carry a valid assertion; verifying here is defence in depth so the Worker
 * is safe even if fronting is misconfigured.
 */

import type { Env } from '../env';
import { err } from '../lib/errors';
import { verifyRs256 } from '../lib/jwt';

const ACCESS_HEADER = 'Cf-Access-Jwt-Assertion';
const TEAM_DOMAIN_RE = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/i;

function accessConfig(env: Env): { teamDomain: string; aud: string } {
  const teamDomain = (env.CF_ACCESS_TEAM_DOMAIN ?? '').trim().replace(/\/+$/, '');
  const aud = (env.CF_ACCESS_AUD ?? '').trim();
  if (!TEAM_DOMAIN_RE.test(teamDomain) || /REPLACE/i.test(teamDomain) || !aud || /REPLACE/i.test(aud)) {
    console.error('SECURITY: CF_ACCESS_TEAM_DOMAIN / CF_ACCESS_AUD are not configured; refusing all /api/vm/* calls.');
    throw err.unauthorized('VM plane is not configured');
  }
  return { teamDomain, aud };
}

function allowedServiceTokens(env: Env): string[] {
  return (env.CF_ACCESS_SERVICE_TOKEN_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Validate the Access assertion on the request. Returns the caller subject (service-token client
 * id) for audit purposes. Throws unauthorized/forbidden on any failure.
 */
export async function validateAccessToken(env: Env, req: Request): Promise<string> {
  const { teamDomain, aud } = accessConfig(env);
  const token = req.headers.get(ACCESS_HEADER);
  if (!token) throw err.unauthorized('Missing Cloudflare Access assertion');

  const claims = await verifyRs256(token, {
    jwksUri: `${teamDomain}/cdn-cgi/access/certs`,
    audience: aud,
    issuer: teamDomain,
  });

  const commonName = typeof claims['common_name'] === 'string' ? (claims['common_name'] as string) : '';
  const email = typeof claims['email'] === 'string' ? (claims['email'] as string) : '';
  if (!commonName || email) {
    throw err.forbidden('The VM plane only accepts a Cloudflare Access service token');
  }

  const allowed = allowedServiceTokens(env);
  if (allowed.length > 0 && !allowed.includes(commonName)) {
    throw err.forbidden('This Cloudflare Access service token is not authorised for the VM plane');
  }
  return commonName;
}
