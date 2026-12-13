/**
 * Artifact store — keeps large step outputs (diffs, logs, scan reports, run
 * evidence, transcripts) out of the workflow context object so we stay under
 * Temporal's 50MB history cap.
 *
 * Three backends:
 *   - "s3" : any S3-compatible object store — the bundled Garage container,
 *            AWS S3, R2, B2. Loads @aws-sdk/client-s3 lazily. Only PutObject,
 *            GetObject and DeleteObject are used.
 *   - "fs" : a directory the operator mounts into every process that reads
 *            artifacts — the worker writes, the gateway serves evidence and
 *            transcripts from it. ENOSPC and a wrong mount are the failure
 *            modes; `artifactFsStore.ts` owns the layout and the store identity.
 *   - "pg" : small bodies use workflow_artifacts.inline_blob; file bodies use
 *            1 MiB rows in workflow_artifact_chunks. Default for local dev.
 *
 * New artifacts go to `ARTIFACT_WRITE_BACKEND` (derived from `ARTIFACT_FS_DIR` /
 * `ARTIFACT_S3_BUCKET` when unset). Reads dispatch on the row's own backend, so a
 * deployment that switches its writes still serves what it wrote before — and a
 * backend whose configuration has gone away fails loudly rather than silently
 * deleting rows.
 *
 * The interpreter passes artifact IDs through the run context. Activities call
 * getArtifact(id) to materialize the payload on demand.
 */

import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { prisma } from '../db.js';
import {
  artifactRelativePath,
  assertFsStore,
  deleteFsArtifact,
  ensureFsStore,
  FS_STORE_MARKER,
  openFsArtifactStream,
  probeFsStore,
  readFsStoreMarker,
  sweepArtifactTempFiles as sweepStoreTempFiles,
  writeFsArtifact,
} from './artifactFsStore.js';
import { resolveStorageConfig } from './systemConfig.js';

export type ArtifactBackend = 's3' | 'pg' | 'fs';

export interface ArtifactRef {
  id: string;
  kind: string;
  contentType: string;
  sizeBytes: number;
  backend: ArtifactBackend;
}

export interface PutArtifactInput {
  runId?: string;
  kind: string;
  contentType?: string;
  body: Buffer | string | { filePath: string; sizeBytes: number };
}

const PG_ARTIFACT_CHUNK_BYTES = 1024 * 1024;

function copyToUint8Array(buf: Buffer): Uint8Array<ArrayBuffer> {
  const ab: ArrayBuffer = new ArrayBuffer(buf.byteLength);
  const out = new Uint8Array(ab);
  out.set(buf);
  return out as Uint8Array<ArrayBuffer>;
}

function bufferView(buf: Buffer): Uint8Array<ArrayBuffer> {
  return new Uint8Array(buf.buffer as ArrayBuffer, buf.byteOffset, buf.byteLength);
}

// Lazy-loaded S3 client. Worker images that never touch S3 don't need the SDK,
// and we don't want @aws-sdk/client-s3 in the dependency graph by default.
// When ARTIFACT_S3_BUCKET is set the operator is expected to install the SDK.
interface S3Helper {
  putObject(
    key: string,
    body: Buffer | Readable,
    contentType: string,
    bucket: string,
    sizeBytes: number
  ): Promise<void>;
  /** The SDK's response body, streamed; the caller owns it. */
  getObjectStream(key: string, bucket: string): Promise<{ sizeBytes?: number; stream: Readable }>;
  deleteObject(key: string, bucket: string): Promise<void>;
}
let s3ClientPromise: Promise<S3Helper> | null = null;

