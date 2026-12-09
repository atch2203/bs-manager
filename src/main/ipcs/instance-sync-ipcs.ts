import { from, of } from "rxjs";
import { IpcService } from "../services/ipc.service";
import { getDriveRootTarget, getGoogleDriveAuth, getInstanceSyncService } from "../services/instance-sync/instance-sync.wiring";

const ipc = IpcService.getInstance();

ipc.on("sync-list-remote-instances", (args, reply) => {
    reply(from(getInstanceSyncService().listRemoteInstances(args.storeTarget)));
});

ipc.on("sync-create-instance", (args, reply) => {
    reply(getInstanceSyncService().createInstance(args.version, { storeTarget: args.storeTarget, name: args.name, keepReplays: args.keepReplays }));
});

ipc.on("sync-link-existing", (args, reply) => {
    reply(getInstanceSyncService().linkExisting(args.version, { storeTarget: args.storeTarget, instanceId: args.instanceId }));
});

ipc.on("sync-pull-new-instance", (args, reply) => {
    reply(getInstanceSyncService().pullNewInstance(args));
});

ipc.on("sync-get-status", (version, reply) => {
    reply(from(getInstanceSyncService().getStatus(version)));
});

ipc.on("sync-push", (version, reply) => {
    reply(getInstanceSyncService().push(version));
});

ipc.on("sync-pull", (args, reply) => {
    reply(getInstanceSyncService().pull(args.version, { allowShared: args.allowShared }));
});

ipc.on("sync-resolve-conflict", (args, reply) => {
    reply(getInstanceSyncService().resolveConflict(args.version, args.keep, { allowShared: args.allowShared }));
});

ipc.on("sync-cancel", (version, reply) => {
    getInstanceSyncService().cancel(version ?? null);
    reply(of(undefined));
});

ipc.on("sync-get-launch-mode", (version, reply) => {
    reply(from(getInstanceSyncService().getLaunchMode(version)));
});

ipc.on("sync-set-launch-mode", (args, reply) => {
    reply(from(getInstanceSyncService().setLaunchMode(args.version, args.mode)));
});

ipc.on("sync-describe-conflict", (version, reply) => {
    reply(getInstanceSyncService().describeConflict(version));
});

ipc.on("sync-unlink", (version, reply) => {
    reply(from(getInstanceSyncService().unlink(version)));
});

ipc.on("sync-get-info", (version, reply) => {
    reply(from(getInstanceSyncService().getSyncInfo(version)));
});

ipc.on("sync-get-settings", (version, reply) => {
    reply(from(getInstanceSyncService().getSyncInfo(version, { withStatus: false })));
});

ipc.on("sync-set-store-target", (args, reply) => {
    reply(from(getInstanceSyncService().setStoreTarget(args.version, args.storeTarget)));
});

ipc.on("sync-set-extra-excludes", (args, reply) => {
    reply(from(getInstanceSyncService().setExtraExcludes(args.version, args.excludes)));
});

ipc.on("sync-list-replay-folders", (version, reply) => {
    reply(from(getInstanceSyncService().listReplayFolders(version)));
});

ipc.on("sync-set-keep-replays", (args, reply) => {
    reply(from(getInstanceSyncService().setKeepReplays(args.version, args.folders)));
});

ipc.on("sync-export-zip", (args, reply) => {
    reply(getInstanceSyncService().exportZip(args.version, args.outPath, { keepReplays: args.keepReplays }));
});

ipc.on("sync-read-zip", (zipPath, reply) => {
    reply(from(getInstanceSyncService().readZip(zipPath)));
});

ipc.on("sync-import-zip", (args, reply) => {
    reply(getInstanceSyncService().importZip(args));
});

ipc.on("sync-move-to-target", (args, reply) => {
    reply(getInstanceSyncService().moveToTarget(args.version, args.storeTarget));
});

ipc.on("drive-get-status", (_, reply) => {
    reply(from(getGoogleDriveAuth().getStatus()));
});

ipc.on("drive-set-client", (args, reply) => {
    reply(from(getGoogleDriveAuth().setClient(args.clientId, args.clientSecret).then(() => getGoogleDriveAuth().getStatus())));
});

ipc.on("drive-sign-in", (_, reply) => {
    reply(from(getGoogleDriveAuth().signIn()));
});

ipc.on("drive-sign-out", (_, reply) => {
    reply(from(getGoogleDriveAuth().signOut().then(() => getGoogleDriveAuth().getStatus())));
});

ipc.on("drive-root-target", (_, reply) => {
    reply(from(getDriveRootTarget()));
});

ipc.on("drive-cancel-sign-in", (_, reply) => {
    getGoogleDriveAuth().cancelSignIn();
    reply(of(undefined));
});
