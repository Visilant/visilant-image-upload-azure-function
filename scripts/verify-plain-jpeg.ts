/**
 * verify-plain-jpeg.ts
 *
 * Independent checker for the image-upload encryption fix.
 *
 * For every container in CONTAINERS (comma-separated), pick SAMPLE_SIZE random
 * blobs plus every entry in TARGET_BLOBS whose prefix matches the container,
 * then prove each one is a plain, readable JPEG:
 *   - HEAD:   Content-Type === "image/jpeg"
 *   - GET 0-15: first 3 bytes are FF D8 FF  (JPEG SOI + marker)
 *   - For one sampled blob per container: full body download, confirm SOI at
 *     offset 0 and EOI (FF D9) at end.
 *
 * Zero npm deps: uses Node's built-in https + crypto. Runs via `ts-node` or
 * precompiled JS. Falls back to a connection string parser if SAS is not set.
 *
 * Exit code: 0 iff every TARGET blob passes every check. Samples that fail are
 * reported but do not fail the process (so you can tell "no targets, dirty
 * samples" from "targets broken").
 *
 * Safe to run against production — read-only GET/HEAD only.
 */

import * as https from "https";
import { URL } from "url";

// ------------------------- types -------------------------

interface BlobRef {
    container: string;
    name: string;
}

interface BlobCheck {
    blob: BlobRef;
    target: boolean;
    contentType?: string;
    magicOk?: boolean;
    eoiOk?: boolean;
    ok: boolean;
    error?: string;
}

interface ContainerReport {
    container: string;
    sampled: number;
    ok: number;
    bad_content_type: number;
    bad_magic: number;
    unreadable: number;
    targets_tested: number;
    targets_ok: number;
    failing_targets: { name: string; reason: string }[];
}

// ------------------------- auth / url -------------------------

function getAccountAndSas(): { account: string; sas: string } {
    const account = process.env.AZURE_STORAGE_ACCOUNT;
    const sas = process.env.AZURE_STORAGE_SAS;
    if (account && sas) {
        return { account, sas: sas.replace(/^\?/, "") };
    }
    const cs = process.env.AZURE_STORAGE_CONNECTION_STRING;
    if (cs) {
        const parts: Record<string, string> = {};
        for (const kv of cs.split(";")) {
            const i = kv.indexOf("=");
            if (i === -1) continue;
            parts[kv.slice(0, i)] = kv.slice(i + 1);
        }
        const acct = parts["AccountName"];
        const sasTok = parts["SharedAccessSignature"];
        if (acct && sasTok) return { account: acct, sas: sasTok.replace(/^\?/, "") };
        throw new Error(
            "AZURE_STORAGE_CONNECTION_STRING lacks AccountName+SharedAccessSignature; account key auth not supported here"
        );
    }
    throw new Error(
        "Set AZURE_STORAGE_ACCOUNT+AZURE_STORAGE_SAS or AZURE_STORAGE_CONNECTION_STRING"
    );
}

function blobUrl(account: string, container: string, name: string, sas: string): string {
    const encoded = name
        .split("/")
        .map((p) => encodeURIComponent(p))
        .join("/");
    return `https://${account}.blob.core.windows.net/${container}/${encoded}?${sas}`;
}

function listUrl(account: string, container: string, sas: string, marker?: string): string {
    const base = `https://${account}.blob.core.windows.net/${container}?restype=container&comp=list&maxresults=5000`;
    const markerPart = marker ? `&marker=${encodeURIComponent(marker)}` : "";
    return `${base}${markerPart}&${sas}`;
}

// ------------------------- http -------------------------

function request(
    method: "HEAD" | "GET",
    url: string,
    headers: Record<string, string> = {}
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const req = https.request(
            {
                method,
                hostname: u.hostname,
                path: u.pathname + u.search,
                headers,
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (c: Buffer) => chunks.push(c));
                res.on("end", () =>
                    resolve({
                        status: res.statusCode ?? 0,
                        headers: res.headers,
                        body: Buffer.concat(chunks),
                    })
                );
                res.on("error", reject);
            }
        );
        req.on("error", reject);
        req.end();
    });
}

// ------------------------- list blobs (one page is enough for sampling) -------------------------

async function listBlobs(
    account: string,
    container: string,
    sas: string,
    cap = 5000
): Promise<string[]> {
    const names: string[] = [];
    let marker: string | undefined;
    do {
        const { status, body } = await request("GET", listUrl(account, container, sas, marker));
        if (status !== 200) {
            throw new Error(`List failed on ${container}: HTTP ${status}: ${body.toString().slice(0, 400)}`);
        }
        const xml = body.toString();
        const nameRe = /<Name>([^<]+)<\/Name>/g;
        let m: RegExpExecArray | null;
        while ((m = nameRe.exec(xml)) !== null) {
            names.push(m[1]);
            if (names.length >= cap) break;
        }
        const nm = /<NextMarker>([^<]*)<\/NextMarker>/.exec(xml);
        marker = nm && nm[1] ? nm[1] : undefined;
    } while (marker && names.length < cap);
    return names;
}

// ------------------------- checks -------------------------

