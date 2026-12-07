/**
 * JWT signing secret shared by api-gateway and identity-service.
 *
 * There is deliberately no fallback: a missing or guessable secret lets anyone
 * forge an access token, so services must refuse to start instead.
 */
export const JWT_ALGORITHM = 'HS256' as const;

const MIN_SECRET_LENGTH = 32;

const KNOWN_WEAK_SECRETS = new Set([
  'dev-secret-key',
  'secret',
  'changeme',
  'change-me',
  'jwt-secret',
  'your-secret-key',
]);

export function getJwtSecret(env: Record<string, string | undefined> = process.env): string {
  const secret = env.JWT_SECRET?.trim();
  if (!secret) {
    throw new Error('JWT_SECRET is not set. Generate one with: openssl rand -base64 48');
  }
  if (KNOWN_WEAK_SECRETS.has(secret.toLowerCase())) {
    throw new Error('JWT_SECRET is a known placeholder value. Generate one with: openssl rand -base64 48');
  }
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `JWT_SECRET must be at least ${MIN_SECRET_LENGTH} characters. Generate one with: openssl rand -base64 48`,
    );
  }
  return secret;
}
