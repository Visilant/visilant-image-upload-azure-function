import { AzureFunction, Context, HttpRequest } from "@azure/functions";
import { BlobServiceClient, ContainerClient } from "@azure/storage-blob";
import { encryptBuffer } from "./encryption";

require("dotenv").config();

// --- Config ---
const connString = process.env.AZURE_STORAGE_CONNECTION_STRING || "";
const defaultContainerName = process.env.CONTAINER_NAME || "";
const secretKey = process.env.SECRET_KEY || process.env.KEY || "";
const azureAccountName = process.env.AZURE_CONTAINER || "";

/** Default container -> base URL map. Override with CONTAINER_BASE_URL_MAP env. */
const DEFAULT_CONTAINER_BASE_URL_MAP: Record<string, string> = {
    "visilant-pndy-images": "https://pndyapi.visilant.org/api/v2",
    "visilant-snc-images": "https://sncapi.visilant.org/api/v2",
    "visilant-sceh-images": "https://scehapi.visilant.org/api/v2",
    "visilant-img-images": "https://imgapi.visilant.org/api/v2",
};

/** Optional JSON map: {"server1":"container-name-1","server2":"container-name-2"} */
function getContainerMap(): Record<string, string> {
    const raw = process.env.CONTAINER_MAP;
    if (!raw) return {};
    try {
        return JSON.parse(raw) as Record<string, string>;
    } catch {
        return {};
    }
}

function getContainerName(req: HttpRequest): string {
    const map = getContainerMap();
    const key = (req.headers["x-container"] as string) || (req.query?.container as string);
    if (key && map[key]) return map[key];
    const direct = (req.headers["x-container"] as string) || (req.query?.container as string);
    if (direct && direct.length > 0) return direct;
    return defaultContainerName;
}

/** Parsed CONTAINER_BASE_URL_MAP from env, or DEFAULT_CONTAINER_BASE_URL_MAP if unset. */
function getContainerBaseUrlMap(): Record<string, string> {
    const raw = process.env.CONTAINER_BASE_URL_MAP;
    if (!raw) return { ...DEFAULT_CONTAINER_BASE_URL_MAP };
    try {
        const map = JSON.parse(raw) as Record<string, string>;
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(map)) {
            if (v && typeof v === "string") out[k] = v.replace(/\/$/, "");
        }
        return Object.keys(out).length > 0 ? out : { ...DEFAULT_CONTAINER_BASE_URL_MAP };
    } catch {
        return { ...DEFAULT_CONTAINER_BASE_URL_MAP };
    }
}

/** Base URL for API calls (signin/verify, image/multiple) for the given container. Uses CONTAINER_BASE_URL_MAP, else BASE_URL. */
function getBaseUrlForContainer(containerName: string): string {
    const map = getContainerBaseUrlMap();
    if (map[containerName]) return map[containerName];
    return (process.env.BASE_URL || "").replace(/\/$/, "");
}

/** Allowed image extensions from content type or filename */
const MIME_TO_EXT: Record<string, string> = {
    "image/jpeg": "jpeg",
    "image/jpg": "jpeg",
    "image/png": "png",
};

function getExtension(file: { contentType?: string; fileName?: string }): string {
    const ct = (file.contentType || "").toLowerCase();
    if (MIME_TO_EXT[ct]) return MIME_TO_EXT[ct];
    const name = (file.fileName || "").toLowerCase();
    if (name.endsWith(".png")) return "png";
    if (name.endsWith(".jpg") || name.endsWith(".jpeg")) return "jpeg";
    return "jpeg";
}

/** Build blob path: patient-id/visitId/table-uuid.ext */
function buildBlobName(patientId: string, visitId: string, tableUuid: string, ext: string): string {
    const safe = (s: string) => (s || "").replace(/[/\\]/g, "-").trim() || "unknown";
    return `${safe(patientId)}/${safe(visitId)}/${safe(tableUuid)}.${ext}`;
}

function clean(obj: Record<string, unknown>): Record<string, unknown> {
    const out = { ...obj };
    delete out.created_at;
    delete out.updated_at;
    delete out.created_by;
    for (const key of Object.keys(out)) {
        if (out[key] === null || out[key] === undefined) delete out[key];
    }
    return out;
}

// --- Errors ---
class ValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ValidationError";
    }
}

class AuthError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "AuthError";
    }
}

class UploadError extends Error {
    constructor(message: string, public cause?: unknown) {
        super(message);
        this.name = "UploadError";
    }
}

