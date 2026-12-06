import { CustomError } from "shared/models/exceptions/custom-error.class";

/** The remote side is mid-sync (third-party client still transferring): retry later, change nothing. */
export class RemoteStillSyncingError extends CustomError {
    constructor(notReady: string[]) {
        super(`Remote instance is still syncing (${notReady.length} item(s) not ready)`, "sync-remote-still-syncing", notReady);
    }
}
