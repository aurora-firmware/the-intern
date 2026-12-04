/**
 * The data of the scale checks of S-006 REQ-019: a daemon with many jobs, and a job whose lead holds thousands of
 * activity entries with long output. `test/web` checks what a page does with them and `test/perf` times it.
 */
import type { DaemonProcess } from "./daemon_process.ts";
import { scaled } from "./time_scale.ts";
import { until } from "./wait.ts";

export type ScaleJob = { id: string; number: string };
export type LongJob = ScaleJob & { lead: string };
type Entry = { id: string; kind: string };
type EntriesPage = { entries: Entry[]; next?: string };

/** The length of the tool result the lead of the `long-output` script gets. */
export const LONG_RESULT_BYTES = 1024 * 1024;
/** The `long-output` lead answers an input starting with this with text; any other input gets a long tool result. */
export const TEXT_ONLY = "text only: ";
/** The most entries one `conversations.entries` call returns (`MAX_ENTRIES_LIMIT` of the service). */
export const ENTRIES_PER_READ = 500;

const SETTLE_WAIT_MS = scaled(240_000);
const POLL_MS = 100;
const ENTRIES_PER_INPUT = 2;
// A long result adds the input, the call, the result, a compaction with its system entry, and the answer.
const ENTRIES_PER_LONG_RESULT = 6;

/** Creates `count` jobs through the service, in order. */
export async function createJobs(daemon: DaemonProcess, count: number): Promise<ScaleJob[]> {
    const jobs: ScaleJob[] = [];
    for (let index = 0; index < count; index++) {
        jobs.push((await daemon.invoke("jobs.create", { text: `job ${index}` })) as ScaleJob);
    }
    return jobs;
}

/** Every entry of the conversation, oldest first. */
export async function allEntries(daemon: DaemonProcess, conversationId: string): Promise<Entry[]> {
    const entries: Entry[] = [];
    let after: string | undefined;
    do {
        const page = (await daemon.invoke("conversations.entries", {
            conversationId,
            limit: ENTRIES_PER_READ,
            ...(after !== undefined && { after }),
        })) as EntriesPage;
        entries.push(...page.entries);
        after = page.next;
    } while (after !== undefined);
    return entries;
}

/** The ids of the conversation's newest entries, newest first, at most one read of `ENTRIES_PER_READ`. */
export async function newestEntryIds(daemon: DaemonProcess, conversationId: string): Promise<string[]> {
    const page = (await daemon.invoke("conversations.entries", {
        conversationId,
        order: "descending",
        limit: ENTRIES_PER_READ,
    })) as EntriesPage;
    return page.entries.map((entry) => entry.id);
}

const entryCount = async (daemon: DaemonProcess, conversationId: string) =>
    (await allEntries(daemon, conversationId)).length;

/** Waits until the conversation holds `entries` entries and `results` tool results and its newest entry is an answer. */
async function waitSettled(daemon: DaemonProcess, conversationId: string, entries: number, results = 0): Promise<void> {
    await until(
        `${conversationId} to settle at ${entries} entries`,
        async () => {
            const kinds = (await allEntries(daemon, conversationId)).map((entry) => entry.kind);
            const toolResults = kinds.filter((kind) => kind === "pi.tool-result").length;
            if (kinds.at(-1) === "pi.assistant" && kinds.length >= entries && toolResults >= results) return true;
            return undefined;
        },
        { timeoutMs: SETTLE_WAIT_MS, pollMs: POLL_MS },
    );
}

/** Submits an input to the conversation through the service. */
export async function submit(daemon: DaemonProcess, conversationId: string, requestId: string, content: string) {
    await daemon.invoke("conversations.submit", { conversationId, content, requestId });
}

/**
 * A job on a daemon of the `long-output` script whose lead holds the long tool result of its first answer, short
 * entries from inputs submitted through the service, and a second long tool result from an input without the
 * text-only marker, so a long result is among the newest entries, on the first page the Job page reads. It holds
 * `entries` entries in all.
 */
export async function buildLongJob(daemon: DaemonProcess, label: string, entries: number): Promise<LongJob> {
    const job = (await daemon.invoke("jobs.create", { text: `start ${label}` })) as ScaleJob;
    const detail = (await daemon.invoke("jobs.get", { job: job.id })) as { leadConversation: string };
    const lead = detail.leadConversation;
    await waitSettled(daemon, lead, 0, 1);
    // The first input after a long result also compacts, which adds entries the later ones don't.
    const beforeFirst = await entryCount(daemon, lead);
    await submit(daemon, lead, `${label}-first`, `${TEXT_ONLY}${label} first`);
    await waitSettled(daemon, lead, beforeFirst + ENTRIES_PER_INPUT);
    const shortEntries = entries - ENTRIES_PER_LONG_RESULT;
    while ((await entryCount(daemon, lead)) < shortEntries) {
        const before = await entryCount(daemon, lead);
        const inputs = Math.ceil((shortEntries - before) / ENTRIES_PER_INPUT);
        for (let index = 0; index < inputs; index++) {
            await submit(daemon, lead, `${label}-${before}-${index}`, `${TEXT_ONLY}${label} input ${before}-${index}`);
        }
        await waitSettled(daemon, lead, before + inputs * ENTRIES_PER_INPUT);
    }
    await submit(daemon, lead, `${label}-long`, `${label} wants a long result`);
    await waitSettled(daemon, lead, entries, 2);
    return { ...job, lead };
}
