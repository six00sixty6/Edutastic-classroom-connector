// Every token this server hands out is an encrypted JWT, so it needs no database:
// client registrations, sign-in state, authorization codes, access and refresh
// tokens all carry their own data, readable only with TOKEN_SECRET.
import { createHash } from 'node:crypto';
import { EncryptJWT, jwtDecrypt } from 'jose';
import { config } from './config.js';

let key;
const secretKey = () => (key ??= createHash('sha256').update(config().tokenSecret).digest());

export const fingerprint = (value) => createHash('sha256').update(value).digest('base64url').slice(0, 22);

export async function seal(kind, payload, ttlSeconds) {
  const jwt = new EncryptJWT({ ...payload, kind })
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
    .setIssuedAt();
  if (ttlSeconds) jwt.setExpirationTime(Math.floor(Date.now() / 1000) + ttlSeconds);
  return jwt.encrypt(secretKey());
}

// Returns the payload, or null when the token is malformed, expired, or of another kind.
export async function unseal(kind, token) {
  if (typeof token !== 'string' || !token) return null;
  try {
    const { payload } = await jwtDecrypt(token, secretKey());
    return payload.kind === kind ? payload : null;
  } catch {
    return null;
  }
}
