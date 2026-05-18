# Backfill: decrypt legacy ciphertext blobs in-place

`backfill-decrypt.ts` walks Azure Blob containers, detects blobs that were
written as AES-256-CBC ciphertext by the legacy `UploadImage` Function, decrypts
them, and re-uploads the plaintext JPEG under the same blob name with
`Content-Type: image/jpeg`.

Blobs already stored as plaintext JPEGs (correct `Content-Type` **and** JPEG
magic bytes `FF D8 FF`) are detected via a HEAD + 3-byte range read and skipped.

## Environment

| Var | Required | Default | Notes |
|---|---|---|---|
| `AZURE_STORAGE_CONNECTION_STRING` | either this... | — | Full connection string |
| `AZURE_STORAGE_ACCOUNT` | ...or these two | — | e.g. `visilantprod` |
| `AZURE_STORAGE_SAS` | | — | Account SAS query string (with or without leading `?`) |
| `CONTAINERS` | no | `visilant-sceh-images,visilant-snc-images,visilant-pndy-images,visilant-img-images` | Comma-separated |
| `PASSWORD` | **yes** | — | AES password, must match the Function's `SECRET_KEY`/`KEY` |
| `CONCURRENCY` | no | `8` | Per-container worker count |
| `DRY_RUN` | no | `true` | Set to `false` to actually overwrite blobs |

CLI flags:

- `--limit N` — cap blobs scanned per container (testing)

## Output

Per-container progress goes to **stderr**. The final summary is emitted as
pretty-printed JSON on **stdout**, shape:

```json
{
  "dryRun": true,
  "summaries": [
    {
      "container": "visilant-sceh-images",
      "scanned": 5,
      "alreadyPlain": 0,
      "decryptedAndRewritten": 5,
      "errors": 0,
      "errorDetails": []
    }
  ]
}
```

In dry-run, `decryptedAndRewritten` counts blobs that *would* have been
rewritten (decrypt succeeded + JPEG magic validated) but no blob was mutated.

Exit codes:

- `0` — success (or dry-run with errors: still exits 0 so you can inspect).
- `1` — non-dry-run completed with at least one per-blob error.
- `2` — fatal (bad config, network, etc).

## Safety-first runbook

**Do not skip steps.** The Function encryption key is shared across tenants, so
one wrong `PASSWORD` would silently "decrypt" every blob into garbage. We
validate JPEG magic post-decrypt to catch this, but a human check is still
required.

1. **Dry-run, small subset, one tenant.** Pick the smallest container first
   (check in the portal). `--limit 20`, `DRY_RUN=true`. Confirm:
   - `scanned` matches `--limit` (or total blobs if smaller);
   - `errors == 0`;
   - no surprise `alreadyPlain` mismatch.
2. **Dry-run, full container, one tenant.** Drop `--limit`, keep
   `DRY_RUN=true`. Read the full JSON summary. Investigate any errors —
   do not proceed if any blob fails to decrypt cleanly.
3. **Real run, one tenant.** Set `DRY_RUN=false` on the same container. Start
   with the smallest (e.g. `visilant-pndy-images` if it's smallest).
4. **Webapp verification.** Open the Visilant webapp and load at least one
   patient/visit image from the rewritten container. Confirm it renders
   without the previous client-side decrypt step.
5. **Real run, remaining tenants.** Repeat per container. Keep
   `CONCURRENCY=8` unless you hit throttling; 429s will surface as errors.
6. **Post-backfill.** Once all four are rewritten and verified, the
   `remove-encryption` branch of the Function can ship: new uploads go in as
   plaintext, old blobs are already plaintext.

## Idempotency

Running the script twice is safe: the second run detects plaintext via HEAD +
magic bytes and marks blobs `alreadyPlain`.

## Running

No new dev-deps were added. Use `npx tsx`:

```bash
AZURE_STORAGE_ACCOUNT=visilantprod \
AZURE_STORAGE_SAS='sv=...&sig=...' \
CONTAINERS=visilant-sceh-images \
PASSWORD='REDACTED' \
DRY_RUN=true \
npx tsx scripts/backfill-decrypt.ts --limit 5
```

Or via the npm script:

```bash
DRY_RUN=true PASSWORD=... AZURE_STORAGE_ACCOUNT=visilantprod \
AZURE_STORAGE_SAS='...' npm run backfill -- --limit 5
```