class ApiError extends Error {
    constructor(
        message: string,
        public statusCode: number,
        public response?: unknown
    ) {
        super(message);
        this.name = "ApiError";
    }
}

function sendError(context: Context, status: number, message: string, code?: string, details?: unknown): void {
    context.res = {
        status,
        headers: { "Content-Type": "application/json" },
        body: {
            error: message,
            code: code || "ERROR",
            ...(details !== undefined && { details }),
        },
    };
}

// --- Blob client (lazy per container) ---
let blobClient: ReturnType<typeof BlobServiceClient.fromConnectionString> | null = null;

function getBlobClient() {
    if (!connString) throw new ValidationError("Azure Storage connection string is not configured");
    if (!blobClient) blobClient = BlobServiceClient.fromConnectionString(connString);
    return blobClient;
}

async function uploadEncrypted(
    containerClient: ContainerClient,
    blobName: string,
    fileData: Buffer,
    contentType: string,
    encrypt: boolean
): Promise<void> {
    let data = fileData;
    let uploadContentType = contentType;
    if (encrypt && secretKey) {
        data = encryptBuffer(fileData, secretKey);
        uploadContentType = "application/octet-stream";
    }
    const blockBlobClient = containerClient.getBlockBlobClient(blobName);
    await blockBlobClient.uploadData(data, {
        blobHTTPHeaders: { blobContentType: uploadContentType },
    });
}

async function uploadMultiple(
    containerName: string,
    patientId: string,
    visitId: string,
    uuids: string[],
    files: Array<{ value: Buffer; contentType?: string; fileName?: string }>,
    encrypt: boolean
): Promise<Array<{ id: string; image_path: string; image_name: string; status: string }>> {
    if (uuids.length !== files.length) {
        throw new ValidationError(
            `Mismatch: ${uuids.length} uuid(s) and ${files.length} file(s). They must match in order.`
        );
    }
    const client = getBlobClient();
    const containerClient = client.getContainerClient(containerName);
    await containerClient.createIfNotExists();
    const results = await Promise.all(
        files.map(async (file, i) => {
            const tableUuid = uuids[i];
            const ext = getExtension(file);
            const blobName = buildBlobName(patientId, visitId, tableUuid, ext);
            const fileBuffer = Buffer.isBuffer(file.value) ? file.value : Buffer.from(file.value as ArrayBuffer);

            await uploadEncrypted(
                containerClient,
                blobName,
                fileBuffer,
                file.contentType || "image/jpeg",
                encrypt
            );

            const baseUrlBlob = azureAccountName
                ? `https://${azureAccountName}.blob.core.windows.net/${containerName}/${blobName}`
                : ""; // or build from connection string if needed
            const image_path = baseUrlBlob || `${containerName}/${blobName}`;
            const image_name = blobName;

            return {
                id: tableUuid,
                image_path,
                image_name,
                status: "finished",
            };
        })
    );
    return results;
}

/** Verify token with Node API signin/verify. Uses baseUrlForRequest (from getBaseUrlForContainer). */
async function verifyToken(authorization: string | undefined, baseUrlForRequest: string): Promise<void> {
    if (!baseUrlForRequest) return;
    if (!authorization || !String(authorization).trim()) {
        throw new AuthError("Token expired");
    }
    const url = `${baseUrlForRequest}/signin/verify`;
    const response = await fetch(url, {
        method: "GET",
        headers: { Authorization: authorization, Accept: "application/json" },
    });
    const body = (await response.json().catch(() => ({}))) as {
        success?: boolean;
        data?: { valid?: boolean };
    };
    if (!response.ok || body.success !== true || body.data?.valid !== true) {
        throw new AuthError("Token expired");
    }
}

