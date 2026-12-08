import { lookupBeatSaverHashes } from "main/services/instance-sync/beatsaver-lookup";

const detail = (hash: string) => ({ versions: [{ hash: hash.toUpperCase() }] });

describe("lookupBeatSaverHashes", () => {
    it("asks in batches of 50, one batch at a time", async () => {
        let inFlight = 0;
        let maxInFlight = 0;
        const batches: number[] = [];
        const fetchBatch = jest.fn(async (hashes: string[]) => {
            inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
            batches.push(hashes.length);
            await new Promise(resolve => { setTimeout(resolve, 1); });
            inFlight--;
            return Object.fromEntries(hashes.map(h => [h, detail(h)]));
        });
        const hashes = Array.from({ length: 120 }, (_, i) => `h${i}`);

        const known = await lookupBeatSaverHashes(hashes, fetchBatch, { retryDelaysMs: [] });

        expect(batches).toEqual([40, 40, 40]);
        expect(maxInFlight).toBe(1);
        expect(known.size).toBe(120);
    });

    it("only counts the exact version that was asked for", async () => {
        const known = await lookupBeatSaverHashes(["old", "new"], async () => ({ old: { versions: [{ hash: "newer" }] }, new: detail("new") }), { retryDelaysMs: [] });

        expect([...known]).toEqual(["new"]);
    });

    it("retries rate limits and network errors", async () => {
        const fetchBatch = jest.fn()
            .mockRejectedValueOnce({ response: { status: 429 } })
            .mockRejectedValueOnce({ code: "ECONNRESET" })
            .mockResolvedValueOnce({ a: detail("a") });

        const known = await lookupBeatSaverHashes(["a"], fetchBatch, { retryDelaysMs: [0, 0, 0] });

        expect(fetchBatch).toHaveBeenCalledTimes(3);
        expect(known.has("a")).toBe(true);
    });

    it("gives up with sync-upstream-unreachable instead of treating maps as unknown", async () => {
        const fetchBatch = jest.fn().mockRejectedValue({ response: { status: 429 } });

        await expect(lookupBeatSaverHashes(["a", "b"], fetchBatch, { retryDelaysMs: [0, 0] })).rejects.toMatchObject({ code: "sync-upstream-unreachable" });
        expect(fetchBatch).toHaveBeenCalledTimes(3);
    });

    it("never sends a single-hash request when there are more maps (BeatSaver answers those with 404)", async () => {
        const batches: number[] = [];
        await lookupBeatSaverHashes(Array.from({ length: 51 }, (_, i) => `h${i}`), async hashes => { batches.push(hashes.length); return {}; }, { retryDelaysMs: [] });

        expect(batches).toEqual([26, 25]);
    });

    it("reads the HTTP status from RequestService-style errors", async () => {
        const notFound = new Error("Request failed: https://api.beatsaver.com/maps/hash/a,b", { cause: new Error("Request failed with status 404 for https://api.beatsaver.com/maps/hash/a,b") });

        expect((await lookupBeatSaverHashes(["a", "b"], async () => { throw notFound; }, { retryDelaysMs: [0] })).size).toBe(0);
    });

    it("treats a failed lookup of a lone map as unknown (it is simply uploaded)", async () => {
        const known = await lookupBeatSaverHashes(["gone"], async () => { throw new Error("IPv4 and IPv6 requests failed for URL"); }, { retryDelaysMs: [0] });

        expect(known.size).toBe(0);
    });

    it("reports batches done", async () => {
        const events: [number, number][] = [];
        await lookupBeatSaverHashes(Array.from({ length: 120 }, (_, i) => `h${i}`), async () => ({}), { retryDelaysMs: [], onProgress: (d, t) => events.push([d, t]) });

        expect(events).toEqual([[0, 3], [1, 3], [2, 3], [3, 3]]);
    });
});
