import { h } from "preact";

/** The refusal's `message` from the text the frame loaded; a text that doesn't parse, such as an error page, gives `fallback`. */
export const refusalMessageOf = (text: string | null | undefined, fallback: string): string => {
    try {
        const message = (JSON.parse(text ?? "") as { error?: { message?: unknown } }).error?.message;
        return typeof message === "string" ? message : fallback;
    } catch {
        return fallback;
    }
};

/**
 * A download through a hidden same-origin frame at `path`, so the browser's download manager writes the file and the
 * page holds none of it. A refusal has no `Content-Disposition`, so the frame loads it and fires `load`; a download
 * fires nothing, and `onRefusal` gets the text it loaded for `refusalMessageOf` to read. The frame shows while `attempt` is above 0, and each new `attempt` loads a fresh one.
 */
export const FrameDownload = (props: { path: string; attempt: number; onRefusal: (message: string) => void }) =>
    props.attempt > 0
        ? h("iframe", {
              key: props.attempt,
              src: props.path,
              hidden: true,
              title: "Download",
              onLoad: (event: Event) => {
                  const frame = event.currentTarget as HTMLIFrameElement;
                  props.onRefusal(frame.contentDocument?.body?.textContent ?? "");
              },
          })
        : null;
