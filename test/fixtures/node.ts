import { realpathSync } from "node:fs";

/**
 * Node's real path, to start processes with. On Windows `process.execPath` keeps
 * the link a version manager starts Node through, and starting Node fails while
 * another shell replaces that link.
 */
export const nodePath = realpathSync(process.execPath);
