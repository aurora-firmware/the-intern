import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { completeSimple, streamSimple } from "@earendil-works/pi-ai/compat";
import { createFakeModel, type FakeReply, type FakeTimer, type FakeTranscript } from "../support/fake_model.ts";

type FakeModel = ReturnType<typeof createFakeModel>;
const created: FakeModel[] = [];

type DelayMs = (transcript: FakeTranscript) => number;

function makeModel(
    reply: (transcript: FakeTranscript) => FakeReply,
    delayMs?: DelayMs,
    options: { timer?: FakeTimer } = {},
): FakeModel {
    const fake = createFakeModel(reply, delayMs ? { delayMs, ...options } : undefined);
    created.push(fake);
    return fake;
}

async function ask(fake: FakeModel, text: string): Promise<string> {
    const answer = await completeSimple(fake.getModel(), {
        messages: [{ role: "user", content: text, timestamp: 0 }],
    });
    return answer.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

const describeTranscript = (transcript: FakeTranscript): string =>
    transcript.map((entry) => `${entry.role}:${entry.text}`).join("|");

afterEach(() => {
    for (const fake of created.splice(0)) fake.unregister();
});

describe("createFakeModel", () => {
    it("answers with the reply function applied to the transcript", async () => {
        const fake = makeModel(describeTranscript);
        assert.equal(await ask(fake, "hello"), "user:hello");
    });

    it("returns identical answers when the same transcript is sent twice", async () => {
        const fake = makeModel(describeTranscript);
        assert.equal(await ask(fake, "same"), await ask(fake, "same"));
    });

    it("keeps answering after many calls instead of running out of scripted replies", async () => {
        const fake = makeModel(describeTranscript);
        for (let call = 0; call < 5; call++) await ask(fake, "again");
        assert.equal(await ask(fake, "again"), "user:again");
    });

    it("returns the same answer from a new model after the first is discarded", async () => {
        const reply = describeTranscript;
        const first = makeModel(reply);
        const before = await ask(first, "restart me");
        first.unregister();
        const second = makeModel(reply);
        assert.equal(await ask(second, "restart me"), before);
    });

    it("gives different answers for different transcripts", async () => {
        const fake = makeModel(describeTranscript);
        assert.notEqual(await ask(fake, "one"), await ask(fake, "two"));
    });
});

describe("createFakeModel tool calls", () => {
    const callEcho = (): FakeReply => ({ toolCall: { name: "echo", arguments: { word: "hi" } } });

    function toolCallsIn(answer: Awaited<ReturnType<typeof completeSimple>>) {
        return answer.content.flatMap((block) => (block.type === "toolCall" ? [block] : []));
    }

    it("answers with an assistant message that calls the tool when reply returns a toolCall", async () => {
        const fake = makeModel(callEcho);
        const answer = await completeSimple(fake.getModel(), {
            messages: [{ role: "user", content: "go", timestamp: 0 }],
        });
        const calls = toolCallsIn(answer);
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.name, "echo");
        assert.deepEqual(calls[0]?.arguments, { word: "hi" });
        assert.equal(answer.stopReason, "toolUse");
    });

    it("answers with text after the tool when the transcript ends in a toolResult", async () => {
        const fake = makeModel((transcript) =>
            transcript.at(-1)?.role === "toolResult" ? `done:${transcript.at(-1)?.text}` : callEcho(),
        );
        const answer = await completeSimple(fake.getModel(), {
            messages: [
                { role: "user", content: "go", timestamp: 0 },
                {
                    role: "toolResult",
                    toolCallId: "call-1",
                    toolName: "echo",
                    content: [{ type: "text", text: "hi" }],
                    isError: false,
                    timestamp: 0,
                },
            ],
        });
        assert.equal(toolCallsIn(answer).length, 0);
        assert.deepEqual(answer.content, [{ type: "text", text: "done:hi" }]);
    });

    it("gives the same tool call from a new model with the same reply and transcript", async () => {
        const context = { messages: [{ role: "user" as const, content: "go", timestamp: 0 }] };
        const first = makeModel(callEcho);
        const before = toolCallsIn(await completeSimple(first.getModel(), context));
        first.unregister();
        const second = makeModel(callEcho);
        const after = toolCallsIn(await completeSimple(second.getModel(), context));
        assert.equal(before.length, 1);
        assert.deepEqual(after, before);
    });
});

