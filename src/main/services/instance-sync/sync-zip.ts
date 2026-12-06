import path from "path";
import { lastValueFrom } from "rxjs";
import { Archive } from "main/models/archive.class";
import { BsmZipExtractor } from "main/models/bsm-zip-extractor.class";

/** Zip the contents of `srcDir` (entries relative to it) into `outPath`. */
export async function createSyncZip(srcDir: string, outPath: string): Promise<void> {
    const archive = new Archive(outPath);
    archive.addDirectory(srcDir, false);
    await lastValueFrom(archive.finalize(), { defaultValue: undefined });
}

/** Extract only entries that stay inside `destDir` (no absolute paths, no ".."). */
export async function extractSyncZip(zipPath: string, destDir: string): Promise<void> {
    const zip = await BsmZipExtractor.fromPath(zipPath);
    try {
        const root = path.resolve(destDir);
        const entries = await zip.filterEntries(entry => {
            const target = path.resolve(root, entry.fileName);
            return target === root || target.startsWith(root + path.sep);
        });
        for (const entry of entries) {
            await entry.extract(destDir);
        }
    } finally {
        zip.close();
    }
}
