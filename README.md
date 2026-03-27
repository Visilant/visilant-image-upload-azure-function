# Visilant Azure Image Upload

An Azure Functions app that accepts multipart image uploads, encrypts them with AES-256-CBC, stores them in Azure Blob Storage, and forwards metadata to an upstream Node API. Supports multi-tenant routing via configurable container and URL maps.

For full technical details see [DOCUMENTATION.md](DOCUMENTATION.md).

---

## Prerequisites

- Node.js 16+
- Azure Functions Core Tools v4
- Azure Storage account (or [Azurite](https://github.com/Azure/Azurite) for local emulation)

---

## Setup

1. **Clone and install**
   ```sh
   git clone <repo-url>
   cd visilant-azure-app
   npm install
   ```

2. **Configure environment**

   Create a `.env` file:
   ```env
   AZURE_STORAGE_CONNECTION_STRING=<your-connection-string>
   CONTAINER_NAME=<default-container>
   AZURE_CONTAINER=<storage-account-name>
   SECRET_KEY=<encryption-password-min-8-chars>
   BASE_URL=http://127.0.0.1:3004
   ```

3. **Start locally**
   ```sh
   npm run dev
   ```

---

## Usage

```
POST /api/UploadImage
Content-Type: multipart/form-data
Authorization: Bearer <token>
```

| Form field | Required | Description |
|---|---|---|
| `uuid` | Yes (repeatable) | UUID for each image |
| `file` | Yes (repeatable) | Image file (jpeg/png) |
| `patientId` | Yes | Patient identifier |
| `visitId` | Yes | Visit identifier |
| `type` | No | Image type classification |

Optional headers: `x-container` (target container), `x-encrypt: false` (disable encryption).

---

## Project Structure

```
UploadImage/
├── index.ts        # HTTP handler, validation, upload logic
├── encryption.ts   # AES-256-CBC encryption (PBKDF2 key derivation)
├── function.json   # Azure Function binding (POST, anonymous)
└── environment.d.ts
host.json           # Runtime config
```

---

## Scripts

| Command | Description |
|---|---|
| `npm run dev` | Build + watch + live-reload |
| `npm start` | Clean build and start |
| `npm run build` | Compile TypeScript |
| `npm run deploy` | Build and deploy to Azure |

---

## License

MIT
