# Image Upload Encryption Fix — Runbook

Fix: replace `encryption` branch (AES-256-CBC, `application/octet-stream`) with
`remove-encryption` (plain JPEG, `Content-Type: image/jpeg`) in
`visilant-image-upload-azure-function`, then backfill existing ciphertext via
`scripts/backfill-decrypt.ts`.

## Affected Function App deployments

All four tenants are served by this repo and almost certainly need the new code:

- `visilant-pndy-upload-image`
- `visilant-tvl-upload-image`
- `visilant-prod-upload-image` (SCEH)
- `visilant-snc-upload-image-*centralindia*`

Before deploy, enumerate:

```
# az functionapp list --query "[?contains(name,'upload-image')].{name:name,rg:resourceGroup,host:defaultHostName}" -o table
```

Check `SECRET_KEY`, `CONTAINER_NAME`, `CONTAINER_MAP`, `CONTAINER_BASE_URL_MAP`,
and `AZURE_STORAGE_CONNECTION_STRING` app settings on each before cutover.

## Deploy order

1. **SCEH only first** (`visilant-prod-upload-image`) — it's the reported breakage,
   smallest blast radius, easiest rollback.
2. Smoke test (below). Wait ~5 min for Function App env to settle.
3. Deploy PNDY, SNC, TVL in sequence with a smoke test between each.

Deploy with `func azure functionapp publish <name>` from the
`remove-encryption` branch after `npm run build`.

## Smoke test (per tenant)

1. Upload a known JPEG via HTTP:
   ```
   curl -X POST "https://<host>/api/UploadImage" \
     -H "x-container: visilant-sceh-images" \
     -H "Authorization: Bearer <token>" \
     -F "patientId=smoke-test-patient" \
     -F "visitId=smoke-test-visit" \
     -F "uuid=$(uuidgen)" \
     -F "file=@./fixture.jpg"
   ```
2. Parse `image_path` from the JSON response.
3. `curl -sfL "<image_path>?<SAS>" -o /tmp/out && file /tmp/out` — expect
   `JPEG image data, ...`.
4. HEAD the blob, expect `Content-Type: image/jpeg`.

## Backfill

Blobs already in Azure are still ciphertext — deploy alone does not fix them.

1. **Dry run** (no writes). `DRY_RUN` defaults to `true`, so this is the default mode:
   ```
   AZURE_STORAGE_ACCOUNT=visilantprod \
   AZURE_STORAGE_SAS='<sas>' \
   CONTAINERS=visilant-sceh-images \
   PASSWORD='Visilant98!' \
   npx tsx scripts/backfill-decrypt.ts --limit 100
   ```
   Record `{scanned, alreadyPlain, decryptedAndRewritten, errors}`. Sanity-check
   counts against container size
   (`az storage blob list --num-results 1 --output tsv | wc`).
2. **Real run, one container at a time** (SCEH first). Opt into mutations with
   `DRY_RUN=false`. Rate limit: `CONCURRENCY=8` (the default) stays well under
   Azure's per-account IOPS. Pause ~5 min between containers so Function App
   writes don't collide with rewrites of just-uploaded blobs.
3. Re-run dry mode afterwards; `decryptedAndRewritten` should be 0 and
   `alreadyPlain` should cover the container.

## Post-backfill verification

Run the independent checker:

