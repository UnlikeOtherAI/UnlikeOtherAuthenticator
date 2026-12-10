import type { S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ScalewayKeyManager } from '../../src/services/scaleway-key-manager.js';
import { ScalewayPrivateObjectStorage } from '../../src/services/scaleway-object-storage.js';
import { validateBillingInvoiceStorageKey } from '../../src/services/billing-invoice-storage.service.js';

const keyId = '642803ec-342a-475d-afaf-e4da1d86cbdb';
const otherKeyId = 'f78f8550-31cb-4f1e-93a0-9562650a13a4';

afterEach(() => vi.unstubAllGlobals());

describe('Scaleway key wrapping', () => {
  it('preserves envelope bytes and authenticates the supplied context', async () => {
    const dataKey = Buffer.alloc(32, 19);
    const wrapped = Buffer.from([255, 254, 253]);
    const fetchStub = vi.fn()
      .mockResolvedValueOnce(Response.json({ key_id: keyId, ciphertext: wrapped.toString('base64') }))
      .mockResolvedValueOnce(Response.json({ key_id: keyId, plaintext: dataKey.toString('base64') }));
    vi.stubGlobal('fetch', fetchStub);
    const manager = new ScalewayKeyManager('fr-par', keyId, 'test-key');
    const context = 'wrap:assurance:example';
    const envelope = await manager.wrap(dataKey, context);
    expect(envelope).toBe(wrapped.toString('base64url'));
    await expect(manager.unwrap(envelope, context)).resolves.toEqual(dataKey);
    expect(fetchStub.mock.calls[0][0]).toBe(
      `https://api.scaleway.com/key-manager/v1alpha1/regions/fr-par/keys/${keyId}/encrypt`,
    );
    expect(JSON.parse(fetchStub.mock.calls[0][1].body)).toEqual({
      plaintext: dataKey.toString('base64'),
      associated_data: Buffer.from(context).toString('base64'),
    });
    expect(JSON.parse(fetchStub.mock.calls[1][1].body)).toEqual({
      ciphertext: wrapped.toString('base64'),
      associated_data: Buffer.from(context).toString('base64'),
    });
  });

  it('refuses a key identity mismatch and suppresses provider failure details', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ key_id: otherKeyId, plaintext: 'YQ==' }))
      .mockResolvedValueOnce(new Response('upstream detail', { status: 403 })));
    const manager = new ScalewayKeyManager('fr-par', keyId, 'test-key');
    await expect(manager.unwrap('AQI', 'wrap:example')).rejects.toThrow('Unexpected Scaleway wrapping key');
    await expect(manager.unwrap('AQI', 'wrap:example')).rejects.toThrow('Scaleway Key Manager operation failed');
  });
});

describe('Scaleway private object storage', () => {
  function fixture() {
    const send = vi.fn();
    const storage = new ScalewayPrivateObjectStorage(
      'private-invoices', { send } as unknown as S3Client, validateBillingInvoiceStorageKey,
      { duplicate: 'DUPLICATE', missing: 'MISSING', put: 'WRITE_FAILED', get: 'READ_FAILED' },
    );
    return { send, storage };
  }

  it('requests encrypted create-only writes and refuses invalid keys before sending', async () => {
    const { storage, send } = fixture();
    const body = Buffer.from('invoice');
    const key = 'billing-invoices/test.pdf';
    await storage.putImmutable(key, body);
    expect(send.mock.calls[0][0].input).toEqual({
      Bucket: 'private-invoices',
      Key: key,
      Body: body,
      IfNoneMatch: '*',
      ContentType: 'application/pdf',
      CacheControl: 'private, no-store',
      ServerSideEncryption: 'AES256',
    });
    await expect(storage.putImmutable('billing-invoices/../data', body))
      .rejects.toThrow('INVALID_BILLING_INVOICE_STORAGE_KEY');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('maps duplicate and missing responses to the existing storage contract', async () => {
    const { storage, send } = fixture();
    send.mockRejectedValueOnce({ $metadata: { httpStatusCode: 412 } });
    await expect(storage.putImmutable('billing-invoices/test.pdf', Buffer.from('invoice'))).rejects.toThrow('DUPLICATE');
    send.mockRejectedValueOnce({ $metadata: { httpStatusCode: 404 } });
    await expect(storage.read('billing-invoices/test.pdf')).rejects.toThrow('MISSING');
  });
});
