/**
 * The project's files, as a tar for a Docker volume: what `--container` gives a server that runs a
 * file of the project.
 *
 * Copied, not bind-mounted. A bind mount shows a container the folder as it is, and hiding a part of
 * it means mounting something over each path to hide, which has to be found first. It also names a
 * path on the Docker daemon's machine: with a remote daemon, a `docker:dind` service in GitLab CI or
 * a Mac's virtual machine that shares only some folders, that path is not the project, and Docker
 * makes an empty folder there and says nothing. A copy goes through the client to wherever the
 * daemon is, holds what is written into it here, and is one snapshot, taken before any server has
 * started, of the files whose hashes the lock is compared with.
 *
 * Left out:
 *
 * - every `.git`, at any depth. `actions/checkout` before v6 writes the job's token into
 *   `.git/config`, for every later `git` in the job, unless `persist-credentials` is false; a remote's
 *   address can hold one too, and a submodule keeps its own. No server needs git's folder to list
 *   its tools.
 * - `gha-creds-<random>.json`, the credentials file `google-github-actions/auth` writes into the
 *   workspace without the workflow naming it.
 *
 * Everything else is copied, an `.env` or an `.npmrc` a step wrote a secret into included. Which file
 * holds a secret cannot be told from its name in general, and leaving a file out silently would make
 * a server list something else. The README says so.
 *
 * Read-only to the server: the volume is mounted so, and each file is written 0444, or 0555 when
 * anybody may run it here. A link is copied as a link, never followed, so one that leaves the project
 * leads nowhere in the container. What is neither a file, a folder nor a link is left out.
 */
import { constants } from "node:fs";
import { lstat, open, opendir, readlink } from "node:fs/promises";
import { join } from "node:path";
import { tarEnd, tarHeaders, tarPadding } from "./tar";

/** More than this is refused rather than copied: a folder that size is not one project. */
export const MAX_PROJECT_BYTES = 4 * 1024 * 1024 * 1024;

/** Whether a file or folder is left out of the copy, by its name. */
export function leftOut(name: string): boolean {
  return name.toLowerCase() === ".git" || /^gha-creds-[0-9a-f]+\.json$/i.test(name);
}

const CHUNK = 256 * 1024;

/** The project's files, folder by folder, as a tar. Throws when it cannot be copied whole. */
export async function* projectTar(root: string, max = MAX_PROJECT_BYTES): AsyncGenerator<Buffer> {
  let total = 0;
  const pending: string[] = [""];
  while (pending.length > 0) {
    const folder = pending.pop()!;
    // The volume's own folder first, so it is as readable as the rest.
    yield tarHeaders(folder === "" ? "./" : `${folder}/`, "5");
    let names: string[];
    try {
      names = [];
      for await (const entry of await opendir(join(root, folder))) names.push(entry.name);
    } catch (error) {
      if (folder === "") throw error;
      // One this process may not read is one the server could not read here either.
      continue;
    }
    for (const name of names.sort()) {
      if (leftOut(name)) continue;
      const path = folder === "" ? name : `${folder}/${name}`;
      const stat = await lstat(join(root, path)).catch(() => undefined);
      if (stat === undefined) continue;
      if (stat.isDirectory()) pending.push(path);
      else if (stat.isSymbolicLink()) {
        const target = await readlink(join(root, path)).catch(() => undefined);
        if (target !== undefined) yield tarHeaders(path, "2", { linkname: target });
      } else if (stat.isFile()) {
        total += stat.size;
        if (total > max) throw new Error(`the project holds more than ${Math.round(max / (1024 * 1024))} MB of files`);
        yield* fileEntry(join(root, path), path);
      }
    }
  }
  yield tarEnd();
}

/** One file, read a chunk at a time and written as long as it said it was when it was opened. */
async function* fileEntry(file: string, path: string): AsyncGenerator<Buffer> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch {
    return;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return;
    yield tarHeaders(path, "0", { size: stat.size, mode: (stat.mode & 0o111) !== 0 ? 0o555 : 0o444 });
    let left = stat.size;
    while (left > 0) {
      const buffer = Buffer.allocUnsafe(Math.min(CHUNK, left));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) throw new Error(`${path} became shorter while it was being copied`);
      left -= bytesRead;
      yield buffer.subarray(0, bytesRead);
    }
    yield tarPadding(stat.size);
  } finally {
    await handle.close().catch(() => {});
  }
}
