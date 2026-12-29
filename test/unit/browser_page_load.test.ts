import { test } from "node:test";
import { pageLoadAction } from "../support/browser.ts";

const CHANGED = "net::ERR_NETWORK_CHANGED";

for (const resourceType of ["document", "script", "stylesheet"]) {
    test(`a page load that lost a ${resourceType} to a network change is loaded again, twice at most`, (t) => {
        const failures = [{ resourceType, errorText: CHANGED }];
        t.assert.deepEqual(
            [1, 2, 3].map((load) => pageLoadAction(failures, load)),
            ["reload", "reload", "fail"],
        );
    });
}

test("a page load with no failed request, another error or another kind of request is kept", (t) => {
    t.assert.equal(pageLoadAction([], 1), "keep");
    t.assert.equal(pageLoadAction([{ resourceType: "script", errorText: "net::ERR_CONNECTION_REFUSED" }], 1), "keep");
    t.assert.equal(pageLoadAction([{ resourceType: "fetch", errorText: CHANGED }], 1), "keep");
});
