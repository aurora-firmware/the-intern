/** The Usage report's rows (S-006 REQ-027): what each conversation is called, and the sums of its figures. */

/** What `conversations.get` says about a conversation, as the name needs it. `role` is `null` for a seat with none. */
export type ConversationFacts = {
    id: string;
    isFrontDesk: boolean;
    jobId: string | null;
    isLead: boolean;
    role: string | null;
};

/** A row's name; `job` is present when the conversation belongs to a job, with the job's address. */
export type ConversationName = { text: string; job?: { number: string; href: string } };

/** One model's or tool's figures, as `usage.list` gives them. */
export type UsageFigures = { input: number; output: number; totalTokens: number; cost: { total: number } };

const withRole = (text: string, role: string | null): string => (role === null ? text : `${text} · ${role}`);

/** Names a conversation by what it belongs to; `jobNumber` is its job's short number, read with `jobs.get`. */
export const conversationName = (facts: ConversationFacts, jobNumber: string | null): ConversationName => {
    if (facts.isFrontDesk) {
        return { text: "Front desk" };
    }
    if (facts.jobId === null || jobNumber === null) {
        return { text: withRole(`Conversation ${facts.id}`, facts.role) };
    }
    const kind = facts.isLead ? "lead" : "invoked";
    return {
        text: withRole(`${jobNumber} ${kind}`, facts.role),
        job: { number: jobNumber, href: `#/jobs/${jobNumber}` },
    };
};

/** Sums a conversation's tokens in, tokens out and cost over its models and tools. */
export const rowTotals = (usage: {
    models: Record<string, UsageFigures>;
    tools: Record<string, UsageFigures>;
}): { input: number; output: number; cost: number } => {
    const totals = { input: 0, output: 0, cost: 0 };
    for (const figures of [...Object.values(usage.models), ...Object.values(usage.tools)]) {
        totals.input += figures.input;
        totals.output += figures.output;
        totals.cost += figures.cost.total;
    }
    return totals;
};
