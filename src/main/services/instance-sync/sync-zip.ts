import path from "path";
import { createWriteStream } from "fs";
import archiver from "archiver";
import { BsmZipExtractor } from "main/models/bsm-zip-extractor.class";
import { readdir, rm, stat } from "fs/promises";
import { CustomError } from "shared/models/exceptions/custom-error.class";
import { cancelledError } from "./sync-errors";

/** Already-compressed formats: recompressing them costs CPU time for no gain. */
const STORED_EXTENSIONS = new Set([".ogg", ".egg", ".wav", ".mp3", ".png", ".jpg", ".jpeg", ".webp", ".zip", ".dll", ".exe", ".saber", ".avatar", ".plat", ".bloq", ".mp4"]);

/**
 * Zip the contents of `srcDir` (entries relative to it) into `outPath`, reporting bytes written.
 * Resolves only once the file is fully written and closed; when cancelled, the partial file is removed.
 */
/** Bytes of every file under `dir`. */
async function folderBytes(dir: string): Promise<number> {
    let total = 0;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        total += entry.isDirectory() ? await folderBytes(abs) : (await stat(abs)).size;
    }
    return total;
}

export async function createSyncZip(srcDir: string, outPath: string, onProgress?: (bytesDone: number, bytesTotal: number) => void, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        throw cancelledError();
    }
    // Known up front: archiver's own total only grows as it queues files, so it stays level with what is done
    const total = await folderBytes(srcDir);
    return new Promise<void>((resolve, reject) => {
        const output = createWriteStream(outPath);
        // Compression level 6: level 9 is much slower for a few percent on configs and maps' .dat files
        const archive = archiver("zip", { zlib: { level: 6 } });
        let settled = false;
        // archiver reports progress per finished file: also report bytes written, so one big file still moves the bar
        let reported = 0;
        const report = (done: number) => {
            reported = Math.max(reported, Math.min(done, total));
            onProgress?.(reported, total);
        };
        const ticker = setInterval(() => report(output.bytesWritten), 250);
        output.on("close", () => clearInterval(ticker));
        output.on("error", () => clearInterval(ticker));
        const fail = (e: unknown) => {
            if (settled) { return; }
            settled = true;
            clearInterval(ticker);
            archive.abort();
            output.destroy();
            rm(outPath, { force: true }).finally(() => reject(e));
        };
        const onAbort = () => fail(cancelledError());
        signal?.addEventListener("abort", onAbort, { once: true });

        output.on("close", () => {
            signal?.removeEventListener("abort", onAbort);
            if (!settled) {
                settled = true;
                // archiver's last progress event can come before the final bytes are counted
                onProgress?.(total, total);
                resolve();
            }
        });
        output.on("error", fail);
        archive.on("error", fail);
        // processedBytes also counts folder entries (their stat size): capped so it never passes the file total
        archive.on("progress", p => report(p.fs.processedBytes));
        archive.pipe(output);
        archive.directory(srcDir, false, entry => ({ ...entry, store: STORED_EXTENSIONS.has(path.extname(entry.name).toLowerCase()) }));
        archive.finalize().catch(fail);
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
