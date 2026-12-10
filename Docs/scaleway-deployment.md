# UnlikeOtherAuthenticator on Scaleway

The Scaleway deployment uses the normal application image with PostgreSQL on
the same host. The public URL, signing keys, registered OAuth callbacks,
database role separation and mail credentials carry over from Cloud Run.

## Runtime settings

- Set `HOST=127.0.0.1` with host networking when the same VM terminates HTTPS.
  Route to the loopback port with the local TLS reverse proxy. Keep PostgreSQL
  unreachable from the Internet. Supply separate `DATABASE_URL` and
  `DATABASE_ADMIN_URL` credentials as on Cloud Run.
- Set `ENTERPRISE_SSO_CUSTODY_PROVIDER=scaleway_kms`,
  `ENTERPRISE_SSO_SCALEWAY_KEY_ID` and `SCW_REGION` for the target key.
- Set `BILLING_INVOICE_STORAGE_PROVIDER=scaleway_s3` and
  `BILLING_INVOICE_SCALEWAY_BUCKET` for the private invoice bucket. Enable
  AES-256 bucket encryption and grant the runtime identity object read/write.
  The app uses a conditional PUT so an invoice key cannot be overwritten.
- If signature storage is enabled, set `SIGNATURE_STORAGE_PROVIDER=scaleway_s3`
  and `SIGNATURE_SCALEWAY_BUCKET` to the separate private signature bucket.
  Draft cleanup also needs object deletion on that bucket. Preserve the
  existing signature evidence and malware-scanning settings.
- Supply `SCW_ACCESS_KEY_ID` and `SCW_SECRET_ACCESS_KEY` from the deployment
  secret store. The runtime IAM application needs encrypt and decrypt access
  to the wrapping key and access only to its configured storage. Rotate its
  API key before expiration and replace the runtime configuration together.

## Cloud Run migration

Back up the source with PostgreSQL ownership and ACLs. Rehearse on a private
restore before switching routes. Move the private object data preserving keys,
bytes and content metadata. Auth and Admin static assets are built into the
image. Uploaded user and team avatars are in PostgreSQL, so the full restore
carries their bytes along with account and organisation data.

Rewrap enterprise data keys from Google Cloud KMS to Scaleway Key Manager
using the original associated data. Keep the encrypted application payload,
nonce and authentication tag. Inventory refresh token assurances, enterprise
connection keys (including overlap slots), flow verifiers, link intents and
revocation consumer secrets. A Scaleway runtime refuses a Google-wrapped
record. Validate the rewrap on the final copy with source writers stopped.
Keep the original keys and database available until migration verification
and the agreed retention period are complete.

Confirm that HTTPS, sign-in, refresh, configured webhooks and object reads
work on the new host. Fence the old writers before the final sync and keep
them fenced when enabling writes on the new host. After the new database
receives writes, any rollback to Google Cloud requires transferring those
writes first. Verify off-host backups and recovery for the VM before retiring
the Cloud Run resources.
