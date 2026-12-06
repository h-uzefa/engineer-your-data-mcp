import { realpath, stat } from "node:fs/promises";
import path from "node:path";

/** An error caused by the caller's input. Its message is safe to show to the model. */
export class UserError extends Error {
  override name = "UserError";
}

export type FileFormat = "csv" | "json" | "parquet" | "xlsx";

const FORMATS: Record<string, FileFormat> = {
  ".csv": "csv",
  ".tsv": "csv",
  ".json": "json",
  ".jsonl": "json",
  ".ndjson": "json",
  ".parquet": "parquet",
  ".xlsx": "xlsx",
};

export const SUPPORTED_EXTENSIONS = Object.keys(FORMATS).join(", ");

export function detectFormat(filePath: string): FileFormat | undefined {
  return FORMATS[path.extname(filePath).toLowerCase()];
}

/**
 * The directory the server is allowed to read from and write to.
 * Every user-supplied path goes through `resolve`, which follows symlinks
 * and rejects anything that lands outside the root.
 */
export class Workspace {
  private constructor(readonly root: string) {}

  static async open(dir: string): Promise<Workspace> {
    let root: string;
    try {
      root = await realpath(path.resolve(dir));
    } catch {
      throw new UserError(`Workspace directory does not exist: ${dir}`);
    }
    if (!(await stat(root)).isDirectory()) {
      throw new UserError(`Workspace path is not a directory: ${dir}`);
    }
    if (root === path.parse(root).root) {
      throw new UserError(
        "Refusing to use the filesystem root as the workspace. Set WORKSPACE_PATH or pass --workspace <dir>.",
      );
    }
    return new Workspace(root);
  }

  /**
   * Resolve a workspace-relative (or absolute) path to a real absolute path
   * inside the workspace. For paths that don't exist yet (write targets),
   * the nearest existing ancestor is resolved instead.
   */
  async resolve(userPath: string, options: { mustExist: boolean }): Promise<string> {
    const absolute = path.resolve(this.root, userPath);
    let real: string;
    try {
      real = await realpath(absolute);
    } catch (err) {
      if (!isNotFound(err)) throw err;
      if (options.mustExist) throw new UserError(`File not found: ${userPath}`);
      real = await this.resolveMissing(absolute);
    }
    if (!this.contains(real)) {
      throw new UserError(`Path is outside the workspace: ${userPath}`);
    }
    return real;
  }

  /** Workspace-relative path with forward slashes on every OS, as shown to the model. */
  relative(absolutePath: string): string {
    return path.relative(this.root, absolutePath).split(path.sep).join("/") || ".";
  }

  private contains(absolutePath: string): boolean {
    return absolutePath === this.root || absolutePath.startsWith(this.root + path.sep);
  }

  private async resolveMissing(absolute: string): Promise<string> {
    const missing: string[] = [];
    let current = absolute;
    for (;;) {
      try {
        return path.join(await realpath(current), ...missing.reverse());
      } catch (err) {
        if (!isNotFound(err)) throw err;
        const parent = path.dirname(current);
        if (parent === current) throw err;
        missing.push(path.basename(current));
        current = parent;
      }
    }
  }
}

export async function pathExists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  }
}

function isNotFound(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ENOENT";
}
