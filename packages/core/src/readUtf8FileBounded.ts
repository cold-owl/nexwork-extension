import { open } from "node:fs/promises";

export const DEFAULT_MAX_METADATA_FILE_BYTES = 10 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

/**
 * Read an untrusted project metadata file with a hard byte ceiling.
 *
 * The initial stat avoids allocating for known oversized files. The bounded
 * read loop also enforces the ceiling if the file grows while it is being read.
 */
export async function readUtf8FileBounded(
  filePath: string,
  maxBytes = DEFAULT_MAX_METADATA_FILE_BYTES
): Promise<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError("The metadata file size limit must be a non-negative safe integer.");
  }

  const handle = await open(filePath, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error("Metadata path is not a regular file.");
    }
    if (stat.size > maxBytes) {
      throw metadataLimitError(maxBytes);
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, maxBytes + 1)));

    while (totalBytes <= maxBytes) {
      const remainingWithSentinel = maxBytes + 1 - totalBytes;
      const requestBytes = Math.min(buffer.length, remainingWithSentinel);
      const { bytesRead } = await handle.read(buffer, 0, requestBytes, null);
      if (bytesRead === 0) {
        break;
      }
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        throw metadataLimitError(maxBytes);
      }
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }

    return Buffer.concat(chunks, totalBytes).toString("utf8");
  } finally {
    await handle.close();
  }
}

function metadataLimitError(maxBytes: number): Error {
  return new Error(`Metadata file exceeds the configured limit of ${maxBytes} bytes.`);
}
