import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const PREFIX = 'enc:v1:';

function deriveKey(secret: string): Buffer {
  return createHash('sha256').update(`meta-cred-v1:${secret}`).digest();
}

export function encryptMetaCredential(plaintext: string, secret: string): string {
  const key = deriveKey(secret);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function tryDecryptWithSecret(
  iv: Buffer,
  tag: Buffer,
  encrypted: Buffer,
  secret: string,
): string | null {
  try {
    const decipher = createDecipheriv('aes-256-gcm', deriveKey(secret), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export function decryptMetaCredential(
  credentialRef: string | null,
  secret: string,
  previousSecret?: string,
): string | null {
  if (!credentialRef || !credentialRef.startsWith(PREFIX)) {
    return null;
  }
  const parts = credentialRef.slice(PREFIX.length).split('.');
  if (parts.length !== 3) {
    return null;
  }
  const [ivB64, tagB64, dataB64] = parts as [string, string, string];
  const iv = Buffer.from(ivB64, 'base64url');
  const tag = Buffer.from(tagB64, 'base64url');
  const encrypted = Buffer.from(dataB64, 'base64url');
  if (iv.length !== 12 || tag.length !== 16 || encrypted.length === 0) {
    return null;
  }

  const primary = tryDecryptWithSecret(iv, tag, encrypted, secret);
  if (primary !== null) {
    return primary;
  }
  if (previousSecret) {
    return tryDecryptWithSecret(iv, tag, encrypted, previousSecret);
  }
  return null;
}