async function s3Client(): Promise<S3Helper> {
  if (s3ClientPromise) {
    return s3ClientPromise;
  }
  s3ClientPromise = (async () => {
    // Use a dynamic specifier so TS doesn't try to resolve the type at compile time.
    const moduleName = '@aws-sdk/client-s3';
    const mod = (await import(/* @vite-ignore */ moduleName).catch(() => null)) as unknown as {
      S3Client: new (
        cfg: Record<string, unknown>
      ) => {
        send: (cmd: unknown) => Promise<{ Body?: unknown; ContentLength?: number }>;
      };
      PutObjectCommand: new (input: Record<string, unknown>) => unknown;
      GetObjectCommand: new (input: Record<string, unknown>) => unknown;
      DeleteObjectCommand: new (input: Record<string, unknown>) => unknown;
    } | null;
    if (!mod) {
      throw new Error(
        '@aws-sdk/client-s3 not installed but S3 storage backend is active. ' +
          'Run `yarn workspace @auto-swe/worker add @aws-sdk/client-s3`.'
      );
    }
    const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = mod;
    const storageCfg = await resolveStorageConfig();
    const region = storageCfg.s3Region ?? 'us-east-1';
    const endpoint = storageCfg.s3Endpoint ?? undefined;
    const forcePathStyle = storageCfg.s3ForcePathStyle;
    const client = new S3Client({
      region,
      ...(endpoint ? { endpoint, forcePathStyle } : {}),
    });
    return {
      async deleteObject(key, bucket) {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      },
      async getObjectStream(key, bucket) {
        const resp = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        if (!resp.Body) {
          throw new Error(`artifact body missing for s3://${bucket}/${key}`);
        }
        // In Node the SDK's Body is a Readable.
        return {
          ...(typeof resp.ContentLength === 'number' ? { sizeBytes: resp.ContentLength } : {}),
          stream: resp.Body as unknown as Readable,
        };
      },
      async putObject(key, body, contentType, bucket, sizeBytes) {
        await client.send(
          new PutObjectCommand({
            Body: body,
            Bucket: bucket,
            ContentLength: sizeBytes,
            ContentType: contentType,
            Key: key,
          })
        );
      },
    };
  })();
  return s3ClientPromise;
}

/** The configured filesystem store, or a clear error naming the missing setting. */
async function fsStoreRoot(operation: string): Promise<string> {
  const cfg = await resolveStorageConfig();
  if (!cfg.fsDir) {
    throw new Error(
      `this artifact lives in the filesystem store, but ARTIFACT_FS_DIR is not set (${operation})`
    );
  }
  return cfg.fsDir;
}

async function putFsArtifact(
  input: PutArtifactInput,
  body: Buffer | { filePath: string; sizeBytes: number },
  sizeBytes: number,
  contentType: string
): Promise<ArtifactRef> {
  const root = await fsStoreRoot('putArtifact');
  const id = crypto.randomUUID();
  const relativePath = artifactRelativePath({ id, kind: input.kind, runId: input.runId });
  const marker = await ensureFsStore(root);

  // Write-ahead like S3: the pending row exists before the payload, so a
  // process killed mid-write leaves a row the daily sweep can find.
  const row = await prisma.workflowArtifact.create({
    data: {
      backend: 'fs',
      contentType,
      fsPath: relativePath,
      fsStoreId: marker.storeId,
      id,
      kind: input.kind,
      runId: input.runId,
      sizeBytes,
      status: 'pending',
    },
  });
  try {
    await writeFsArtifact({ body, relativePath, root });
  } catch (error) {
    // Nothing was published: drop the row so the sweep has no phantom to retry.
    await prisma.workflowArtifact
      .deleteMany({ where: { id: row.id, status: 'pending' } })
      .catch(() => undefined);
    throw error;
  }
  // Marking ready is conditional on the row still being `pending`: retention
  // claims a day-old row (status `pruning`) before it touches the payload, and a
  // writer that lost that claim must not publish a row whose bytes are being
  // deleted. The payload this writer just wrote is removed again, best effort.
  const marked = await prisma.workflowArtifact.updateMany({
    data: { status: 'ready' },
    where: { id: row.id, status: 'pending' },
  });
  if (marked.count === 0) {
    await deleteFsArtifact({ relativePath, root }).catch(() => undefined);
    throw new Error(`artifact ${row.id} was claimed by retention before it was published`);
  }
  return {
    backend: 'fs',
    contentType,
    id: row.id,
    kind: input.kind,
    sizeBytes,
  };
}

