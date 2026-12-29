/**
 * Tabs (S-006 REQ-020): a tab list whose tabs show one panel each. The arrow keys, Home and End move between tabs and
 * show the tab they reach; only the shown tab is in the Tab order. Every panel stays drawn, hidden while its tab isn't
 * shown, so what it follows live keeps up and its text is there when the team member comes back to it. A page whose
 * tabs have addresses passes `shown` and `onShow`, and shows the tab its address names.
 */
import { type ComponentChildren, h } from "preact";
import { useRef, useState } from "preact/hooks";

export type Tab = { id: string; title: string; panel: ComponentChildren };

const NEXT_KEYS: Readonly<Record<string, (index: number, count: number) => number>> = {
    ArrowRight: (index, count) => (index + 1) % count,
    ArrowLeft: (index, count) => (index - 1 + count) % count,
    Home: () => 0,
    End: (_index, count) => count - 1,
};

export const Tabs = ({
    label,
    tabs,
    className,
    shown: shownByPage,
    onShow,
}: {
    label: string;
    tabs: readonly Tab[];
    className?: string;
    /** The tab to show, when the page decides it; the tab list keeps its own choice otherwise. */
    shown?: string;
    /** Called with the tab a team member picks, when the page decides which tab shows. */
    onShow?: (id: string) => void;
}) => {
    const [shownHere, setShownHere] = useState(tabs[0]?.id ?? "");
    const shown = shownByPage ?? shownHere;
    const setShown = onShow ?? setShownHere;
    const list = useRef<HTMLDivElement>(null);
    const onKeyDown = (event: KeyboardEvent) => {
        const move = NEXT_KEYS[event.key];
        if (move === undefined) return;
        event.preventDefault();
        const index = tabs.findIndex((tab) => tab.id === shown);
        const next = tabs[move(Math.max(index, 0), tabs.length)];
        if (next === undefined) return;
        setShown(next.id);
        list.current?.querySelector<HTMLElement>(`#tab-${next.id}`)?.focus();
    };
    return h(
        "section",
        { class: className === undefined ? "tabs" : `tabs ${className}` },
        h(
            "div",
            { class: "tab-list", role: "tablist", "aria-label": label, ref: list, onKeyDown },
            ...tabs.map((tab) =>
                h(
                    "button",
                    {
                        type: "button",
                        role: "tab",
                        id: `tab-${tab.id}`,
                        key: tab.id,
                        "aria-selected": tab.id === shown ? "true" : "false",
                        "aria-controls": `tabpanel-${tab.id}`,
                        tabIndex: tab.id === shown ? 0 : -1,
                        onClick: () => setShown(tab.id),
                    },
                    tab.title,
                ),
            ),
        ),
        ...tabs.map((tab) =>
            h(
                "div",
                {
                    class: "tab-panel",
                    role: "tabpanel",
                    id: `tabpanel-${tab.id}`,
                    key: tab.id,
                    "aria-labelledby": `tab-${tab.id}`,
                    tabIndex: 0,
                    hidden: tab.id !== shown,
                },
                tab.panel,
            ),
        ),
    );
};
