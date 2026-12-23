import { access, constants, mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { BackupFiles } from "../application/backup-files";

const PRIVATE_FILE = 0o600;

async function syncFolder(folder: string): Promise<void> {
  const handle = await open(folder, "r");
  await handle.sync().finally(() => handle.close());
}

export function createDiskBackupFiles(folder: string): BackupFiles {
  const pathOf = (id: string) => join(folder, `${id}.dump`);
  return {
    async write(id, bytes) {
      const unfinished = `${pathOf(id)}.part`;
      const file = await open(unfinished, "wx", PRIVATE_FILE);
      try {
        for await (const chunk of bytes) await file.writeFile(chunk);
        await file.sync();
      } catch (error) {
        await rm(unfinished, { force: true });
        throw error;
      } finally {
        await file.close();
      }
      await rename(unfinished, pathOf(id));
      await syncFolder(folder);
    },
    async read(id) {
      const file = Bun.file(pathOf(id));
      return (await file.exists()) ? file.stream() : null;
    },
    async remove(id) {
      await rm(pathOf(id), { force: true });
      await rm(`${pathOf(id)}.part`, { force: true });
    },
    async check() {
      await mkdir(folder, { recursive: true });
      await access(folder, constants.W_OK);
    },
  };
}