```
AZURE_STORAGE_ACCOUNT=visilantprod \
AZURE_STORAGE_SAS='<sas>' \
CONTAINERS=visilant-sceh-images,visilant-snc-images,visilant-pndy-images,visilant-img-images \
SAMPLE_SIZE=50 \
TARGET_BLOBS='visilant-sceh-images/9acc2df0-1da7-475f-88ed-30433f6eb0db/0556559f-09ae-4089-91a1-80584f7badbf/2cdf0927-7c06-43b1-964c-14f749090a16.jpeg,visilant-sceh-images/9acc2df0-1da7-475f-88ed-30433f6eb0db/0556559f-09ae-4089-91a1-80584f7badbf/52f503de-2bed-4153-9ec9-18085e6bfb16.jpeg,visilant-sceh-images/9acc2df0-1da7-475f-88ed-30433f6eb0db/0556559f-09ae-4089-91a1-80584f7badbf/6433f2f9-0caf-4660-8cb0-d116ce67589a.jpeg,visilant-sceh-images/9acc2df0-1da7-475f-88ed-30433f6eb0db/0556559f-09ae-4089-91a1-80584f7badbf/b8f968af-2df4-4b44-9292-5725ab94a532.jpeg,visilant-sceh-images/9acc2df0-1da7-475f-88ed-30433f6eb0db/0556559f-09ae-4089-91a1-80584f7badbf/db7c1628-3563-4a7d-a5e2-308fd63e35ee.jpeg,visilant-sceh-images/2b80ea34-e174-4122-ba92-d43c0aa96ce9/6c5a1d62-e79a-4e85-b2c3-e5ad35c9087d/07ffbeb2-a55b-409b-8c0a-e177da6eb2a0.jpeg,visilant-sceh-images/2b80ea34-e174-4122-ba92-d43c0aa96ce9/6c5a1d62-e79a-4e85-b2c3-e5ad35c9087d/0f1281f6-251c-4d7f-9381-ced81c96f5ae.jpeg,visilant-sceh-images/2b80ea34-e174-4122-ba92-d43c0aa96ce9/6c5a1d62-e79a-4e85-b2c3-e5ad35c9087d/733f8023-d0a0-46ac-99fd-8383fa9b78d2.jpeg,visilant-sceh-images/2b80ea34-e174-4122-ba92-d43c0aa96ce9/6c5a1d62-e79a-4e85-b2c3-e5ad35c9087d/845c3413-5c44-42a7-8db3-061d0623d5cb.jpeg' \
node --experimental-strip-types scripts/verify-plain-jpeg.ts
```

Pass criteria: every report has `targets_tested == targets_ok` and
`bad_content_type == 0 && bad_magic == 0 && unreadable == 0`. Exit 0.

## Webapp check

Log into the SCEH dashboard as a real user, open:

- DEL-25-08-0798 (visit `0556559f-09ae-4089-91a1-80584f7badbf`) — confirm 5 images render.
- DEL-26-04-1273 (visit `6c5a1d62-e79a-4e85-b2c3-e5ad35c9087d`) — confirm 4 images render.

Open DevTools → Network, confirm each image response has
`Content-Type: image/jpeg` and a 200, not 403/404/octet-stream.

## Rollback plan

- Revert Function App: redeploy previous `encryption`-branch artifact
  (`func azure functionapp publish <name>` from the commit before cutover) and
  restore `SECRET_KEY` env var if it was cleared.
- **One-way migration warning:** blobs already rewritten to plain JPEG by the
  backfill will NOT be re-encrypted on rollback, and the `encryption`-branch
  reader path runs AES-CBC decrypt on every blob — feeding a plain JPEG into
  that decrypt will produce garbage (the webapp will show broken images for
  exactly those blobs). Rollback only works cleanly if done **before** the
  backfill touches production. After backfill starts, forward-fix only.
- If partial-state rollback is unavoidable, the cleanest recovery is to stay
  on the new code and fix forward.

## Known risks

- **Function App env var cache** — App Settings changes can take up to several
  minutes to propagate; a restart (`az functionapp restart`) after deploy is
  cheap insurance.
- **SAS expiry 2026-04-24T22:56:48Z** — everything (backfill, verify, smoke
  test) must complete before then, or re-issue SAS.
- **Cross-container permissions** — the backfill needs write perms to every
  container, not just the tenant it was tested on. `sp=rwlacuptfx` on this SAS
  is fine; check the service-principal the Function App runs under separately.
- **In-flight uploads during backfill** — a new upload and a backfill rewrite
  of the same blob race. Mitigate by pausing writes (maintenance window) or by
  having the backfill use `If-Match` ETags.
- **Mixed-state blobs** — if backfill is interrupted mid-container, half the
  blobs are plain and half are ciphertext. The webapp simply won't know which
  is which; track `encrypted` count across runs.
- **CDN / browser caches** — if there's a CDN in front of Azure Storage, the
  old `application/octet-stream` response may be cached. Purge after backfill.
- **Trailing-dot paths and double slashes** — `buildBlobName` replaces `/`
  only; any legacy blob with whitespace or unusual chars in `uuid` is not a
  concern for the verifier (it URL-encodes per segment), but the backfill
  must round-trip the exact key.
- **Four Function Apps, one branch** — make sure each deployment's App
  Settings resolve to its own tenant's container. A misrouted `x-container`
  header will silently write to the wrong tenant.
