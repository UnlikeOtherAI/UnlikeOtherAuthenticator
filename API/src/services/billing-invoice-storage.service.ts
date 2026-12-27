import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Storage } from '@google-cloud/storage';

import { getEnv, type Env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { ScalewayPrivateObjectStorage, scalewayObjectStorageClient } from './scaleway-object-storage.js';

export interface BillingInvoicePdfStorage {
  putImmutable(key: string, value: Uint8Array, contentType?: 'application/pdf' | 'text/csv'): Promise<void>;
  read(key: string): Promise<Buffer>;
}

export function validateBillingInvoiceStorageKey(key: string): string {
  if (
    key.length < 1 ||
    key.length > 1024 ||
    !(key.startsWith('billing-invoices/') || key.startsWith('billing-cycles/')) ||
    key.startsWith('/') ||
    key.endsWith('/') ||
    key.includes('\\') ||
    !/^[a-zA-Z0-9._/-]+$/.test(key)
  ) {
    throw new AppError('BAD_REQUEST', 400, 'INVALID_BILLING_INVOICE_STORAGE_KEY');
  }
  const parts = key.split('/');
  if (parts.some((part) => part.length === 0 || part === '.' || part === '..')) {
    throw new AppError('BAD_REQUEST', 400, 'INVALID_BILLING_INVOICE_STORAGE_KEY');
  }
  return key;
}

function isAlreadyExists(error: unknown): boolean {
  const value = error as { code?: unknown } | null;
  return value?.code === 'EEXIST' || value?.code === 409 || value?.code === 412;
}

export class FilesystemBillingInvoicePdfStorage implements BillingInvoicePdfStorage {
  private readonly root: string;

  public constructor(root: string) {
    this.root = path.resolve(root);
  }

  private resolve(key: string): string {
    const resolved = path.resolve(this.root, validateBillingInvoiceStorageKey(key));
    if (!resolved.startsWith(`${this.root}${path.sep}`)) {
      throw new AppError('BAD_REQUEST', 400, 'INVALID_BILLING_INVOICE_STORAGE_KEY');
    }
    return resolved;
  }

  public async putImmutable(key: string, value: Uint8Array): Promise<void> {
    const target = this.resolve(key);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    try {
      await writeFile(target, value, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (isAlreadyExists(error)) {
        throw new AppError('BAD_REQUEST', 409, 'BILLING_INVOICE_PDF_ALREADY_EXISTS');
      }
      throw new AppError('INTERNAL', 500, 'BILLING_INVOICE_PDF_WRITE_FAILED');
    }
  }

  public async read(key: string): Promise<Buffer> {
    try {
      return await readFile(this.resolve(key));
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'ENOENT') {
        throw new AppError('NOT_FOUND', 404, 'BILLING_INVOICE_PDF_NOT_FOUND');
      }
      if (error instanceof AppError) throw error;
      throw new AppError('INTERNAL', 500, 'BILLING_INVOICE_PDF_READ_FAILED');
    }
  }
}

export class GcsBillingInvoicePdfStorage implements BillingInvoicePdfStorage {
  private storageInstance?: Storage;
  private storagePromise?: Promise<Storage>;

  public constructor(
    private readonly bucketName: string,
    storageOrOptions: Storage | { projectId?: string },
  ) {
    if ('bucket' in storageOrOptions && typeof storageOrOptions.bucket === 'function') {
      this.storageInstance = storageOrOptions;
    } else {
      const projectId = (storageOrOptions as { projectId?: string }).projectId;
      this.storagePromise = undefined;
      this.loadStorage = async () => {
        if (this.storageInstance) return this.storageInstance;
        this.storagePromise ??= import('@google-cloud/storage').then(({ Storage: GcsStorage }) => {
          this.storageInstance = new GcsStorage({ projectId });
          return this.storageInstance;
        });
        return this.storagePromise;
      };
    }
  }

  private loadStorage: () => Promise<Storage> = async () => {
    if (!this.storageInstance) throw new Error('GCS storage uninitialized');
    return this.storageInstance;
  };

  public async putImmutable(
    key: string, value: Uint8Array, contentType: 'application/pdf' | 'text/csv' = 'application/pdf',
  ): Promise<void> {
    const storage = await this.loadStorage();
    const file = storage.bucket(this.bucketName).file(validateBillingInvoiceStorageKey(key));
    try {
      await file.save(Buffer.from(value), {
        resumable: false,
        validation: 'crc32c',
        metadata: { contentType, cacheControl: 'private, no-store' },
        preconditionOpts: { ifGenerationMatch: 0 },
      });
    } catch (error) {
      if (isAlreadyExists(error)) {
        throw new AppError('BAD_REQUEST', 409, 'BILLING_INVOICE_PDF_ALREADY_EXISTS');
      }
      throw new AppError('INTERNAL', 500, 'BILLING_INVOICE_PDF_WRITE_FAILED');
    }
  }

  public async read(key: string): Promise<Buffer> {
    try {
      const storage = await this.loadStorage();
      const [value] = await storage
        .bucket(this.bucketName)
        .file(validateBillingInvoiceStorageKey(key))
        .download();
      return value;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 404) {
        throw new AppError('NOT_FOUND', 404, 'BILLING_INVOICE_PDF_NOT_FOUND');
      }
      if (error instanceof AppError) throw error;
      throw new AppError('INTERNAL', 500, 'BILLING_INVOICE_PDF_READ_FAILED');
    }
  }
}

