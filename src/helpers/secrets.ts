import { createDecipheriv, timingSafeEqual, createCipheriv } from 'crypto';
import { randomBytes, createHash, createHmac, hkdfSync } from 'crypto';
import { DecipherGCM, CipherGCM } from 'crypto';
import { Secrets, Auth } from './constants';
import { env } from './env';

// NOTE: purpose picks the derived key; owner is bound into the encryption, so a secret copied to another owner cannot be read
export interface SecretBinding {
  purpose: string;
  owner: string;
}

export function createSecret(): string {
  const secret: string = randomBytes(Auth.TOKEN_BYTES).toString(Auth.TOKEN_ENCODING);

  return secret;
}

// NOTE: what forge stores of a session or a token, so its database lets nobody in
export function hashSecret(secret: string): string {
  const hash: string = createHash(Auth.HASH_ALGORITHM).update(secret).digest(Auth.HASH_ENCODING);

  return hash;
}

export function hasSecretsKey(): boolean {
  const hasKey: boolean = Boolean(env.AI_CREDENTIALS_KEY);

  return hasKey;
}

// NOTE: base64 of the iv, the tag and the encrypted value, in that order
export function sealSecret({ purpose, owner }: SecretBinding, value: string): string {
  const iv: Buffer = randomBytes(Secrets.IV_BYTES);
  const aad: Buffer = Buffer.from(owner);
  const key: Buffer = deriveKey(purpose);
  const cipher: CipherGCM = createCipheriv(Secrets.CIPHER, key, iv, {
    authTagLength: Secrets.TAG_BYTES,
  });

  cipher.setAAD(aad);

  const chunks: Buffer[] = [cipher.update(value), cipher.final()];
  const encrypted: Buffer = Buffer.concat(chunks);
  const parts: Buffer[] = [iv, cipher.getAuthTag(), encrypted];
  const sealed: string = Buffer.concat(parts).toString(Secrets.SECRET_ENCODING);

  return sealed;
}

// NOTE: throws when it cannot be read: another key encrypted it, or it was copied from another owner
export function openSecret({ purpose, owner }: SecretBinding, sealed: string): string {
  const bytes: Buffer = Buffer.from(sealed, Secrets.SECRET_ENCODING);
  const tagEnd: number = Secrets.IV_BYTES + Secrets.TAG_BYTES;
  const iv: Buffer = bytes.subarray(0, Secrets.IV_BYTES);
  const tag: Buffer = bytes.subarray(Secrets.IV_BYTES, tagEnd);
  const encrypted: Buffer = bytes.subarray(tagEnd);
  const aad: Buffer = Buffer.from(owner);
  const key: Buffer = deriveKey(purpose);
  const decipher: DecipherGCM = createDecipheriv(Secrets.CIPHER, key, iv, {
    authTagLength: Secrets.TAG_BYTES,
  });

  decipher.setAAD(aad).setAuthTag(tag);

  const opened: Buffer[] = [decipher.update(encrypted), decipher.final()];
  const value: string = Buffer.concat(opened).toString();

  return value;
}

// NOTE: computed from the run's ID and never stored, so it opens that run alone
export function createRunCode(purpose: string, runId: string): string {
  const key: Buffer = deriveKey(purpose);
  const code: string = createHmac(Secrets.DIGEST, key)
    .update(runId)
    .digest(Secrets.RUN_CODE_ENCODING);

  return code;
}

export function isRunCode(purpose: string, runId: string, code: string): boolean {
  const expected: string = createRunCode(purpose, runId);
  const isSame: boolean = isSameSecret(code, expected);

  return isSame;
}

// NOTE: takes as long for a nearly right one as for any other, so its time tells nothing
export function isSameSecret(sent: string, expected: string): boolean {
  const sentBytes: Buffer = Buffer.from(sent);
  const expectedBytes: Buffer = Buffer.from(expected);
  // NOTE: timingSafeEqual throws on buffers of different lengths
  const isSame: boolean =
    sentBytes.length === expectedBytes.length && timingSafeEqual(sentBytes, expectedBytes);

  return isSame;
}

function deriveKey(purpose: string): Buffer {
  const master: string | undefined = env.AI_CREDENTIALS_KEY;

  if (!master) throw new Error('AI_CREDENTIALS_KEY is not set');

  const secret: Buffer = Buffer.from(master, Secrets.KEY_ENCODING);
  const salt: Buffer = Buffer.alloc(0);
  const derived: ArrayBuffer = hkdfSync(Secrets.DIGEST, secret, salt, purpose, Secrets.KEY_BYTES);
  const key: Buffer = Buffer.from(derived);

  return key;
}