/** A timer the test controls: it records each timer the fake model sets and fires one only when told to. */
function controlledTimer() {
    const set: { ms: number; fire: () => void; isStopped: boolean }[] = [];
    const firstSet = Promise.withResolvers<void>();
    const timer: FakeTimer = (callback, ms) => {
        const entry = { ms, fire: callback, isStopped: false };
        set.push(entry);
        firstSet.resolve();
        return () => {
            entry.isStopped = true;
        };
    };
    return { timer, set, firstSet: firstSet.promise };
}

/**
 * A timer that records each timer the fake model sets and fires it on the next microtask, so a test that expects no
 * timer fails on its assertion instead of waiting for an answer that never comes.
 */
function recordingTimer() {
    const set: number[] = [];
    const timer: FakeTimer = (callback, ms) => {
        set.push(ms);
        queueMicrotask(callback);
        return () => {};
    };
    return { timer, set };
}

describe("createFakeModel delay", () => {
    const context = { messages: [{ role: "user" as const, content: "slow", timestamp: 0 }] };

    it("holds the answer back until a timer of delayMs fires", async () => {
        const { timer, set, firstSet } = controlledTimer();
        const fake = makeModel(describeTranscript, () => 80, { timer });
        let isAnswered = false;
        const pending = completeSimple(fake.getModel(), context).then((answer) => {
            isAnswered = true;
            return answer;
        });
        await firstSet;
        assert.deepEqual(
            set.map((entry) => entry.ms),
            [80],
        );
        // A request to a model without delay, started later, runs to its end: an answer not held back would have come
        // first.
        assert.equal(await ask(makeModel(describeTranscript), "fast"), "user:fast");
        assert.equal(isAnswered, false, "the answer arrived before its delay timer fired");
        set[0]?.fire();
        const answer = await pending;
        assert.equal(answer.stopReason, "stop");
    });

    it("answers without setting a timer when delayMs returns zero", async () => {
        const { timer, set } = recordingTimer();
        const fake = makeModel(describeTranscript, () => 0, { timer });
        assert.equal(await ask(fake, "slow"), "user:slow");
        assert.deepEqual(set, []);
    });

    it("ends the response as aborted and stops the timer when the request is aborted during the delay", async () => {
        const { timer, set, firstSet } = controlledTimer();
        const fake = makeModel(describeTranscript, () => 60_000, { timer });
        const controller = new AbortController();
        const pending = completeSimple(fake.getModel(), context, { signal: controller.signal });
        await firstSet;
        controller.abort();
        const answer = await pending;
        assert.equal(answer.stopReason, "aborted");
        assert.equal(set[0]?.isStopped, true);
    });

    it("applies delayMs to the transcript of each request", async () => {
        const { timer, set } = recordingTimer();
        const fake = makeModel(describeTranscript, (transcript) => (transcript[0]?.text === "slow" ? 80 : 0), {
            timer,
        });
        await ask(fake, "fast");
        assert.deepEqual(set, [], "the fast request set a delay timer");
        await ask(fake, "slow");
        assert.deepEqual(set, [80]);
    });

    it("streams only the first piece of text until the stream gate opens, then the whole answer", async () => {
        const gate = Promise.withResolvers<void>();
        const firstPiece = Promise.withResolvers<void>();
        const fake = createFakeModel(() => "a long enough answer to stream in several pieces", {
            streamGate: gate.promise,
        });
        created.push(fake);
        const stream = streamSimple(fake.getModel(), { messages: [{ role: "user", content: "go", timestamp: 0 }] });
        const partials: string[] = [];
        const reading = (async () => {
            for await (const event of stream) {
                if (event.type !== "text_delta") continue;
                const [block] = event.partial.content;
                partials.push(block?.type === "text" ? block.text : "");
                firstPiece.resolve();
            }
        })();

        await firstPiece.promise;
        // The same answer without a gate, started later, streams to its end: a stream that didn't wait for the gate
        // would have sent its other pieces by then.
        const reference = makeModel(() => "a long enough answer to stream in several pieces");
        await completeSimple(reference.getModel(), { messages: [{ role: "user", content: "go", timestamp: 0 }] });
        assert.equal(partials.length, 1, "the stream waits after its first piece");
        assert.ok(
            partials[0] !== undefined && "a long enough answer to stream in several pieces".startsWith(partials[0]),
        );
        assert.notEqual(partials[0], "a long enough answer to stream in several pieces");
        gate.resolve();
        await reading;

        const answer = await stream.result();
        assert.equal(
            answer.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
            "a long enough answer to stream in several pieces",
        );
    });
});
