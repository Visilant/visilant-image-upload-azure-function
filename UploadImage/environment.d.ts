declare global {
  namespace NodeJS {
    interface ProcessEnv {
      BASE_URL: string;
      AZURE_CONTAINER: string;
      CONTAINER_NAME: string;
      AZURE_STORAGE_CONNECTION_STRING: string;
      /** Encryption key for blob uploads (optional). */
      SECRET_KEY?: string;
      /** Fallback encryption key if SECRET_KEY not set. */
      KEY?: string;
      /** Env -> blob container: {"snc":"container-snc","pndy":"container-pndy","sceh":"container-sceh"} */
      CONTAINER_MAP?: string;
      /** Container name -> base URL for that env. e.g. {"visilant-pndy-images":"https://pndyapi.visilant.org/api/v2"} */
      CONTAINER_BASE_URL_MAP?: string;
    }
  }
}

export {};