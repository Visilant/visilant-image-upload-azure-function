/*
 * scripts/backfill-decrypt.ts
 *
 * One-shot backfill that walks Azure Blob containers, detects blobs that are
 * stored as AES-256-CBC ciphertext by the UploadImage Function, decrypts them,
 * and re-uploads the plaintext JPEG under the same blob name.
 *
 * Safety: defaults to DRY_RUN=true is NOT set here — you MUST opt in to mutations
 * by explicitly setting DRY_RUN=false. See scripts/README.md for the runbook.
 *
 * Usage:
 *   AZURE_STORAGE_ACCOUNT=visilantprod \
 *   AZURE_STORAGE_SAS='sv=...&sig=...' \
 *   CONTAINERS=visilant-sceh-images \
 *   PASSWORD='Visilant98!' \
 *   DRY_RUN=true \
 *   npx tsx scripts/backfill-decrypt.ts --limit 5
 *
 * Env:
 *   AZURE_STORAGE_CONNECTION_STRING   -- OR --
 *   AZURE_STORAGE_ACCOUNT + AZURE_STORAGE_SAS
 *   CONTAINERS       comma-separated; default = the four tenant containers
 *   PASSWORD         required, AES key password
 *   CONCURRENCY      default 8
 *   DRY_RUN          'true' | 'false', default 'true' (safe)
 *
 * CLI flags:
 *   --limit N        cap blobs scanned per container (useful for testing)
 */

import {
    BlobServiceClient,
    ContainerClient,
    StorageSharedKeyCredential,
    AnonymousCredential,
} from '@azure/storage-blob';
import * as crypto from 'crypto';

// ---------- constants (must match UploadImage/encryption.ts) ----------
const ALGO = 'aes-256-cbc';
const ITERATIONS = 100_000;
const KEY_LENGTH = 32;
const IV_LENGTH = 16;
const SALT_LENGTH = 16;
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

const DEFAULT_CONTAINERS = [
    'visilant-sceh-images',
    'visilant-snc-images',
    'visilant-pndy-images',
    'visilant-img-images',
];

// ---------- types ----------
interface Summary {
    container: string;
    scanned: number;
    alreadyPlain: number;
    decryptedAndRewritten: number;
    errors: number;
    errorDetails: Array<{ blob: string; reason: string }>;
}

type BlobOutcome =
    | { kind: 'alreadyPlain' }
    | { kind: 'decrypted' }
    | { kind: 'error'; reason: string };

// ---------- helpers ----------
function parseCli(): { limit: number | null } {
    const args = process.argv.slice(2);
    let limit: number | null = null;
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--limit') {
            const v = args[i + 1];
            if (!v) throw new Error('--limit requires a value');
            limit = parseInt(v, 10);
            if (!Number.isFinite(limit) || limit <= 0) {
                throw new Error(`--limit must be a positive integer, got ${v}`);
            }
            i++;
        }
    }
    return { limit };
}

function getBlobServiceClient(): BlobServiceClient {
    const conn = process.env.AZURE_STORAGE_CONNECTION_STRING;
    if (conn) {
        return BlobServiceClient.fromConnectionString(conn);
    }
    const account = process.env.AZURE_STORAGE_ACCOUNT;
    const sas = process.env.AZURE_STORAGE_SAS;
    if (account && sas) {
        const sasQs = sas.startsWith('?') ? sas.slice(1) : sas;
        const url = `https://${account}.blob.core.windows.net?${sasQs}`;
        return new BlobServiceClient(url, new AnonymousCredential());
    }
    throw new Error(
        'Provide AZURE_STORAGE_CONNECTION_STRING, or both AZURE_STORAGE_ACCOUNT and AZURE_STORAGE_SAS.',
    );
}

