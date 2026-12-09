/** Uploads/downloads run this many at a time: far faster than one by one, well within Drive's rate limits. */
export const TRANSFER_CONCURRENCY = 6;

/**
 * Run `work` on every item, at most `limit` at once, in order of start.
 * On the first failure no new item starts; it rejects with that error once the running ones settle.
 */
export async function forEachLimit<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    let failure: { error: unknown } | null = null;
    const lane = async (): Promise<void> => {
        while (!failure && next < items.length) {
            const item = items[next++];
            try {
                await work(item);
            } catch (error) {
                failure ??= { error };
            }
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
    if (failure) {
        throw failure.error;
    }
}
