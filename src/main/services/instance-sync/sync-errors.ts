import { CustomError } from "shared/models/exceptions/custom-error.class";

/** The remote side is mid-sync (third-party client still transferring): retry later, change nothing. */
export class RemoteStillSyncingError extends CustomError {
    constructor(notReady: string[]) {
        super(`Remote instance is still syncing (${notReady.length} item(s) not ready)`, "sync-remote-still-syncing", notReady);
    }
}

/** The user cancelled the running sync operation. */
export function cancelledError(): CustomError {
    return new CustomError("Sync cancelled", "sync-cancelled");
}

export function throwIfCancelled(signal?: AbortSignal): void {
    if (signal?.aborted) {
        throw cancelledError();
    }
}
