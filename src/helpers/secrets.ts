import { randomBytes, createHash } from 'crypto';
import { Auth } from './constants';

export function createSecret(): string {
  const secret: string = randomBytes(Auth.TOKEN_BYTES).toString(Auth.TOKEN_ENCODING);

  return secret;
}

// NOTE: what forge stores of a session or a token, so its database lets nobody in
export function hashSecret(secret: string): string {
  const hash: string = createHash(Auth.HASH_ALGORITHM).update(secret).digest(Auth.HASH_ENCODING);

  return hash;
}
