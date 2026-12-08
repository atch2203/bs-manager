import crypto from "crypto";
import { LaunchSyncMode } from "./sync-manifest.model";

/** What this machine remembers about one synced instance. */
export interface InstanceSyncState {
    instanceId: string;
    storeKind: "folder" | "gdrive";
    /** OAuth client ID used when the target is Google Drive (drive.file only sees that client's files). */
    driveClientId?: string;
    storeTarget: string;
    lastSyncedRevision: string | null;
    lastSyncedFingerprint: string | null;
    extraExcludes: string[];
    /**
     * Replay folders this instance syncs (shared by every PC: saved in the manifest, adopted on pull).
     * Absent: none.
     */
    keepReplays?: string[];
    /** Absent means "ask". */
    launchMode?: LaunchSyncMode;
    /** Items of the last pulled revision that upstream no longer had; kept in the manifest on push. */
    missingUpstream?: { kind: "map" | "model" | "mod"; id: string; label?: string }[];
    /** ISO time of the last successful push or pull on this PC. */
    lastSyncedAt?: string;
    /** Instance name, for display. */
    name?: string;
}

interface ConfigStore {
    get<T>(key: string): T;
    set(key: string, value: unknown): void;
}

const STATE_KEY = "instance-sync-state";
const MACHINE_ID_KEY = "instance-sync-machine-id";

export class SyncStateRepository {
    constructor(private readonly config: ConfigStore) {}

    private all(): Record<string, InstanceSyncState> {
        return this.config.get<Record<string, InstanceSyncState>>(STATE_KEY) ?? {};
    }

    public get(instanceId: string): InstanceSyncState | null {
        return this.all()[instanceId] ?? null;
    }

    public save(state: InstanceSyncState): void {
        this.config.set(STATE_KEY, { ...this.all(), [state.instanceId]: state });
    }

    public remove(instanceId: string): void {
        const all = this.all();
        delete all[instanceId];
        this.config.set(STATE_KEY, all);
    }

    public machineId(): string {
        let id = this.config.get<string>(MACHINE_ID_KEY);
        if (!id) {
            id = crypto.randomUUID();
            this.config.set(MACHINE_ID_KEY, id);
        }
        return id;
    }
}
