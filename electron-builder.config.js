const skipSigning = process.env.SKIP_SIGNING === "true";

// Azure Artifact Signing (formerly Trusted Signing), used when these are set (e.g. by
// .github/workflows/release-windows-signed.yaml). Authentication comes from AZURE_TENANT_ID,
// AZURE_CLIENT_ID and AZURE_CLIENT_SECRET. Without them, the upstream certificate below is used.
const azureSignOptions = ["AZURE_SIGNING_ENDPOINT", "AZURE_SIGNING_ACCOUNT", "AZURE_SIGNING_PROFILE", "AZURE_SIGNING_PUBLISHER"].every(name => process.env[name])
    ? {
          endpoint: process.env.AZURE_SIGNING_ENDPOINT,
          codeSigningAccountName: process.env.AZURE_SIGNING_ACCOUNT,
          certificateProfileName: process.env.AZURE_SIGNING_PROFILE,
          publisherName: process.env.AZURE_SIGNING_PUBLISHER,
      }
    : null;

const config = {
    extraResources: [
        "./assets/jsons/bs-versions.json",
        "./assets/jsons/patreons.json",
        "./assets/proto/song_details_cache_v1.proto"
    ],
    productName: "BSManager",
    appId: "io.bsmanager.bsmanager",
    asarUnpack: "**\\*.{node,dll}",
    files: [
        "dist/**/*",
        "node_modules",
        "package.json"
    ],
    afterSign: ".erb/scripts/notarize.js",
    afterPack: ".erb/scripts/after-pack.js",
    win: {
        signExecutable: !skipSigning,
        azureSignOptions: !skipSigning && azureSignOptions ? azureSignOptions : undefined,
        signtoolOptions: skipSigning || azureSignOptions
            ? null
            : {
                  signingHashAlgorithms: ["sha256"],
                  certificateSha1: "d55f8cda15bd9cba76ea796b9504860b16c7f46e",
              },
        target: [
            "nsis",
            "nsis-web"
        ],
        icon: "./build/icons/win/favicon.ico",
        extraResources: [
            "./build/icons/win",
            "./assets/scripts/*.exe"
        ],
    },
    linux: {
        syncDesktopName: true,
        target: [
            "deb",
            "rpm",
        ],
        icon: "./build/icons/png",
        category: "Utility;Game;",
        extraResources: [
            "./build/icons/png",
            "./assets/scripts/bs-downloader"
        ],
        protocols: {
            name: "BSManager",
            schemes: [
                "bsmanager",
                "beatsaver",
                "bsplaylist",
                "modelsaber",
                "web+bsmap",
            ],
        },
    },
    deb: {
        fpm: ["--after-install=build/after-install.sh"],
    },
    flatpak: {
        // Version of org.electronjs.Electron2.BaseApp
        baseVersion: "24.08",
        // Version of org.freedesktop.Platform
        runtimeVersion: "24.08",
        finishArgs: [
            // Wayland/X11 Rendering
            "--socket=wayland",
            "--socket=x11",
            "--share=ipc",
            // Open GL
            "--device=dri",
            // Audio output
            "--socket=pulseaudio",
            // Read/write home directory access
            "--filesystem=~/BSManager:create", // Default BSManager installation folder
            "--filesystem=~/.steam/steam/steamapps:ro", // for the libraryfolders.vdf
            "--filesystem=~/.steam/steam/steamapps/common:create", // Steam game folder
            "--filesystem=~/.steam/steam/steamapps/common/Beat Saber:create", // For installing mods/maps to original Beat Saber version
            "--filesystem=~/Desktop", // allow writing shortcuts to desktop
            "--filesystem=~/.steam/steam/userdata", // allow writing steam shortcuts
            // Allow BSManager to create the compat folder if it does not exist
            "--filesystem=~/.steam/steam/steamapps/compatdata/620980:create",
            // Allow communication with network
            "--share=network",
            // System notifications with libnotify
            "--talk-name=org.freedesktop.Notifications",
            "--talk-name=org.freedesktop.Flatpak",
        ]
    },
    directories: {
        app: "release/app",
        buildResources: "assets",
        output: "release/build",
    },
    publish: {
        provider: "github",
        owner: "Zagrios",
    },
    fileAssociations: [
        {
            ext: "bplist",
            description: "Beat Saber Playlist (BSManager)",
            icon: "./assets/bsm_file.ico",
            role: "Viewer",
        },
    ],
};

module.exports = config;
