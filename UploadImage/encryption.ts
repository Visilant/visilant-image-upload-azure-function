import fs from 'fs';
import crypto from 'crypto';

// Encryption settings
const algorithm = 'aes-256-cbc'; // Algorithm to use
const iterations = 100000; // Number of iterations for PBKDF2
const keyLength = 32; // Key length for AES-256
const ivLength = 16; // IV length for AES

function deriveKeyAndIV(password: any, salt: any) {
    // Derive the key using PBKDF2
    const key = crypto.pbkdf2Sync(password, salt, iterations, keyLength, 'sha256');
    const iv = key.slice(0, ivLength); // Use the first 16 bytes as the IV
    return { key, iv };
}

// Function to encrypt the file content
const EncryptFile = (filePath: string, password: string) => {
    try {
        // Generate a random salt
        const salt = crypto.randomBytes(16);

        // Derive the key and IV from the passphrase and salt
        const { key, iv } = deriveKeyAndIV(password, salt);

        // Read the file data
        const fileData = fs.readFileSync(filePath);

        // Create cipher
        const cipher = crypto.createCipheriv(algorithm, key, iv);

        // Encrypt the data
        const encryptedData = Buffer.concat([cipher.update(fileData), cipher.final()]);

        // Write the salt and encrypted data back to the file
        fs.writeFileSync(filePath, Buffer.concat([salt, encryptedData]));

        console.log('File encrypted successfully.');
    } catch (error: any) {
        console.error('Error during encryption:', error.message);
    }
}

export { EncryptFile }