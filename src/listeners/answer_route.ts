/**
 * The answer file route `GET /jobs/<job>/answer/<n>` of the network listener (S-003 REQ-017; ADR-016 decision 4): the
 * kept copy of file `<n>` of a Done job's answer, read by `jobs.answer.read` through the catalogue and sent as a file
 * attachment. The route writes no temporary copy, takes no slot and checks no free space.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline, Readable } from "node:stream";
import type { Logger } from "../daemon/logger.ts";
import type { AnswerFileRead } from "../jobs/job_store.ts";
import { type Caller, type Catalogue, type ObservedDetails, ServiceError } from "../service/operations.ts";
import { type Fallback, STATUS_BY_CODE, type WayIn } from "./http_front.ts";

const ANSWER_PATH = /^\/jobs\/([^/]+)\/answer\/([^/]*)$/;
const POSITION = /^[1-9][0-9]*$/;
const NOT_ASCII_NAME_CHARACTER = /[^A-Za-z0-9._ -]/gu;
const RESERVED_BY_RFC_5987 = /['()*]/g;

export type AnswerRouteOptions = {
    /** The catalogue call the route makes; the network listener passes the catalogue's own. */
    invoke: Catalogue["invoke"];
    wayIn: WayIn;
    /** The TCP peer's address and port. */
    observe(req: IncomingMessage): ObservedDetails;
    logger: Logger;
};

export type AnswerRoute = Fallback & {
    /** Destroys every response still running and resolves once each has closed. */
    stopDownloads(): Promise<void>;
};

type Target = { job: string; file: number };

/** The job reference and file position the request names; a path of the route's shape that names none gets `not_found`. */
function targetOf(req: IncomingMessage): Target | "not_a_file" | undefined {
    if (req.method !== "GET" || !URL.canParse(req.url ?? "/", "http://front.invalid")) return undefined;
    const match = ANSWER_PATH.exec(new URL(req.url ?? "/", "http://front.invalid").pathname);
    if (match === null) return undefined;
    const [, rawJob, rawFile] = match as unknown as [string, string, string];
    if (!POSITION.test(rawFile)) return "not_a_file";
    try {
        return { job: decodeURIComponent(rawJob), file: Number(rawFile) };
    } catch {
        return "not_a_file";
    }
}

function sendError(res: ServerResponse, error: ServiceError): void {
    const text = JSON.stringify({ error: { code: error.code, message: error.message } });
    res.writeHead(STATUS_BY_CODE[error.code], {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(text),
    });
    res.end(text);
}

function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function contentDisposition(name: string): string {
    const ascii = name.replace(NOT_ASCII_NAME_CHARACTER, "_");
    const encoded = encodeURIComponent(name).replace(
        RESERVED_BY_RFC_5987,
        (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

async function serveFile(options: AnswerRouteOptions, req: IncomingMessage, res: ServerResponse, target: Target) {
    const observed = options.observe(req);
    const caller: Caller = { actor: { kind: "team_member", wayIn: options.wayIn, observed } };
    let file: AnswerFileRead;
    let number: string;
    try {
        file = (await options.invoke("jobs.answer.read", target, caller)) as AnswerFileRead;
        // The reference in the URL may be the job's ID; the log line names the job by its short number.
        number = ((await options.invoke("jobs.get", { job: target.job }, caller)) as { number: string }).number;
    } catch (error) {
        if (error instanceof ServiceError) return sendError(res, error);
        options.logger.error("answer file read failed", { error: describeError(error) });
        return sendError(
            res,
            new ServiceError("internal", "The file could not be read; the daemon's log names the cause"),
        );
    }
    options.logger.info("answer file download", {
        wayIn: options.wayIn,
        remoteAddress: observed.remoteAddress ?? "",
        remotePort: observed.remotePort ?? 0,
        job: number,
        file: file.name,
    });
    res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": file.size,
        "cache-control": "no-store",
        "content-disposition": contentDisposition(file.name),
    });
    // A failure after the first byte destroys the response, which closes the connection short of its length.
    pipeline(Readable.from(file.content), res, (failure) => {
        if (failure) options.logger.error("answer file download cut short", { error: describeError(failure) });
    });
}

/** Creates the route as a fallback of the HTTP front: it answers `GET /jobs/<job>/answer/<n>` and declines the rest. */
export function createAnswerRoute(options: AnswerRouteOptions): AnswerRoute {
    const running = new Set<ServerResponse>();
    const route: Fallback = async (req, res) => {
        const target = targetOf(req);
        if (target === undefined) return false;
        if (target === "not_a_file") {
            sendError(res, new ServiceError("not_found", "The answer holds no such file"));
            return true;
        }
        running.add(res);
        res.once("close", () => running.delete(res));
        await serveFile(options, req, res, target);
        return true;
    };
    return Object.assign(route, {
        stopDownloads: async () => {
            const closing = [...running].map(
                (res) => new Promise<void>((resolve) => (res.closed ? resolve() : res.once("close", () => resolve()))),
            );
            for (const res of running) res.destroy();
            await Promise.all(closing);
        },
    });
}