const httpTrigger: AzureFunction = async function (context: Context, req: HttpRequest): Promise<void> {
    try {
        if (req.method !== "POST") {
            sendError(context, 405, "Method not allowed", "METHOD_NOT_ALLOWED");
            return;
        }

        const containerName = getContainerName(req);
        if (!containerName) {
            sendError(
                context,
                400,
                "Container not determined. Set CONTAINER_NAME, or send x-container header/query, or configure CONTAINER_MAP.",
                "VALIDATION_ERROR"
            );
            return;
        }

        const baseUrlForRequest = getBaseUrlForContainer(containerName);
        const authorization = req.headers["authorization"];
        await verifyToken(authorization, baseUrlForRequest);

        const form = req.parseFormBody?.();
        if (!form || typeof form.getAll !== "function") {
            sendError(context, 400, "Request body must be multipart form data", "INVALID_BODY");
            return;
        }

        const uuidParts = form.getAll("uuid");
        const fileParts = form.getAll("file");
        const patientIdRaw = form.getAll("patientId");
        const visitIdRaw = form.getAll("visitId");
        const typeRaw = form.getAll("type");

        const uuids = (uuidParts || []).map((p: { value: Buffer }) => (p?.value ? p.value.toString() : ""));
        const files = (fileParts || []).map((p: { value: Buffer; contentType?: string; fileName?: string }) => ({
            value: p?.value,
            contentType: p?.contentType,
            fileName: p?.fileName,
        }));

        const patientId = (patientIdRaw && patientIdRaw[0]?.value) ? patientIdRaw[0].value.toString() : "";
        const visitId = (visitIdRaw && visitIdRaw[0]?.value) ? visitIdRaw[0].value.toString() : "";
        const imageType = (typeRaw && typeRaw[0]?.value) ? typeRaw[0].value.toString() : null;

        if (!patientId.trim()) {
            sendError(context, 400, "Missing or empty form field: patientId", "VALIDATION_ERROR");
            return;
        }
        if (!visitId.trim()) {
            sendError(context, 400, "Missing or empty form field: visitId", "VALIDATION_ERROR");
            return;
        }
        if (uuids.length === 0 || files.length === 0) {
            sendError(context, 400, "At least one uuid and one file are required", "VALIDATION_ERROR");
            return;
        }
        if (uuids.some((u) => !u || !u.trim())) {
            sendError(context, 400, "All uuid values must be non-empty", "VALIDATION_ERROR");
            return;
        }

        let encrypt = (req.query?.encrypt as string) !== "false" && (req.headers["x-encrypt"] as string) !== "false";
        if (encrypt && !secretKey) {
            context.log("SECRET_KEY not set; uploading without encryption");
            encrypt = false;
        }

        const blobs = await uploadMultiple(
            containerName,
            patientId.trim(),
            visitId.trim(),
            uuids.map((u) => u.trim()),
            files,
            encrypt
        );

        const body = JSON.stringify(
            blobs.map((b) =>
                clean({
                    id: b.id,
                    visit_id: visitId.trim(),
                    patient_id: patientId.trim(),
                    image_path: b.image_path,
                    image_name: b.image_name.split("/").pop() ?? b.image_name,
                    status: b.status,
                    diagnosable: null,
                    quality_params: null,
                    type: imageType,
                } as Record<string, unknown>)
            )
        );

        if (!baseUrlForRequest) {
            context.res = {
                status: 200,
                headers: { "Content-Type": "application/json" },
                body: { success: true, uploaded: blobs },
            };
            return;
        }

        const postUrl = `${baseUrlForRequest}/image/multiple`;
        const response = await fetch(postUrl, {
            method: "POST",
            headers: {
                ...(req.headers["authorization"] && { Authorization: req.headers["authorization"] }),
                Accept: "application/json",
                "Content-Type": "application/json",
            },
            body,
        });

        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            const message =
                data?.message ||
                (response.status === 404
                    ? `Upstream API returned 404. Check that POST ${postUrl} exists on your Node API.`
                    : `Upstream API returned ${response.status}`);
            throw new ApiError(message, response.status, { ...data, url: postUrl });
        }

        const uploadedDetails = blobs.map((b) => clean(b as Record<string, unknown>));
        context.res = {
            status: 200,
            headers: { "Content-Type": "application/json" },
            body: {
                success: data?.success ?? true,
                version: data?.version ?? "v2",
                date: data?.date ?? new Date().toISOString(),
                data: uploadedDetails,
            },
        };
    } catch (err) {
        context.log(err as Error);

        if (err instanceof ValidationError) {
            sendError(context, 400, err.message, "VALIDATION_ERROR");
            return;
        }
        if (err instanceof AuthError) {
            sendError(context, 401, err.message, "TOKEN_EXPIRED");
            return;
        }
        if (err instanceof UploadError) {
            sendError(context, 502, err.message, "UPLOAD_ERROR", err.cause);
            return;
        }
        if (err instanceof ApiError) {
            sendError(context, err.statusCode >= 400 ? err.statusCode : 502, err.message, "API_ERROR", err.response);
            return;
        }

        const message = err instanceof Error ? err.message : "Internal server error";
        sendError(context, 500, message, "INTERNAL_ERROR");
    }
};

export default httpTrigger;
