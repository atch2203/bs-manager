import { randomUUID } from "crypto";
import { mkdir, readFile, rename, rm, writeFile } from "fs/promises";
import path from "path";
import { safeStorage } from "electron";

const PLAIN_PREFIX = "PLAIN:";

/** Same rule as Steam sessions: on Linux, the "basic_text" backend is not real encryption. */
function encryptionAvailable(): boolean {
    return safeStorage.isEncryptionAvailable() && (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text");
}

/**
 * Google refresh token storage: encrypted with Electron safeStorage when the OS offers it,
 * otherwise a 0600 plain file (the settings page warns the user about that).
 */
export function createDriveTokenStore(filePath: string) {
    return {
        available: encryptionAvailable,
        async save(data: string): Promise<void> {
            await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
            const content = encryptionAvailable() ? safeStorage.encryptString(data) : Buffer.from(PLAIN_PREFIX + data, "utf-8");
            const temporary = `${filePath}.${randomUUID()}.tmp`;
            try {
                await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
                await rename(temporary, filePath);
            } finally {
                await rm(temporary, { force: true });
            }
        },
        async load(): Promise<string | null> {
            const raw = await readFile(filePath).catch((): null => null);
            if (!raw) { return null; }
            const asText = raw.toString("utf-8");
            if (asText.startsWith(PLAIN_PREFIX)) { return asText.slice(PLAIN_PREFIX.length); }
            return encryptionAvailable() ? safeStorage.decryptString(raw) : null;
        },
        async clear(): Promise<void> {
            await rm(filePath, { force: true });
        },
    };
}
