import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentsComponent } from "../../src/agents/agents_component.ts";
import { createCoreApi } from "../../src/daemon/core_api.ts";
import type { ServiceContext } from "../../src/daemon/daemon.ts";
import { STEER_RECORD_KIND } from "../../src/host/steering.ts";

const SEAT = { role: "bob", model: null, workspace: "/work" };

function agentsWith(calls: unknown[]): Pick<AgentsComponent, "runtime"> {
    const runtime = {
        catalog: {
            get: (role: string) => (role === "bob" ? { name: role } : undefined),
            seatFor: (role: string, overrides: unknown) => {
                calls.push(["seatFor", role, overrides]);
                return SEAT;
            },
            addReferenceSource: (source: { name: string }) => calls.push(["role source", source.name]),
        },
        workspaces: {
            isRegistered: (path: string) => path === "/work",
            list: () => [
                { path: "/work", kind: "registered" },
                { path: "/bob-default", kind: "role_default", role: "bob" },
                { path: "/other-default", kind: "role_default", role: "other" },
            ],
            addReferenceSource: (source: { name: string }) => calls.push(["workspace source", source.name]),
        },
    };
    return { runtime: () => runtime } as unknown as Pick<AgentsComponent, "runtime">;
}

describe("the component API the daemon builds", () => {
    it("answers role and workspace questions from the agents component's catalog and registry", () => {
        const calls: unknown[] = [];
        const core = createCoreApi({} as ServiceContext, { agents: agentsWith(calls) });

        assert.equal(core.roles.exists("bob"), true);
        assert.equal(core.roles.exists("nobody"), false);
        assert.deepEqual(core.roles.seatFor("bob", { model: "m" }), SEAT);
        core.roles.addReferenceSource({ name: "schedules", referrersOf: () => [] });
        assert.equal(core.workspaces.isRegistered("/work"), true);
        assert.equal(core.workspaces.isRegistered("/elsewhere"), false);
        assert.deepEqual(core.workspaces.defaultsOf("bob"), ["/bob-default"]);
        core.workspaces.addReferenceSource({ name: "schedules", referrersOf: () => [] });
        assert.deepEqual(calls, [
            ["seatFor", "bob", { model: "m" }],
            ["role source", "schedules"],
            ["workspace source", "schedules"],
        ]);
    });

    it("reads the phase and the job store from the context when called, so it can be built before step 4", async () => {
        const context = { status: { phase: () => "starting" } } as unknown as ServiceContext;
        const core = createCoreApi(context, {});
        Object.assign(context, {
            status: { phase: () => "ready" },
            jobStore: { jobByKey: async (key: string) => ({ id: `job of ${key}` }) },
        });

        assert.equal(core.phase(), "ready");
        assert.deepEqual(await core.jobs.jobByKey("k"), { id: "job of k" });
    });

    it("finds the way in of the latest team member input in a conversation, over every page of its entries", async () => {
        const steer = (actor: object) => ({ kind: STEER_RECORD_KIND, data: { actor } });
        const pages = [
            { entries: [steer({ kind: "team_member", wayIn: "command line" })], next: "second" },
            {
                entries: [
                    steer({ kind: "team_member", wayIn: "web interface" }),
                    steer({ kind: "agent", conversationId: "c-2" }),
                    { kind: "pi.assistant", data: {} },
                ],
            },
        ];
        const readEntries = async (_id: string, page: { after?: string }) => pages[page.after === "second" ? 1 : 0];
        const core = createCoreApi({ host: { readEntries } } as unknown as ServiceContext, {});

        assert.equal(await core.conversations.latestWayIn("c-1"), "web interface");
    });

    it("refuses a role question or a job creation when the daemon was started without the core component", async () => {
        const core = createCoreApi({} as ServiceContext, {});

        assert.throws(() => core.roles.exists("bob"), /without the agents component/);
        await assert.rejects(
            core.jobs.create({ text: "a request" }, { actor: { kind: "team_member" } }),
            /without the jobs component/,
        );
    });
});