function decrypt(buf: Buffer, password: string): Buffer {
    if (buf.length < SALT_LENGTH + 1) {
        throw new Error(`blob too small (${buf.length} bytes) to be encrypted`);
    }
    const salt = buf.subarray(0, SALT_LENGTH);
    const ct = buf.subarray(SALT_LENGTH);
    const key = crypto.pbkdf2Sync(password, salt, ITERATIONS, KEY_LENGTH, 'sha256');
    const iv = key.subarray(0, IV_LENGTH);
    const decipher = crypto.createDecipheriv(ALGO, key, iv);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
}

function startsWithJpegMagic(buf: Buffer): boolean {
    return buf.length >= 3 && buf.subarray(0, 3).equals(JPEG_MAGIC);
}

async function withRetry<T>(op: () => Promise<T>, label: string): Promise<T> {
    const max = 4;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= max; attempt++) {
        try {
            return await op();
        } catch (e: any) {
            lastErr = e;
            const status = e?.statusCode ?? e?.response?.status;
            const retriable = !status || (status >= 500 && status < 600) || status === 408 || status === 429;
            if (!retriable || attempt === max) throw e;
            const delayMs = 200 * 2 ** (attempt - 1);
            console.error(`[retry] ${label} attempt ${attempt}/${max - 1} failed (${e?.code ?? status ?? 'err'}), sleeping ${delayMs}ms`);
            await new Promise((r) => setTimeout(r, delayMs));
        }
    }
    throw lastErr;
}

async function blobFirstBytes(container: ContainerClient, name: string, n: number): Promise<Buffer> {
    const bc = container.getBlobClient(name);
    return withRetry(() => bc.downloadToBuffer(0, n), `firstBytes ${name}`);
}

async function downloadFullBlob(container: ContainerClient, name: string): Promise<Buffer> {
    const bc = container.getBlobClient(name);
    return withRetry(() => bc.downloadToBuffer(), `download ${name}`);
}

async function uploadPlainJpeg(
    container: ContainerClient,
    name: string,
    data: Buffer,
): Promise<void> {
    const bc = container.getBlockBlobClient(name);
    await withRetry(
        () => bc.uploadData(data, { blobHTTPHeaders: { blobContentType: 'image/jpeg' } }),
        `upload ${name}`,
    );
}

/** Hand-rolled concurrency pool over an async iterable. */
async function runPool<T>(
    items: AsyncIterable<T>,
    concurrency: number,
    worker: (item: T) => Promise<void>,
): Promise<void> {
    const inFlight = new Set<Promise<void>>();
    for await (const item of items) {
        const p = worker(item).finally(() => inFlight.delete(p));
        inFlight.add(p);
        if (inFlight.size >= concurrency) {
            await Promise.race(inFlight);
        }
    }
    await Promise.all(inFlight);
}

async function* iterBlobNames(
    container: ContainerClient,
    limit: number | null,
): AsyncGenerator<string> {
    let yielded = 0;
    // listBlobsFlat internally paginates via continuationToken — iterator handles it.
    for await (const blob of container.listBlobsFlat()) {
        if (limit !== null && yielded >= limit) return;
        yielded++;
        yield blob.name;
    }
}

// ---------- per-blob logic ----------
async function processBlob(
    container: ContainerClient,
    name: string,
    password: string,
    dryRun: boolean,
): Promise<BlobOutcome> {
    try {
        const props = await withRetry(
            () => container.getBlobClient(name).getProperties(),
            `getProperties ${name}`,
        );
        const contentType = props.contentType ?? '';

        if (contentType === 'image/jpeg') {
            try {
                const first3 = await blobFirstBytes(container, name, 3);
                if (startsWithJpegMagic(first3)) {
                    return { kind: 'alreadyPlain' };
                }
            } catch (e: any) {
                console.error(`[${name}] fast-path magic check failed, falling through: ${e?.message ?? e}`);
            }
        }

        // Otherwise: treat as ciphertext, download full, decrypt, validate.
        const encrypted = await downloadFullBlob(container, name);
        let decrypted: Buffer;
        try {
            decrypted = decrypt(encrypted, password);
        } catch (e: any) {
            return { kind: 'error', reason: `decrypt failed: ${e?.message ?? String(e)}` };
        }

        if (!startsWithJpegMagic(decrypted)) {
            return {
                kind: 'error',
                reason: `decrypted output missing JPEG magic (first bytes: ${decrypted
                    .subarray(0, 4)
                    .toString('hex')})`,
            };
        }

        if (dryRun) {
            // Don't mutate.
            return { kind: 'decrypted' };
        }

        await uploadPlainJpeg(container, name, decrypted);
        return { kind: 'decrypted' };
    } catch (e: any) {
        return { kind: 'error', reason: `unhandled: ${e?.message ?? String(e)}` };
    }
}

