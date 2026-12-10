import { z } from 'zod';

import { getEnv } from '../config/env.js';
import { AppError } from '../utils/errors.js';

const EncodeResult = z.object({ key_id: z.uuid(), ciphertext: z.base64() });
const DecodeResult = z.object({ key_id: z.uuid(), plaintext: z.base64() });

export class ScalewayKeyManager {
  private readonly keyUrl: string;

  public constructor(
    region: string,
    public readonly keyId: string,
    private readonly token: string,
  ) {
    this.keyUrl = `https://api.scaleway.com/key-manager/v1alpha1/regions/${region}/keys/${keyId}`;
  }

  public async wrap(key: Buffer, context: string): Promise<string> {
    const result = EncodeResult.parse(await this.request('encrypt', {
      plaintext: key.toString('base64'),
      associated_data: Buffer.from(context).toString('base64'),
    }));
    if (result.key_id !== this.keyId) throw new Error('Unexpected Scaleway wrapping key');
    return Buffer.from(result.ciphertext, 'base64').toString('base64url');
  }

  public async unwrap(ciphertext: string, context: string): Promise<Buffer> {
    const result = DecodeResult.parse(await this.request('decrypt', {
      ciphertext: Buffer.from(ciphertext, 'base64url').toString('base64'),
      associated_data: Buffer.from(context).toString('base64'),
    }));
    if (result.key_id !== this.keyId) throw new Error('Unexpected Scaleway wrapping key');
    return Buffer.from(result.plaintext, 'base64');
  }

  private async request(operation: 'encrypt' | 'decrypt', body: Record<string, string>): Promise<unknown> {
    const response = await fetch(`${this.keyUrl}/${operation}`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': this.token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Scaleway Key Manager operation failed');
    }
    return response.json();
  }
}

export function scalewayEnterpriseKeyManager(): ScalewayKeyManager {
  const env = getEnv();
  if (!env.SCW_REGION || !env.SCW_SECRET_ACCESS_KEY || !env.ENTERPRISE_SSO_SCALEWAY_KEY_ID) {
    throw new AppError('SERVICE_UNAVAILABLE', 503, 'SSO_CUSTODY_KEY_REQUIRED');
  }
  return new ScalewayKeyManager(env.SCW_REGION, env.ENTERPRISE_SSO_SCALEWAY_KEY_ID, env.SCW_SECRET_ACCESS_KEY);
}