export async function putArtifact(input: PutArtifactInput): Promise<ArtifactRef> {
  const cfg = await resolveStorageConfig();
  const contentType = input.contentType ?? 'application/octet-stream';
  const fileBody =
    typeof input.body === 'object' && !Buffer.isBuffer(input.body) ? input.body : undefined;
  const dataBody: Buffer | undefined = fileBody
    ? undefined
    : typeof input.body === 'string'
      ? Buffer.from(input.body, 'utf8')
      : (input.body as Buffer);
  const sizeBytes = fileBody?.sizeBytes ?? dataBody?.byteLength ?? 0;
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    throw new RangeError('artifact sizeBytes must be a non-negative safe integer');
  }
  const body = fileBody ?? dataBody;
  if (!body) {
    throw new Error('artifact body is required');
  }

  if (cfg.writeBackend === 'fs') {
    return putFsArtifact(input, body, sizeBytes, contentType);
  }

  if (cfg.writeBackend === 's3') {
    if (!cfg.s3Bucket) {
      throw new Error(
        'S3 backend is active but ARTIFACT_S3_BUCKET is not set. Set it in the environment of the gateway and worker.'
      );
    }
    const bucket = cfg.s3Bucket;
    const prefix = cfg.s3Prefix ?? 'workflow-artifacts';
    const key = `${prefix}/${input.runId ?? 'global'}/${input.kind}/${crypto.randomUUID()}`;
    const client = await s3Client();
    // Write-ahead: the row (with its key) exists before the object does, so an
    // object whose writer died between the two is still named by a `pending`
    // row the transcript sweep can find and delete. A failed upload leaves its
    // row pending too — the store may have committed the object even though
    // the call failed — and the sweep reaps object, then row.
    const row = await prisma.workflowArtifact.create({
      data: {
        backend: 's3',
        contentType,
        kind: input.kind,
        runId: input.runId,
        s3Bucket: bucket,
        s3Key: key,
        sizeBytes,
        status: 'pending',
      },
    });
    await client.putObject(
      key,
      fileBody ? createReadStream(fileBody.filePath) : (body as Buffer),
      contentType,
      bucket,
      sizeBytes
    );
    // Same claim rule as the filesystem store: a row retention has claimed can
    // no longer be published.
    const marked = await prisma.workflowArtifact.updateMany({
      data: { status: 'ready' },
      where: { id: row.id, status: 'pending' },
    });
    if (marked.count === 0) {
      await client.deleteObject(key, bucket).catch(() => undefined);
      throw new Error(`artifact ${row.id} was claimed by retention before it was published`);
    }
    return { backend: 's3', contentType, id: row.id, kind: input.kind, sizeBytes };
  }

  if (fileBody) {
    const row = await prisma.workflowArtifact.create({
      data: {
        backend: 'pg',
        contentType,
        inlineBlob: null,
        kind: input.kind,
        runId: input.runId,
        sizeBytes,
        status: 'pending',
      },
    });
    try {
      let bytesWritten = 0;
      let seq = 0;
      for await (const chunk of createReadStream(fileBody.filePath, {
        highWaterMark: PG_ARTIFACT_CHUNK_BYTES,
      })) {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        await prisma.workflowArtifactChunk.create({
          data: { artifactId: row.id, data: bufferView(data), seq },
        });
        bytesWritten += data.byteLength;
        seq += 1;
      }
      if (bytesWritten !== sizeBytes) {
        throw new Error(
          `artifact ${row.id} size mismatch: expected ${sizeBytes} bytes, wrote ${bytesWritten}`
        );
      }
      const marked = await prisma.workflowArtifact.updateMany({
        data: { status: 'ready' },
        where: { id: row.id, status: 'pending' },
      });
      if (marked.count === 0) {
        throw new Error(`artifact ${row.id} was claimed by retention before it was published`);
      }
      return { backend: 'pg', contentType, id: row.id, kind: input.kind, sizeBytes };
    } catch (error) {
      await deletePendingArtifact(row.id).catch(() => undefined);
      throw error;
    }
  }

  const row = await prisma.workflowArtifact.create({
    data: {
      backend: 'pg',
      contentType,
      // Prisma's Bytes maps to Uint8Array<ArrayBuffer>; copy through a fresh
      // ArrayBuffer to ensure the underlying buffer is not a SharedArrayBuffer.
      inlineBlob: copyToUint8Array(body as Buffer),
      kind: input.kind,
      runId: input.runId,
      sizeBytes,
    },
  });
  return { backend: 'pg', contentType, id: row.id, kind: input.kind, sizeBytes };
}

/**
 * Open an artifact for streaming, with the size the response should advertise.
 * The row is checked exactly as for a buffered read; a missing or non-ready
 * artifact throws before a response is committed.
 */