export function billingInvoicePdfStorageConfigured(env: Env = getEnv()): boolean {
  return (
    (env.BILLING_INVOICE_STORAGE_PROVIDER === 'filesystem' &&
      Boolean(env.BILLING_INVOICE_FILESYSTEM_ROOT)) ||
    (env.BILLING_INVOICE_STORAGE_PROVIDER === 'gcs' && Boolean(env.BILLING_INVOICE_GCS_BUCKET)) ||
    (env.BILLING_INVOICE_STORAGE_PROVIDER === 'scaleway_s3' && Boolean(env.BILLING_INVOICE_SCALEWAY_BUCKET))
  );
}

export function createBillingInvoicePdfStorage(env: Env = getEnv()): BillingInvoicePdfStorage {
  if (
    env.BILLING_INVOICE_STORAGE_PROVIDER === 'filesystem' &&
    env.BILLING_INVOICE_FILESYSTEM_ROOT
  ) {
    return new FilesystemBillingInvoicePdfStorage(env.BILLING_INVOICE_FILESYSTEM_ROOT);
  }
  if (env.BILLING_INVOICE_STORAGE_PROVIDER === 'gcs' && env.BILLING_INVOICE_GCS_BUCKET) {
    return new GcsBillingInvoicePdfStorage(
      env.BILLING_INVOICE_GCS_BUCKET,
      { projectId: env.BILLING_INVOICE_GCS_PROJECT_ID },
    );
  }
  if (env.BILLING_INVOICE_STORAGE_PROVIDER === 'scaleway_s3' && env.BILLING_INVOICE_SCALEWAY_BUCKET) {
    return new ScalewayPrivateObjectStorage(
      env.BILLING_INVOICE_SCALEWAY_BUCKET, scalewayObjectStorageClient(env), validateBillingInvoiceStorageKey, {
        duplicate: 'BILLING_INVOICE_PDF_ALREADY_EXISTS',
        missing: 'BILLING_INVOICE_PDF_NOT_FOUND',
        put: 'BILLING_INVOICE_PDF_WRITE_FAILED',
        get: 'BILLING_INVOICE_PDF_READ_FAILED',
      },
    );
  }
  throw new AppError('INTERNAL', 503, 'BILLING_INVOICE_PDF_STORAGE_DISABLED');
}
