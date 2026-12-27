import { createRequire } from 'node:module';
import type { S3Client } from '@aws-sdk/client-s3';

import type { Env } from '../config/env.js';
import { AppError } from '../utils/errors.js';

const requireFromHere = createRequire(import.meta.url);
type S3Module = typeof import('@aws-sdk/client-s3');
let cachedS3Module: S3Module | undefined;
function s3Module(): S3Module {
  cachedS3Module ??= requireFromHere('@aws-sdk/client-s3') as S3Module;
  return cachedS3Module;
}

interface PrivateObjectErrors {
  duplicate: string;
  missing: string;
  put: string;
  get: string;
  delete?: string;
}

function responseStatus(error: unknown): number | undefined {
  return (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
}

export class ScalewayPrivateObjectStorage {
  public constructor(
    private readonly bucket: string,
    private readonly client: S3Client,
    private readonly validateKey: (key: string) => string,
    private readonly errors: PrivateObjectErrors,
    private readonly validateDeleteKey?: (key: string) => string,
  ) {}

  public async putImmutable(
    key: string, value: Uint8Array, contentType: 'application/pdf' | 'text/csv' = 'application/pdf',
  ): Promise<void> {
    const normalized = this.validateKey(key);
    const { PutObjectCommand } = s3Module();
    try {
      await this.client.send(new PutObjectCommand({
        Bucket: this.bucket,
        Key: normalized,
        Body: value,
        IfNoneMatch: '*',
        ContentType: contentType,
        CacheControl: 'private, no-store',
        ServerSideEncryption: 'AES256',
      }));
    } catch (error) {
      if ([409, 412].includes(responseStatus(error) ?? 0)) {
        throw new AppError('BAD_REQUEST', 409, this.errors.duplicate);
      }
      throw new AppError('INTERNAL', 500, this.errors.put);
    }
  }

  public async read(key: string): Promise<Buffer> {
    const normalized = this.validateKey(key);
    const { GetObjectCommand } = s3Module();
    try {
      const response = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: normalized }));
      if (!response.Body) throw new Error('Missing object body');
      return Buffer.from(await response.Body.transformToByteArray());
    } catch (error) {
      if (responseStatus(error) === 404) throw new AppError('NOT_FOUND', 404, this.errors.missing);
      throw new AppError('INTERNAL', 500, this.errors.get);
    }
  }

  public async deleteDraft(key: string): Promise<void> {
    const normalized = (this.validateDeleteKey ?? this.validateKey)(key);
    if (!this.errors.delete) throw new Error('Object deletion is disabled');
    const { DeleteObjectCommand } = s3Module();
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: normalized }));
    } catch (error) {
      if (responseStatus(error) === 404) return;
      throw new AppError('INTERNAL', 500, this.errors.delete);
    }
  }
}

let cached: { env: Env; client: S3Client } | undefined;

export function scalewayObjectStorageClient(env: Env): S3Client {
  if (cached?.env === env) return cached.client;
  if (!env.SCW_REGION || !env.SCW_ACCESS_KEY_ID || !env.SCW_SECRET_ACCESS_KEY) {
    throw new AppError('INTERNAL', 503, 'SCW_OBJECT_STORAGE_NOT_CONFIGURED');
  }
  const { S3Client } = s3Module();
  const client = new S3Client({
    region: env.SCW_REGION,
    endpoint: `https://s3.${env.SCW_REGION}.scw.cloud`,
    credentials: { accessKeyId: env.SCW_ACCESS_KEY_ID, secretAccessKey: env.SCW_SECRET_ACCESS_KEY },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    requestHandler: { connectionTimeout: 5_000, requestTimeout: 20_000, throwOnRequestTimeout: true },
  });
  cached = { env, client };
  return client;
}
