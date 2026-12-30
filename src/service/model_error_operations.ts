/** The check of the connection (S-002 REQ-024, ADR-019 decision 4): a team member asks for it, and no timer does. */
import type { ServiceContext } from "../daemon/daemon.ts";
import type { ModelCheckResult } from "../models/model_errors.ts";
import { defineOperation, type Operation } from "./operations.ts";

const check = defineOperation<ServiceContext, Record<string, never>, ModelCheckResult>({
    name: "models.check",
    kind: "control",
    parse: () => ({}),
    run: (ctx) => ctx.modelErrors.check(),
});

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous operations cannot share a narrower type
export const modelErrorOperations: Operation<ServiceContext, any, any>[] = [check];
