import crypto from 'crypto';

// Encryption settings
const algorithm = 'aes-256-cbc';
const iterations = 100000;
const keyLength = 32;
const ivLength = 16;
const saltLength = 16;

function deriveKeyAndIV(password: string, salt: Buffer): { key: Buffer; iv: Buffer } {
    const key = crypto.pbkdf2Sync(password, salt, iterations, keyLength, 'sha256');
    const iv = key.slice(0, ivLength);
    return { key, iv };
}

/**
 * Encrypts a buffer in-memory. Returns salt + encrypted data (for decryption: first 16 bytes = salt).
 * Use SECRET_KEY (or KEY) env for the password.
 */
export function encryptBuffer(data: Buffer, password: string): Buffer {
    if (!password || password.length < 8) {
        throw new Error('Encryption password must be at least 8 characters');
    }
    const salt = crypto.randomBytes(saltLength);
    const { key, iv } = deriveKeyAndIV(password, salt);
    const cipher = crypto.createCipheriv(algorithm, key, iv);
    const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
    return Buffer.concat([salt, encrypted]);
}

export { encryptBuffer as EncryptBuffer };