// ---------- per-container driver ----------
async function processContainer(
    svc: BlobServiceClient,
    containerName: string,
    password: string,
    concurrency: number,
    dryRun: boolean,
    limit: number | null,
): Promise<Summary> {
    const container = svc.getContainerClient(containerName);
    const summary: Summary = {
        container: containerName,
        scanned: 0,
        alreadyPlain: 0,
        decryptedAndRewritten: 0,
        errors: 0,
        errorDetails: [],
    };

    // Periodic progress log.
    const progressEvery = 100;

    await runPool(iterBlobNames(container, limit), concurrency, async (name) => {
        const outcome = await processBlob(container, name, password, dryRun);
        summary.scanned++;
        switch (outcome.kind) {
            case 'alreadyPlain':
                summary.alreadyPlain++;
                break;
            case 'decrypted':
                summary.decryptedAndRewritten++;
                break;
            case 'error':
                summary.errors++;
                summary.errorDetails.push({ blob: name, reason: outcome.reason });
                console.error(`[${containerName}] ERROR ${name}: ${outcome.reason}`);
                break;
        }
        if (summary.scanned % progressEvery === 0) {
            console.error(
                `[${containerName}] progress scanned=${summary.scanned} alreadyPlain=${summary.alreadyPlain} decrypted=${summary.decryptedAndRewritten} errors=${summary.errors}`,
            );
        }
    });

    return summary;
}

// ---------- main ----------
async function main(): Promise<void> {
    const { limit } = parseCli();

    const password = process.env.PASSWORD;
    if (!password) {
        throw new Error('PASSWORD env var is required');
    }

    const containersEnv = process.env.CONTAINERS;
    const containers = containersEnv
        ? containersEnv.split(',').map((s) => s.trim()).filter(Boolean)
        : DEFAULT_CONTAINERS;

    const concurrency = parseInt(process.env.CONCURRENCY ?? '8', 10);
    if (!Number.isFinite(concurrency) || concurrency < 1) {
        throw new Error(`Invalid CONCURRENCY: ${process.env.CONCURRENCY}`);
    }

    // Default to dry-run unless explicitly set to 'false'.
    const dryRunEnv = (process.env.DRY_RUN ?? 'true').toLowerCase();
    const dryRun = dryRunEnv !== 'false';

    const svc = getBlobServiceClient();

    console.error(
        JSON.stringify({
            msg: 'backfill-decrypt starting',
            containers,
            concurrency,
            dryRun,
            limit,
        }),
    );

    const summaries: Summary[] = [];
    for (const c of containers) {
        console.error(`[${c}] starting`);
        const s = await processContainer(svc, c, password, concurrency, dryRun, limit);
        summaries.push(s);
        console.error(`[${c}] done: ${JSON.stringify(s)}`);
    }

    // Final summary as JSON on stdout.
    process.stdout.write(
        JSON.stringify({ dryRun, summaries }, null, 2) + '\n',
    );

    const totalErrors = summaries.reduce((a, s) => a + s.errors, 0);
    if (totalErrors > 0 && !dryRun) {
        process.exit(1);
    }
}

main().catch((e) => {
    console.error('FATAL', e);
    process.exit(2);
});
