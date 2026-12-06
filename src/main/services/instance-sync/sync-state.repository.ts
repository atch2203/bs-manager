import crypto from "crypto";

/** What this machine remembers about one synced instance. */
export interface InstanceSyncState {
    instanceId: string;
    storeKind: "folder";
    storeTarget: string;
    lastSyncedRevision: string | null;
    lastSyncedFingerprint: string | null;
    extraExcludes: string[];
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
        const { [instanceId]: _removed, ...rest } = this.all();
        this.config.set(STATE_KEY, rest);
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
