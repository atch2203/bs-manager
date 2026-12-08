import { CustomError } from "shared/models/exceptions/custom-error.class";
import { throwIfCancelled } from "./sync-errors";

const BATCH_SIZE = 50;
const DEFAULT_RETRY_DELAYS_MS = [2_000, 5_000, 15_000];

type FetchBatch = (hashes: string[]) => Promise<Record<string, { versions?: { hash?: string }[] } | null | undefined>>;

/** HTTP status from a gaxios-style error or RequestService's "Request failed with status N" message chain. */
function httpStatus(error: unknown): number | undefined {
    let e = error as { response?: { status?: number }; message?: string; cause?: unknown } | undefined;
    for (let depth = 0; e && depth < 5; depth++) {
        if (e.response?.status) { return e.response.status; }
        const match = /status (\d{3})/.exec(e.message ?? "");
        if (match) { return Number(match[1]); }
        e = e.cause as typeof e;
    }
    return undefined;
}

function retryable(error: unknown): boolean {
    const status = httpStatus(error);
    return status === undefined || status === 429 || status >= 500;
}

/** Batches of at most 50, sized evenly so no request carries a single hash (BeatSaver answers those with 404). */
function evenBatches<T>(items: T[]): T[][] {
    const count = Math.ceil(items.length / BATCH_SIZE);
    const batches: T[][] = [];
    for (let i = 0, start = 0; i < count; i++) {
        const size = Math.ceil((items.length - start) / (count - i));
        batches.push(items.slice(start, start + size));
        start += size;
    }
    return batches;
}

/**
 * Which of `hashes` BeatSaver publishes at exactly that version. Batches go one at a time (a burst of
 * parallel requests gets rate limited) and failures are retried; if BeatSaver still cannot answer, this
 * throws instead of reporting maps as unknown (which would upload every map).
 */
export async function lookupBeatSaverHashes(
    hashes: string[],
    fetchBatch: FetchBatch,
    opts: { retryDelaysMs?: number[]; onProgress?: (batchesDone: number, batchesTotal: number) => void; signal?: AbortSignal } = {},
): Promise<Set<string>> {
    const delays = opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    const wanted = [...new Set(hashes.map(h => h.toLowerCase()))];
    const known = new Set<string>();

    const batches = evenBatches(wanted);
    opts.onProgress?.(0, batches.length);
    for (const [index, batch] of batches.entries()) {
        throwIfCancelled(opts.signal);
        let result: Awaited<ReturnType<FetchBatch>> | null = null;
        for (let attempt = 0; ; attempt++) {
            try {
                result = await fetchBatch(batch);
                break;
            } catch (e) {
                if (httpStatus(e) === 404) {
                    result = {}; // none of these hashes exist on BeatSaver
                    break;
                }
                if (attempt >= delays.length || !retryable(e)) {
                    if (wanted.length === 1) {
                        result = {}; // a lone map: uploading it is cheap, failing the whole sync is not
                        break;
                    }
                    throw new CustomError("BeatSaver cannot be reached to check your maps", "sync-upstream-unreachable", { service: "BeatSaver" });
                }
                await new Promise(resolve => { setTimeout(resolve, delays[attempt]); });
            }
        }
        for (const hash of batch) {
            const detail = result?.[hash];
            if (detail?.versions?.some(v => v.hash?.toLowerCase() === hash)) {
                known.add(hash);
            }
        }
        opts.onProgress?.(index + 1, batches.length);
    }
    return known;
}