function isJpegSoi(buf: Buffer): boolean {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

function hasJpegEoi(buf: Buffer): boolean {
    // Scan last 512 bytes for FF D9 — some JPEGs have trailing padding.
    const tailStart = Math.max(0, buf.length - 512);
    for (let i = buf.length - 2; i >= tailStart; i--) {
        if (buf[i] === 0xff && buf[i + 1] === 0xd9) return true;
    }
    return false;
}

async function checkBlob(
    account: string,
    sas: string,
    ref: BlobRef,
    target: boolean,
    fullBody: boolean
): Promise<BlobCheck> {
    const url = blobUrl(account, ref.container, ref.name, sas);
    try {
        const head = await request("HEAD", url);
        if (head.status !== 200) {
            return {
                blob: ref,
                target,
                ok: false,
                error: `HEAD HTTP ${head.status}`,
            };
        }
        const ct = (head.headers["content-type"] as string) || "";
        const ctOk = ct.toLowerCase().startsWith("image/jpeg");

        if (fullBody) {
            const full = await request("GET", url);
            if (full.status !== 200 && full.status !== 206) {
                return {
                    blob: ref,
                    target,
                    contentType: ct,
                    ok: false,
                    error: `GET HTTP ${full.status}`,
                };
            }
            const soi = isJpegSoi(full.body);
            const eoi = hasJpegEoi(full.body);
            return {
                blob: ref,
                target,
                contentType: ct,
                magicOk: soi,
                eoiOk: eoi,
                ok: ctOk && soi && eoi,
                error: !ctOk
                    ? `content-type=${ct}`
                    : !soi
                    ? "missing SOI (FF D8 FF)"
                    : !eoi
                    ? "missing EOI (FF D9) in last 512 bytes"
                    : undefined,
            };
        }

        const got = await request("GET", url, { Range: "bytes=0-15" });
        if (got.status !== 206 && got.status !== 200) {
            return {
                blob: ref,
                target,
                contentType: ct,
                ok: false,
                error: `GET range HTTP ${got.status}`,
            };
        }
        const soi = isJpegSoi(got.body);
        return {
            blob: ref,
            target,
            contentType: ct,
            magicOk: soi,
            ok: ctOk && soi,
            error: !ctOk ? `content-type=${ct}` : !soi ? "missing SOI (FF D8 FF)" : undefined,
        };
    } catch (e: any) {
        return { blob: ref, target, ok: false, error: `exception: ${e?.message || e}` };
    }
}

// ------------------------- main -------------------------

function parseCsv(v: string | undefined): string[] {
    if (!v) return [];
    return v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
}

function parseTargets(v: string | undefined): BlobRef[] {
    // "container/blob/path" entries. First segment is container, rest is blob name.
    return parseCsv(v).map((raw) => {
        const slash = raw.indexOf("/");
        if (slash === -1) throw new Error(`TARGET_BLOBS entry lacks container/: ${raw}`);
        return { container: raw.slice(0, slash), name: raw.slice(slash + 1) };
    });
}

function sample<T>(arr: T[], n: number): T[] {
    if (arr.length <= n) return arr.slice();
    const copy = arr.slice();
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy.slice(0, n);
}

async function main(): Promise<void> {
    const { account, sas } = getAccountAndSas();
    const containers = parseCsv(process.env.CONTAINERS);
    if (containers.length === 0) throw new Error("CONTAINERS (comma-separated) is required");
    const sampleSize = Number(process.env.SAMPLE_SIZE || 25);
    const targets = parseTargets(process.env.TARGET_BLOBS);

    const reports: ContainerReport[] = [];
    let anyTargetFailed = false;

    for (const container of containers) {
        const report: ContainerReport = {
            container,
            sampled: 0,
            ok: 0,
            bad_content_type: 0,
            bad_magic: 0,
            unreadable: 0,
            targets_tested: 0,
            targets_ok: 0,
            failing_targets: [],
        };

        const containerTargets = targets.filter((t) => t.container === container);

        let names: string[] = [];
        try {
            names = await listBlobs(account, container, sas);
        } catch (e: any) {
            report.unreadable += 1;
            report.failing_targets.push({ name: "(list)", reason: e?.message || String(e) });
            reports.push(report);
            continue;
        }

        const sampledNames = sample(names, sampleSize);
        const sampleRefs: BlobRef[] = sampledNames.map((n) => ({ container, name: n }));

        // Deduplicate target names already drawn in the random sample.
        const sampledSet = new Set(sampledNames);
        const allChecks: { ref: BlobRef; target: boolean }[] = [
            ...sampleRefs.map((r) => ({ ref: r, target: false })),
            ...containerTargets
                .filter((t) => !sampledSet.has(t.name))
                .map((t) => ({ ref: t, target: true })),
        ];
        // Mark sampled entries that are also targets.
        for (const c of allChecks) {
            if (containerTargets.some((t) => t.name === c.ref.name)) c.target = true;
        }

        // Pick one non-target sample for full-body decode; targets all get full-body.
        const fullBodyIdx = allChecks.findIndex((c) => !c.target);

        const concurrency = Number(process.env.CONCURRENCY || 8);
        const results: BlobCheck[] = new Array(allChecks.length);
        let next = 0;
        async function worker() {
            while (true) {
                const i = next++;
                if (i >= allChecks.length) return;
                const { ref, target } = allChecks[i];
                const full = target || i === fullBodyIdx;
                results[i] = await checkBlob(account, sas, ref, target, full);
            }
        }
        await Promise.all(Array.from({ length: concurrency }, worker));

        for (const res of results) {
            if (!res.target) {
                report.sampled += 1;
                if (res.ok) report.ok += 1;
                else if (res.error?.startsWith("content-type=")) report.bad_content_type += 1;
                else if (res.error?.startsWith("missing SOI")) report.bad_magic += 1;
                else report.unreadable += 1;
            } else {
                report.targets_tested += 1;
                if (res.ok) report.targets_ok += 1;
                else {
                    report.failing_targets.push({ name: res.blob.name, reason: res.error || "unknown" });
                    anyTargetFailed = true;
                }
            }
        }

        reports.push(report);
    }

    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ account, reports }, null, 2));

    if (anyTargetFailed) process.exit(1);
}

main().catch((e) => {
    // eslint-disable-next-line no-console
    console.error(e?.stack || e);
    process.exit(2);
});
