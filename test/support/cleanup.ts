/**
 * Cleanup of what tests create. A fixture that makes something to undo, such as a hermetic directory, a daemon or a
 * fake server, registers how to undo it with `deferCleanup`, so a test file writes no cleanup of its own.
 *
 * The lifetime follows where the fixture is called:
 *
 * - inside a test, or a `beforeEach` hook: until the test ends;
 * - at the top of a file, in a `before` hook, or inside `keepForFile`: until the file ends.
 *
 * Cleanups run last registered first, so a daemon stops before the directories it runs in are removed. Every cleanup
 * runs even when one fails, and the failures are then thrown, which fails the test, or the file.
 *
 * A test's cleanups run in one `t.after` hook, which node:test runs after the `afterEach` hooks, so a file's
 * `afterEach` that releases held answers or restores a mock runs before the daemon stops.
 *
 * The tests of a file must run one at a time, node:test's default: a test that begins while another runs fails.
 * Outside node:test (the live checks, the usability review) nothing is registered and the script cleans up itself.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { after, beforeEach } from "node:test";

export type Cleanup = () => unknown;

/** Whether this process runs test files: a test file run directly, its child of `node --test`, or one process. */
const isTestProcess = /\.test\.[cm]?[jt]s$/.test(process.argv[1] ?? "") || process.execArgv.includes("--test");

const fileCleanups: Cleanup[] = [];
let testCleanups: Cleanup[] | undefined;
const fileLifetime = new AsyncLocalStorage<true>();

async function runCleanups(cleanups: Cleanup[]): Promise<void> {
    const failures: unknown[] = [];
    for (const cleanup of cleanups.splice(0).reverse()) {
        try {
            await cleanup();
        } catch (error) {
            failures.push(error);
        }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, `${failures.length} cleanups failed`);
}

if (isTestProcess) {
    beforeEach((context) => {
        if (testCleanups !== undefined) {
            throw new Error("A test began while another ran: the cleanup of test fixtures needs one test at a time");
        }
        if (!("after" in context)) throw new Error("beforeEach was given no test context");
        const cleanups: Cleanup[] = [];
        testCleanups = cleanups;
        context.after(async () => {
            testCleanups = undefined;
            await runCleanups(cleanups);
        });
    });
    after(() => runCleanups(fileCleanups));
}

/**
 * Runs `cleanup` when the current test ends, or, outside a test or inside `keepForFile`, when the file ends. Answers
 * false outside node:test, where nothing runs it.
 */
export function deferCleanup(cleanup: Cleanup): boolean {
    if (!isTestProcess) return false;
    const cleanups = fileLifetime.getStore() ? fileCleanups : (testCleanups ?? fileCleanups);
    cleanups.push(cleanup);
    return true;
}

/** Runs `create` so that what the fixtures make in it lasts until the file ends, such as a rig the tests share. */
export function keepForFile<T>(create: () => Promise<T>): Promise<T> {
    return fileLifetime.run(true, create);
}

/**
 * Settles as `work` does, or rejects when it takes longer than `boundMs`. The bound's timer is cleared as soon as the
 * wait ends, so it never keeps the test process alive. `what` may be a function, which is called only when the bound
 * passes, so that the message can show the state then, such as the output of a child process.
 */
export async function within<T>(work: Promise<T>, boundMs: number, what: string | (() => string)): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
            () => reject(new Error(`${typeof what === "function" ? what() : what} took longer than ${boundMs} ms`)),
            boundMs,
        );
    });
    try {
        return await Promise.race([work, bound]);
    } finally {
        clearTimeout(timer);
    }
}
