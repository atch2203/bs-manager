import { startOAuthLoopback } from "main/services/instance-sync/oauth-loopback";

describe("OAuth loopback", () => {
    it("listens on 127.0.0.1 and returns the code and state of the redirect", async () => {
        const loopback = await startOAuthLoopback();
        expect(loopback.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

        const waiting = loopback.waitForCallback(5000);
        const res = await fetch(`${loopback.redirectUri}/?code=abc&state=xyz`);

        expect(await waiting).toEqual({ code: "abc", state: "xyz", error: undefined });
        expect(await res.text()).toContain("BS Manager");
        loopback.close();
    });

    it("reports an error redirect", async () => {
        const loopback = await startOAuthLoopback();
        const waiting = loopback.waitForCallback(5000);
        await fetch(`${loopback.redirectUri}/?error=access_denied&state=xyz`);

        expect((await waiting).error).toBe("access_denied");
        loopback.close();
    });

    it("ignores unrelated requests such as favicon", async () => {
        const loopback = await startOAuthLoopback();
        const waiting = loopback.waitForCallback(5000);
        await fetch(`${loopback.redirectUri}/favicon.ico`);
        await fetch(`${loopback.redirectUri}/?code=c&state=s`);

        expect((await waiting).code).toBe("c");
        loopback.close();
    });

    it("times out", async () => {
        const loopback = await startOAuthLoopback();

        await expect(loopback.waitForCallback(50)).rejects.toThrow("timed out");
        loopback.close();
    });
});