export async function getArtifactStream(
  id: string
): Promise<{ ref: ArtifactRef; sizeBytes: number; stream: Readable }> {
  const row = await prisma.workflowArtifact.findUniqueOrThrow({ where: { id } });
  if (row.status !== 'ready') {
    throw new Error(`artifact ${id} is not ready (status=${row.status})`);
  }
  const ref: ArtifactRef = {
    backend: row.backend as ArtifactBackend,
    contentType: row.contentType,
    id: row.id,
    kind: row.kind,
    sizeBytes: row.sizeBytes,
  };
  if (row.backend === 's3') {
    if (!row.s3Key) {
      throw new Error(`artifact ${id} has backend=s3 but no s3Key`);
    }
    const client = await s3Client();
    const opened = await client.getObjectStream(row.s3Key, row.s3Bucket ?? '');
    return { ref, sizeBytes: opened.sizeBytes ?? row.sizeBytes, stream: opened.stream };
  }
  if (row.backend === 'fs') {
    if (!row.fsPath) {
      throw new Error(`artifact ${id} has backend=fs but no fsPath`);
    }
    const root = await fsStoreRoot('getArtifactStream');
    await assertFsStore(root, row.fsStoreId);
    const opened = await openFsArtifactStream({ relativePath: row.fsPath, root });
    return { ref, sizeBytes: opened.sizeBytes, stream: opened.stream };
  }
  if (row.backend !== 'pg') {
    throw new Error(`artifact ${id} has unknown backend "${row.backend}"`);
  }
  if (row.inlineBlob !== null) {
    return {
      ref,
      sizeBytes: row.inlineBlob.byteLength,
      stream: Readable.from([Buffer.from(row.inlineBlob)]),
    };
  }
  const stream = Readable.from(
    (async function* () {
      let nextSeq = 0;
      let bytesRead = 0;
      while (true) {
        const chunks = await prisma.workflowArtifactChunk.findMany({
          orderBy: { seq: 'asc' },
          select: { data: true, seq: true },
          take: 4,
          where: { artifactId: id, seq: { gte: nextSeq } },
        });
        if (chunks.length === 0) {
          break;
        }
        for (const chunk of chunks) {
          if (chunk.seq !== nextSeq) {
            throw new Error(`artifact ${id} is missing chunk ${nextSeq}`);
          }
          const data = Buffer.from(chunk.data);
          bytesRead += data.byteLength;
          nextSeq += 1;
          yield data;
        }
        if (chunks.length < 4) {
          break;
        }
      }
      if (bytesRead !== row.sizeBytes) {
        throw new Error(
          `artifact ${id} size mismatch: expected ${row.sizeBytes} bytes, read ${bytesRead}`
        );
      }
    })()
  );
  return {
    ref,
    sizeBytes: row.sizeBytes,
    stream,
  };
}

/** Buffer an artifact the caller needs whole (transcript parts, text views). */
export async function getArtifact(id: string): Promise<{ ref: ArtifactRef; body: Buffer }> {
  const { ref, stream } = await getArtifactStream(id);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return { body: Buffer.concat(chunks), ref };
}

/**
 * Delete an artifact: its payload first, then the row. The payload goes first so
 * a row-removal failure leaves a re-tryable orphan the transcript sweep's
 * pending pass can find, rather than a row pointing at nothing.
 */
export async function deleteArtifact(id: string): Promise<void> {
  const row = await prisma.workflowArtifact.findUnique({ where: { id } });
  if (!row) {
    return;
  }
  if (row.backend === 's3' && row.s3Key) {
    const client = await s3Client();
    await client.deleteObject(row.s3Key, row.s3Bucket ?? '');
  } else if (row.backend === 'fs') {
    if (row.fsPath) {
      const root = await fsStoreRoot('deleteArtifact');
      // Fail closed on a wrong mount before ENOENT can pass for "already gone".
      await assertFsStore(root, row.fsStoreId);
      await deleteFsArtifact({ relativePath: row.fsPath, root });
    }
  } else if (row.backend !== 'pg') {
    throw new Error(`artifact ${id} has unknown backend "${row.backend}"`);
  }
  await prisma.workflowArtifact.delete({ where: { id } });
}

export async function putObjectToBucket(
  bucket: string,
  key: string,
  body: Buffer,
  contentType: string
): Promise<void> {
  if (!bucket.trim() || !key.trim()) {
    throw new Error('S3 bucket and object key are required');
  }
  await (await s3Client()).putObject(key, body, contentType, bucket, body.byteLength);
}

/**
 * Delete one object written by {@link putObjectToBucket}. A key that is already
 * gone counts as deleted, so a retention sweep can call this without tracking
 * every successful write.
 */
export async function deleteObjectFromBucket(bucket: string, key: string): Promise<void> {
  if (!bucket.trim() || !key.trim()) {
    throw new Error('S3 bucket and object key are required');
  }
  try {
    await (await s3Client()).deleteObject(key, bucket);
  } catch (error) {
    if (!isMissingObject(error)) {
      throw error;
    }
  }
}

/** True for the "no such key" answers an S3-compatible store gives. */
function isMissingObject(err: unknown): boolean {
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return (
    e?.name === 'NoSuchKey' ||
    e?.name === 'NotFound' ||
    e?.Code === 'NoSuchKey' ||
    e?.$metadata?.httpStatusCode === 404
  );
}

