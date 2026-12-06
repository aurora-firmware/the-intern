/**
 * Keeps the keyboard focus where a team member is working when a part of a page turns from reading to editing and
 * back. Edit draws a form in place of the button pressed, and Save or Cancel draws the button again, so without this
 * the focus falls to the page's body.
 */
import type { RefObject } from "preact";
import { useEffect, useRef } from "preact/hooks";

/**
 * When `isEditing` turns true, focuses the first element inside `container` that `editTarget` selects; when it turns
 * false again, focuses the one `readTarget` selects, the Edit button. The first drawing moves no focus.
 */
export const useEditFocus = (
    isEditing: boolean,
    container: RefObject<HTMLElement | null>,
    editTarget: string,
    readTarget: string,
): void => {
    const wasEditing = useRef(isEditing);
    useEffect(() => {
        if (wasEditing.current === isEditing) return;
        wasEditing.current = isEditing;
        const target = container.current?.querySelector(isEditing ? editTarget : readTarget);
        if (target instanceof HTMLElement) target.focus();
    }, [isEditing, container, editTarget, readTarget]);
};
