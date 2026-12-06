import path from "path";
import { createWriteStream } from "fs";
import archiver from "archiver";
import { BsmZipExtractor } from "main/models/bsm-zip-extractor.class";
import { CustomError } from "shared/models/exceptions/custom-error.class";

/**
 * Zip the contents of `srcDir` (entries relative to it) into `outPath`.
 * Resolves only once the file is fully written and closed (Archive.finalize resolves earlier).
 */
export function createSyncZip(srcDir: string, outPath: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        const output = createWriteStream(outPath);
        const archive = archiver("zip", { zlib: { level: 9 } });
        output.on("close", () => resolve());
        output.on("error", reject);
        archive.on("error", reject);
        archive.pipe(output);
        archive.directory(srcDir, false);
        archive.finalize().catch(reject);
    });
}

/**
 * Extract a sync zip into `destDir`, optionally only the entries `only` accepts.
 * Anything unreadable (not a zip, corrupt, or an entry escaping `destDir`) is reported as "sync-invalid-zip".
 */
export async function extractSyncZip(zipPath: string, destDir: string, only?: (entryName: string) => boolean): Promise<void> {
    let zip: BsmZipExtractor;
    try {
        zip = await BsmZipExtractor.fromPath(zipPath);
    } catch (e) {
        throw CustomError.fromError(e as Error, "sync-invalid-zip");
    }
    try {
        const root = path.resolve(destDir);
        const entries = await zip.filterEntries(entry => {
            const target = path.resolve(root, entry.fileName);
            if (target !== root && !target.startsWith(root + path.sep)) {
                throw new CustomError(`Unsafe entry in sync zip: ${entry.fileName}`, "sync-invalid-zip");
            }
            return !only || only(entry.fileName.replace(/\\/g, "/"));
        });
        for (const entry of entries) {
            await entry.extract(destDir);
        }
    } catch (e) {
        throw (e as CustomError)?.code === "sync-invalid-zip" ? e : CustomError.fromError(e as Error, "sync-invalid-zip");
    } finally {
        zip.close();
    }
}
