import { S3Client } from "bun";
import type { BackupFiles } from "../application/backup-files";

export interface S3Settings {
  readonly bucket: string;
  readonly region: string;
  readonly endpoint: string | undefined;
  readonly prefix: string;
  readonly accessKeyId: string | undefined;
  readonly secretAccessKey: string | undefined;
}

/** S3 takes 10,000 parts, so this is what lets one backup reach 320 GB. */
const PART_BYTES = 32 * 1_024 * 1_024;
const PARALLEL_PARTS = 2;

export function createS3BackupFiles(settings: S3Settings): BackupFiles {
  const client = new S3Client({
    bucket: settings.bucket,
    region: settings.region,
    endpoint: settings.endpoint,
    accessKeyId: settings.accessKeyId,
    secretAccessKey: settings.secretAccessKey,
  });
  const fileOf = (id: string) => client.file(`${settings.prefix}${id}.dump`);
  return {
    async write(id, bytes) {
      const writer = fileOf(id).writer({
        partSize: PART_BYTES,
        queueSize: PARALLEL_PARTS,
      });
      try {
        for await (const chunk of bytes) {
          writer.write(chunk);
          await writer.flush();
        }
        await writer.end();
      } catch (error) {
        await Promise.resolve(writer.end()).catch(() => {});
        await fileOf(id)
          .delete()
          .catch(() => {});
        throw error;
      }
    },
    async read(id) {
      const file = fileOf(id);
      return (await file.exists()) ? file.stream() : null;
    },
    async remove(id) {
      await fileOf(id).delete();
    },
    async check() {
      await client.list({ maxKeys: 1, prefix: settings.prefix });
    },
  };
}
