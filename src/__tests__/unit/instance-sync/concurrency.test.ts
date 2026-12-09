import { forEachLimit } from "main/services/instance-sync/concurrency";

const tick = () => new Promise(resolve => { setTimeout(resolve, 2); });

describe("forEachLimit", () => {
    it("runs every item, never more than the limit at once", async () => {
        let running = 0;
        let peak = 0;
        const done: number[] = [];

        await forEachLimit([1, 2, 3, 4, 5, 6, 7], 3, async n => {
            running++;
            peak = Math.max(peak, running);
            await tick();
            done.push(n);
            running--;
        });

        expect(done.sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
        expect(peak).toBe(3);
    });

    it("stops starting items after a failure and rejects with it", async () => {
        const started: number[] = [];

        await expect(forEachLimit([1, 2, 3, 4, 5, 6], 2, async n => {
            started.push(n);
            await tick();
            if (n === 2) { throw new Error("boom"); }
        })).rejects.toThrow("boom");

        expect(started.length).toBeLessThan(6);
    });

    it("handles an empty list", async () => {
        await expect(forEachLimit([], 4, async () => undefined)).resolves.toBeUndefined();
    });
});
