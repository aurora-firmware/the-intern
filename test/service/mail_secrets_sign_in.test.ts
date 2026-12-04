/**
 * The sign-in step of the mail secrets scenario (B-080, S-009 AC-020.1): `signInGoogle` returns with intake watching the
 * Google account, even when the daemon's first login check ran before the fake mail server knew the stored token and so
 * left the account failing. The order is forced: the first token the helper hands the server is held back until the
 * login check has failed.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createAccounts, signInGoogle, startWorld } from "../support/mail_secrets_world.ts";
import { scaled } from "../support/time_scale.ts";
import { until } from "../support/wait.ts";

describe("signInGoogle leaves intake watching both inboxes (B-080)", () => {
    it("returns with intake watching both inboxes after a first login check that failed", {
        timeout: scaled(180_000),
    }, async () => {
        const world = await startWorld();
        await createAccounts(world);
        const acceptStoredToken = world.acceptStoredToken;
        let isHeldBack = false;
        world.acceptStoredToken = async (name) => {
            if (isHeldBack) return acceptStoredToken(name);
            isHeldBack = true;
            await until("the first login check to fail", async () => (await world.statusOf(name)) === "failing", {
                timeoutMs: scaled(30_000),
            });
        };

        await signInGoogle(world);

        assert.equal(await world.statusOf("gmail"), "ready");
        assert.equal((world.log.join("").match(/mail intake watching/g) ?? []).length, 2);
    });
});