/**
 * Delete a `pending` artifact: a write that never completed. The row is claimed
 * (`pruning`) first, so a writer resuming late cannot mark it ready while its
 * payload is being deleted; then the payload goes (a missing one counts as
 * deleted), then the row. A row whose payload delete fails stays claimed and the
 * next sweep retries it. Returns whether a row was removed.
 */
export async function deletePendingArtifact(id: string): Promise<boolean> {
  const row = await prisma.workflowArtifact.findUnique({
    select: {
      backend: true,
      fsPath: true,
      fsStoreId: true,
      s3Bucket: true,
      s3Key: true,
      status: true,
    },
    where: { id },
  });
  if (!row) {
    return false;
  }
  // A row that is already `ready` belongs to a writer that won; `pruning` is a
  // claim a previous sweep left behind (it crashed, or its delete failed).
  if (row.status !== 'pending' && row.status !== 'pruning') {
    return false;
  }

  // Claim before touching the payload. A writer's ready transition requires
  // `pending`, so once this succeeds the row can no longer be published while
  // its bytes are being deleted. If the payload delete then fails, the row
  // stays `pruning` and the next sweep retries it; the writer still cannot
  // revive it.
  const claim = await prisma.workflowArtifact.updateMany({
    data: { status: 'pruning' },
    where: { id, status: row.status },
  });
  if (claim.count === 0) {
    return false;
  }

  if (row.backend === 's3' && row.s3Key) {
    const client = await s3Client();
    try {
      await client.deleteObject(row.s3Key, row.s3Bucket ?? '');
    } catch (err) {
      if (!isMissingObject(err)) {
        throw err;
      }
    }
  } else if (row.backend === 'fs' && row.fsPath) {
    const root = await fsStoreRoot('deletePendingArtifact');
    await assertFsStore(root, row.fsStoreId);
    await deleteFsArtifact({ relativePath: row.fsPath, root });
  } else if (row.backend !== 'pg') {
    throw new Error(`artifact ${id} has unknown backend "${row.backend}"`);
  }
  const { count } = await prisma.workflowArtifact.deleteMany({
    where: { id, status: 'pruning' },
  });
  return count > 0;
}

/**
 * Delete abandoned in-flight temporary files. A writer killed between creating
 * its temporary and renaming it leaves one, and no row names it; the daily
 * transcript sweep calls this. A no-op without a filesystem store.
 */
export async function sweepArtifactTempFiles(olderThanMs: number, now?: number): Promise<number> {
  const cfg = await resolveStorageConfig();
  if (!cfg.fsDir) {
    return 0;
  }
  return sweepStoreTempFiles(cfg.fsDir, olderThanMs, now);
}

/**
 * Fail a process's boot when its filesystem store is not the one the database
 * expects. Called by the gateway (read side) and the worker (read/write side).
 *
 * - A fresh store with no rows may be created by the worker and is fine for the
 *   gateway to start against.
 * - A store whose marker is missing, or whose id differs from rows the database
 *   holds, is a wrong mount: starting would serve errors and — worse — let a
 *   retention sweep delete rows whose files sit on the real volume.
 */
export async function assertArtifactStorageReady(role: 'gateway' | 'worker'): Promise<void> {
  const cfg = await resolveStorageConfig();
  if (!cfg.fsDir) {
    return;
  }
  const root = cfg.fsDir;
  const marker = await readFsStoreMarker(root);
  const stored = await prisma.workflowArtifact.count({ where: { backend: 'fs' } });
  if (!marker) {
    if (stored > 0) {
      throw new Error(
        `${stored} artifact(s) are stored in the filesystem store, but ${root} has no ${FS_STORE_MARKER}. ARTIFACT_FS_DIR must point at the directory those artifacts are in.`
      );
    }
    if (role === 'gateway') {
      return;
    }
    await ensureFsStore(root);
  } else if (stored > 0) {
    const foreign = await prisma.workflowArtifact.count({
      where: {
        backend: 'fs',
        OR: [{ fsStoreId: null }, { fsStoreId: { not: marker.storeId } }],
      },
    });
    if (foreign > 0) {
      throw new Error(
        `${foreign} artifact(s) belong to a different filesystem store than the one mounted at ${root} (${marker.storeId}). Refusing to start: this mount is not the store the database expects.`
      );
    }
  }
  if (role === 'worker') {
    await probeFsStore(root);
  }
}

/** Convenience: fetch artifact body as a UTF-8 string. */
export async function getArtifactText(id: string): Promise<string> {
  const { body } = await getArtifact(id);
  return body.toString('utf8');
}
