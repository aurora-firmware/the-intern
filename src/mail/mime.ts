import { randomUUID } from "node:crypto";
import MailComposer from "nodemailer/lib/mail-composer";
import PostalMime, { type Address } from "postal-mime";
import { htmlToText } from "./html_text.ts";

export type ParsedAttachment = {
    filename: string | null;
    contentType: string;
    size: number;
    content: Uint8Array;
};

export type ParsedMessage = {
    messageId: string | null;
    inReplyTo: string | null;
    references: string[];
    from: string | null;
    to: string[];
    cc: string[];
    subject: string;
    date: string | null;
    /** The value of its `Auto-Submitted` header (RFC 3834). */
    autoSubmitted: string | null;
    text: string;
    attachments: ParsedAttachment[];
};

export type ComposeAttachment = { filename: string; contentType: string; content: Uint8Array };

export type ComposeInput = {
    from: string;
    to: string[];
    subject: string;
    text: string;
    attachments?: ComposeAttachment[];
    inReplyTo?: string;
    references?: string[];
    /** Adds `Auto-Submitted: auto-generated`, so an automatic responder leaves the message alone. */
    autoSubmitted?: boolean;
};

const addressesOf = (addresses: Address[] | undefined): string[] =>
    (addresses ?? []).flatMap((entry) =>
        entry.group === undefined ? [entry.address] : entry.group.map((m) => m.address),
    );

const bytesOf = (content: string | ArrayBuffer | Uint8Array): Uint8Array =>
    typeof content === "string" ? Buffer.from(content, "utf8") : new Uint8Array(content);

const REFERENCE_PATTERN = /<[^<>\s]+>/g;

export const parseMessage = async (raw: Uint8Array | string): Promise<ParsedMessage> => {
    const email = await PostalMime.parse(raw);
    const text = email.text ?? (email.html === undefined ? "" : htmlToText(email.html));
    return {
        messageId: email.messageId ?? null,
        inReplyTo: email.inReplyTo ?? null,
        references: email.references?.match(REFERENCE_PATTERN) ?? [],
        from: addressesOf(email.from === undefined ? undefined : [email.from])[0] ?? null,
        to: addressesOf(email.to),
        cc: addressesOf(email.cc),
        subject: email.subject ?? "",
        date: email.date ?? null,
        autoSubmitted: email.headers.find((header) => header.key === "auto-submitted")?.value ?? null,
        text,
        attachments: email.attachments.map((attachment) => {
            const content = bytesOf(attachment.content);
            return {
                filename: attachment.filename,
                contentType: attachment.mimeType,
                size: content.byteLength,
                content,
            };
        }),
    };
};

/**
 * Parses an email, or stands in for one the parser refuses (too deeply nested, headers too large): no sender, no
 * thread and no attachments, and a text that says why. The caller keeps the raw bytes, so nothing is lost.
 */
export const parseOrUnreadable = async (raw: Uint8Array | string): Promise<ParsedMessage> => {
    try {
        return await parseMessage(raw);
    } catch (error) {
        const reason = error instanceof Error ? error.message : "the parser refused it";
        return {
            messageId: null,
            inReplyTo: null,
            references: [],
            from: null,
            to: [],
            cc: [],
            subject: "",
            date: null,
            autoSubmitted: null,
            text: `This email could not be read: ${reason}. The saved message holds it as received.`,
            attachments: [],
        };
    }
};

const domainOf = (address: string): string => {
    const at = address.lastIndexOf("@");
    if (at < 0 || at === address.length - 1) {
        throw new Error(`Cannot compose a message from "${address}": the sender address has no domain.`);
    }
    return address.slice(at + 1);
};

/** Composes a message once; the same bytes go to SMTP, to Sent and to Drafts. */
export const composeMessage = async (input: ComposeInput): Promise<{ raw: Buffer; messageId: string }> => {
    const messageId = `<${randomUUID()}@${domainOf(input.from)}>`;
    const composer = new MailComposer({
        from: input.from,
        to: input.to,
        subject: input.subject,
        text: input.text,
        messageId,
        inReplyTo: input.inReplyTo,
        references: input.references,
        ...(input.autoSubmitted === true && { headers: { "Auto-Submitted": "auto-generated" } }),
        attachments: input.attachments?.map((attachment) => ({
            filename: attachment.filename,
            contentType: attachment.contentType,
            content: Buffer.from(attachment.content),
        })),
        disableFileAccess: true,
        disableUrlAccess: true,
    });
    const raw = await composer.compile().build();
    return { raw, messageId };
};
