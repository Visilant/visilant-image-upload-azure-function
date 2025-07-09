# Azure Function App: UploadImage

This project is an Azure Function for uploading and encrypting images, storing them in Azure Blob Storage, and forwarding metadata to an external API.

## Features
- Accepts multipart/form-data with `uuid` and `file` fields
- Encrypts files before upload (see `encryption.ts`)
- Uploads files to Azure Blob Storage
- Forwards image metadata to an external API endpoint

## Prerequisites
- Node.js (v16 or later recommended)
- Azure Functions Core Tools
- Azure Storage Account

## Setup

1. **Clone the repository**
   ```sh
   git clone <your-repo-url>
   cd <project-folder>
   ```

2. **Install dependencies**
   ```sh
   npm install
   ```

3. **Configure environment variables**
    Create a `.env` file in the root directory with the following variables:

    ```env
    # Example .env file for Azure Function App
    AZURE_STORAGE_CONNECTION_STRING=your-azure-storage-connection-string
    CONTAINER_NAME=your-container-name
    AZURE_CONTAINER=your-storage-account-name
    BASE_URL=https://your-api-base-url.com
    SECRET_KEY=your-secret-key for encryption
    ```

4. **Run the function locally**
   ```sh
   npm run build
   func start
   ```

## Project Structure
- `UploadImage/index.ts` - Main Azure Function entry point
- `UploadImage/encryption.ts` - File encryption logic

## Notes
- Ensure your Azure Storage account and container exist and the connection string is correct.
- The encryption password is hardcoded in the code. Change this for production use.
- The function expects requests with `uuid` and `file` fields (multipart/form-data).

## License
MIT