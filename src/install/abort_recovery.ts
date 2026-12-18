/**
 * What `bob upgrade` and `bob rollback` do when a step fails while the old version is still the current one (S-010
 * REQ-006, REQ-009; ADR-012 decision 4, ADR-013 decision 4): put the files back as they were, start the old version
 * again and end the operation with an error that says what failed. Every recovery step records its own failure and goes
 * on, so no recovery error hides the one that started it. It imports only the installation modules and the daemon's
 * report file (ADR-005 decision 2).
 */
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { removeStartupReport } from "../daemon/startup_report.ts";
import { ROLLBACK_STEPS, UPGRADE_STEPS } from "./install_model.ts";
import { removeJournal, writeJournal } from "./operation_journal.ts";
import { readLink, switchLink } from "./program_layout.ts";
import { ServiceRefusedError, unhold } from "./service_manager.ts";
import type { Running } from "./upgrade_steps.ts";

const REMOVAL_PREFIX = ".staging-removed-";

/** The lock the failed step took, if it did. */
type Owner = { handle: { release(): Promise<void> } | null };

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Runs the work; a failure is added to `problems` as "<what>: <reason>" and answered with false. */
async function attempt(problems: string[], what: string, work: () => Promise<void>): Promise<boolean> {
    try {
        await work();
        return true;
    } catch (error) {
        problems.push(`${what}: ${messageOf(error)}`);
        return false;
    }
}

/** Renames the version folder aside before removing it, so a cut-off removal never leaves half a version folder. */
async function removeUnusedVersion(run: Running, version: string): Promise<void> {
    const { layout } = run.context;
    for (const which of ["current", "previous"] as const) {
        if ((await readLink(layout, which)) === version) return;
    }
    const aside = join(layout.root, `${REMOVAL_PREFIX}${version}-${process.pid}`);
    try {
        await rename(layout.versionDir(version), aside);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
    }
    await rm(aside, { recursive: true, force: true });
}

async function waitUntilRunning(run: Running): Promise<void> {
    const result = await run.context.waitForReady(run.record);
    if (!result.ready) throw new Error(`it isn't ready: ${result.report?.reason ?? "it wrote no startup report"}`);
}

/**
 * Recovers from the failure of `failure.step` and returns the error that ends the command. `owner` holds the owner
 * lock the failed run took. For an upgrade it first sets `previous` back when the failed step was the switch; for a
 * rollback it removes no version and no copy. The journal is rewritten to the start before anything is released, so a
 * process cut off during the recovery resumes from `held`.
 */
export async function recoverOldVersion(
    run: Running,
    owner: Owner,
    failure: { step: string; error: unknown },
): Promise<ServiceRefusedError> {
    const { context, record, dirs, journal } = run;
    const { layout } = context;
    const isUpgrade = journal.operation === "upgrade";
    const steps: readonly string[] = isUpgrade ? UPGRADE_STEPS : ROLLBACK_STEPS;
    const running = isUpgrade ? journal.from : journal.to;
    const manager = context.managerFor(record.platform);
    const what = `The ${journal.operation} failed at the step "${failure.step}": ${messageOf(failure.error)}.`;
    const problems: string[] = [];
    let isPreviousRestored = true;
    if (isUpgrade && failure.step === "switched") {
        isPreviousRestored = await attempt(problems, `Setting the previous version back failed`, () =>
            switchLink(layout, "previous", journal.previousBefore),
        );
    }
    journal.lastStep = null;
    // When this write fails the journal keeps its last step, which a resume handles; the restart goes on.
    await writeJournal(layout, journal).catch(() => undefined);
    const isReleased = await attempt(problems, "Releasing the service failed", async () => {
        if (steps.indexOf(failure.step) > steps.indexOf("stopped")) await removeStartupReport(dirs.stateDir);
        await owner.handle?.release();
        owner.handle = null;
        await unhold(layout);
    });
    if (!isReleased) {
        return new ServiceRefusedError(
            `${what} ${problems.map((problem) => `${problem}.`).join(" ")} The service is stopped; the next installation command resumes the ${journal.operation}.`,
        );
    }
    const isRunning = await attempt(problems, `Starting version ${running} again failed`, async () => {
        await manager.start(record);
        await waitUntilRunning(run);
    });
    // With `previous` out of place the journal and the new version stay, so the next installation command can resume.
    if (isPreviousRestored) {
        await attempt(problems, "Removing the journal failed", () => removeJournal(layout));
        if (isUpgrade) {
            await attempt(problems, `Removing version ${journal.to}, which isn't used, failed`, () =>
                removeUnusedVersion(run, journal.to),
            );
        }
    }
    const outcome = isRunning
        ? `Version ${running} is running again.`
        : `The service is not running; its log: ${manager.logCommand(record)}`;
    return new ServiceRefusedError([what, ...problems.map((problem) => `${problem}.`), outcome].join(" "));
}

/** The error of a rollback that failed after it began moving the database: nothing restarts, the next run continues. */
export function leftStoppedError(run: Running, step: string, error: unknown): ServiceRefusedError {
    return new ServiceRefusedError(
        `The ${run.journal.operation} failed at the step "${step}": ${messageOf(error)}. The service is stopped and held, and the ${run.journal.operation} is left unfinished; run \`bob ${run.journal.operation}\` again once the cause is fixed, and it continues.`,
    );
}
