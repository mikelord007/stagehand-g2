import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * AES-256-GCM for secrets at rest (Google refresh/access tokens). The key comes from
 * STAGEHAND_SECRET_KEY, or is generated once into `<db dir>/secret.key` (mode 0600).
 * Ciphertext format: base64(iv[12] | tag[16] | ciphertext).
 */
export class SecretBox {
  private constructor(private readonly key: Buffer) {}

  static fromConfig(secretKey: string | null, dbFile: string): SecretBox {
    if (secretKey) return new SecretBox(parseKey(secretKey));
    if (dbFile === ':memory:') return new SecretBox(randomBytes(32));
    const file = join(dirname(dbFile), 'secret.key');
    if (existsSync(file)) return new SecretBox(parseKey(readFileSync(file, 'utf8').trim()));
    mkdirSync(dirname(file), { recursive: true });
    const key = randomBytes(32);
    writeFileSync(file, key.toString('base64') + '\n', { mode: 0o600 });
    return new SecretBox(key);
  }

  static forTests(): SecretBox {
    return new SecretBox(randomBytes(32));
  }

  seal(plain: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
  }

  open(sealed: string): string {
    const raw = Buffer.from(sealed, 'base64');
    const d = createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  }
}

function parseKey(s: string): Buffer {
  const k = /^[0-9a-f]{64}$/i.test(s) ? Buffer.from(s, 'hex') : Buffer.from(s, 'base64');
  if (k.length !== 32) throw new Error('STAGEHAND_SECRET_KEY must be 32 bytes (base64 or 64 hex chars)');
  return k;
}
