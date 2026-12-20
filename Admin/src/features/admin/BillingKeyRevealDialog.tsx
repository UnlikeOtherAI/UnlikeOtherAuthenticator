import { useEffect, useRef, useState } from 'react';

import { Button } from '../../components/ui/Button';
import { Modal } from '../../components/ui/Modal';
import type { CreatedBillingAppKey } from '../../schemas/billing';

export function BillingKeyRevealDialog({
  createdKey,
  onClose,
}: {
  createdKey: CreatedBillingAppKey | null;
  onClose: () => void;
}) {
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyGenerationRef = useRef(0);

  useEffect(() => {
    copyGenerationRef.current += 1;
    setCopyStatus('idle');
    return () => {
      copyGenerationRef.current += 1;
    };
  }, [createdKey]);

  async function copy() {
    if (!createdKey) return;
    const generation = copyGenerationRef.current;
    try {
      await navigator.clipboard.writeText(createdKey.key);
      if (copyGenerationRef.current === generation) setCopyStatus('copied');
    } catch {
      if (copyGenerationRef.current === generation) setCopyStatus('failed');
    }
  }

  return (
    <Modal
      isOpen={createdKey !== null}
      onClose={onClose}
      title="Product billing app key issued"
      widthClassName="max-w-2xl"
      footer={
        <Button variant="primary" onClick={onClose}>
          I have stored this key
        </Button>
      }
    >
      {createdKey ? (
        <div className="space-y-4">
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
            The plaintext is shown once. Put it in that product’s secret store now; UOA stores only
            a digest and cannot reveal it later.
          </div>
          <div>
            <p className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-gray-500">
              X-UOA-App-Key
            </p>
            <div className="flex items-start gap-2">
              <code className="min-w-0 flex-1 break-all rounded-lg bg-gray-950 px-3 py-3 text-xs text-green-300">
                {createdKey.key}
              </code>
              <Button icon="copy" onClick={() => void copy()}>
                {copyStatus === 'copied' ? 'Copied' : 'Copy'}
              </Button>
            </div>
            {copyStatus === 'failed' ? (
              <p role="alert" className="mt-2 text-sm text-red-600">
                Could not copy. Select the key and copy it manually before closing.
              </p>
            ) : null}
          </div>
          <dl className="grid gap-3 rounded-lg border border-gray-200 bg-gray-50 p-3 text-xs sm:grid-cols-2">
            <div>
              <dt className="text-gray-400">Product key prefix</dt>
              <dd className="mt-1 font-mono text-gray-700">{createdKey.key_prefix}</dd>
            </div>
            <div>
              <dt className="text-gray-400">Actor signing key</dt>
              <dd className="mt-1 font-mono text-gray-700">{createdKey.actor_key_id}</dd>
            </div>
          </dl>
        </div>
      ) : null}
    </Modal>
  );
}
