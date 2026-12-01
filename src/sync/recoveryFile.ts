// A recovery attachment opens as Markdown in Obsidian while the collection
// keeps its exact bytes outside the record list and type validation.
export const RECOVERY_EXTENSION = "mdbase-conflict";
export const RECOVERY_FOLDER = "mdbase recovery";

export const isRecoveryFile = (path: string): boolean => path.endsWith(`.${RECOVERY_EXTENSION}`);
