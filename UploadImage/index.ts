import { AzureFunction, Context, HttpRequest } from "@azure/functions"
import { PassThrough, Readable } from "stream"
import { EncryptFile } from "./encryption";
const { BlobServiceClient } = require('@azure/storage-blob');

require('dotenv').config();

const clean = (obj) => {
    for(const key in obj) {
        if(obj[key] === null || obj[key] === undefined)
            delete obj[key];
    }
    delete obj.created_at;
    delete obj.updated_at;
    delete obj.created_b;
    return obj;
}

const connString = process.env.AZURE_STORAGE_CONNECTION_STRING || "";
const CONTAINER_NAME = process.env.CONTAINER_NAME || "";
if (!connString) throw Error('Azure Storage Connection string not found');

const client = BlobServiceClient.fromConnectionString(connString);

async function upload(containerClient, blobName, file) {
    const blockBlobClient = containerClient.getBlockBlobClient(blobName);
    await blockBlobClient.uploadData(file.value, { blobHTTPHeaders: { blobContentType: file.contentType }});
}
async function uploadMultiple(fields, files) {
    let blobs = [];
    const containerClient = await client.getContainerClient(CONTAINER_NAME);
    for (let i = 0; i < files.length; i++) {
        const file = files[i];
        let encrypt = EncryptFile(file, process.env.SECRET_KEY || "");
        const id = fields[i];
        blobs.push((async () => {
            const blobName = `${id}`;
            const image_path = `https://${process.env.AZURE_CONTAINER}.blob.core.windows.net/${CONTAINER_NAME}/${blobName}`;
            await upload(containerClient, blobName, file);
            return {
                id,
                image_path,
                image_name: `${id}_${file.fileName}`,
                status: 'finished',
            };
        })());
    }   
    return await Promise.all(blobs);
}

const httpTrigger: AzureFunction = async function (context: Context, req: HttpRequest): Promise<void> {
    try {
        const fields = req.parseFormBody().getAll("uuid").map(buf => buf.value.toString());
        const files = req.parseFormBody().getAll("file");
        const Authorization = req.headers['authorization'];
        const blobs = await uploadMultiple(fields, files);
        const body = JSON.stringify(blobs.map(clean))
        const response = await fetch(`${process.env.BASE_URL}/api/v2/image/multiple`, {
            method: 'PUT',
            headers: {
                Authorization,
                Accept: 'application/json',
                'Content-Type': 'application/json'
            },
            body
        });                
        const data  = await response.json();
        context.res = {
            body: data
        };
    } catch(err) {
        context.log(err);
        context.res = {
            status: 400,
            body: err
        };
    }
};

export default httpTrigger;