/**
 * The free-space check of `bob upgrade` and `bob rollback` (S-010 REQ-006, REQ-009): the command refuses before it stops
 * the service when the state directory's file system can't hold the copy it is about to write. It imports only Node
 * modules (ADR-005 decision 2).
 */
import { stat, statfs } from "node:fs/promises";

/** Reads the free bytes of the file system holding the folder; `statfs` by default, replaced in a test. */
export type ReadFreeSpace = (folder: string) => Promise<number>;

export type FreeSpaceShortage = { needed: number; free: number };

async function freeBytesOf(folder: string): Promise<number> {
    const info = await statfs(folder);
    return info.bavail * info.bsize;
}

/** The size of the file, 0 when there is none. */
export async function fileSize(path: string): Promise<number> {
    try {
        return (await stat(path)).size;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
        throw error;
    }
}

/**
 * The shortage when fewer bytes are free than `needed` plus the `-wal` file's size, with no margin; null when there is
 * room, or when the free space can't be read (the command goes on, as the copy then fails on its own).
 */
export async function checkFreeSpace(input: {
    stateDir: string;
    needed: number;
    wal: number;
    readFreeSpace?: ReadFreeSpace;
}): Promise<FreeSpaceShortage | null> {
    const needed = input.needed + input.wal;
    let free: number;
    try {
        free = await (input.readFreeSpace ?? freeBytesOf)(input.stateDir);
    } catch {
        return null;
    }
    return free < needed ? { needed, free } : null;
}

/** The refusal's text, saying what was checked and that nothing was changed. */
export function describeShortage(command: string, stateDir: string, shortage: FreeSpaceShortage): string {
    return `Can't ${command}: it needs ${shortage.needed} bytes free in ${stateDir} for the copy of the database, and ${shortage.free} are free. Free some space and run it again; nothing was changed.`;
}
