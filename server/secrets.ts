// Stored secrets (API keys, tokens) that tasks refer to as {{secrets.NAME}}.
//
// Values are encrypted with AES-256-GCM before they reach the database and
// are only decrypted at the moment a task uses them. No API returns a value.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SecretInfo } from '../shared/types.ts';
import type { Store } from './store.ts';

/**
 * The encryption key: SECRETS_KEY (32 bytes, base64) if set, otherwise a key
 * file created next to the database on first use.
 */
export function loadKey(dataDir: string, env: string | undefined = process.env.SECRETS_KEY): Buffer {
  if (env) {
    const key = Buffer.from(env, 'base64');
    if (key.length !== 32) throw new Error('SECRETS_KEY must be 32 random bytes, base64-encoded.');
    return key;
  }
  const file = join(dataDir, 'secrets.key');
  if (existsSync(file)) {
    const key = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64');
    if (key.length !== 32) throw new Error(`${file} is not a valid key file.`);
    return key;
  }
  const key = randomBytes(32);
  writeFileSync(file, key.toString('base64'), { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Not supported on every file system; the file is still usable.
  }
  return key;
}

export class Secrets {
  constructor(
    private store: Store,
    private key: Buffer,
    private now: () => number = Date.now,
  ) {}

  /** Names only. `readable` says whether the value still decrypts, so a changed key shows up before a task fails on it. */
  list(): SecretInfo[] {
    return this.store.listSecrets().map((secret) => ({ ...secret, readable: this.canRead(secret.name) }));
  }

  private canRead(name: string): boolean {
    try {
      this.resolve(name);
      return true;
    } catch {
      return false;
    }
  }

  set(name: string, value: string): void {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    const stored = ['v1', iv, cipher.getAuthTag(), data].map((part) => (typeof part === 'string' ? part : part.toString('base64'))).join('.');
    this.store.putSecret(name, stored, this.now());
  }

  delete(name: string): boolean {
    return this.store.deleteSecret(name);
  }

  /** The decrypted value, or null if there is no secret with that name. */
  resolve(name: string): string | null {
    const stored = this.store.getSecret(name);
    if (stored === null) return null;
    const [version, iv, tag, data] = stored.split('.');
    try {
      if (version !== 'v1') throw new Error('unknown format');
      const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64'));
      decipher.setAuthTag(Buffer.from(tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
    } catch {
      throw new Error(`Secret "${name}" could not be decrypted: the encryption key is not the one it was saved with. Save the secret again.`);
    }
  }
}
