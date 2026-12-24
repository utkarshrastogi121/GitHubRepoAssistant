
import { Prisma } from "@prisma/client";

import { prisma } from "../config/db";
import { EmbeddedChunk } from "./embedding.service";
import { RetrievedChunk } from "../types";
import { embedText } from "../llm/gemini-client";

const ADD_BATCH_SIZE = 100; // rows per INSERT

function toVectorLiteral(embedding: number[]): string {
  return `[${embedding.join(",")}]`;
}

interface ChunkRow {
  id: string;
  filePath: string;
  language: string;
  content: string;
  distance?: number;
}

/**
 * Replace all stored chunks for a repo with the newly embedded ones.
 * Delete + inserts run in one transaction so a failed re-index never
 * leaves a half-written collection behind.
 */
export async function storeChunks(
  repoId: string,
  chunks: EmbeddedChunk[]
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`
      DELETE FROM "CodeChunk" WHERE "repositoryId" = ${repoId}
    `;

    for (let i = 0; i < chunks.length; i += ADD_BATCH_SIZE) {
      const batch = chunks.slice(i, i + ADD_BATCH_SIZE);
      const values = batch.map((chunk, idx) => {
        const chunkIndex = i + idx;
        return Prisma.sql`(
          ${`${repoId}-${chunkIndex}`},
          ${repoId},
          ${chunkIndex},
          ${chunk.filePath},
          ${chunk.language},
          ${chunk.content},
          ${toVectorLiteral(chunk.embedding)}::vector
        )`;
      });

      await tx.$executeRaw`
        INSERT INTO "CodeChunk"
          ("id", "repositoryId", "chunkIndex", "filePath", "language", "content", "embedding")
        VALUES ${Prisma.join(values)}
      `;
    }
  });
}

export async function queryTopChunks(
  repoId: string,
  question: string,
  topK = 5
): Promise<RetrievedChunk[]> {
  const queryEmbedding = await embedText(question);
  const vector = toVectorLiteral(queryEmbedding);

  const rows = await prisma.$queryRaw<ChunkRow[]>`
    SELECT
      "id",
      "filePath",
      "language",
      "content",
      ("embedding" <=> ${vector}::vector) AS "distance"
    FROM "CodeChunk"
    WHERE "repositoryId" = ${repoId}
    ORDER BY "distance" ASC
    LIMIT ${topK}
  `;

  return rows.map((row) => ({
    chunkId: row.id,
    content: row.content,
    filePath: row.filePath,
    language: row.language,
    score: row.distance ?? 0,
    isSeed: true,
  }));
}

/**
 * Fetch up to `limitPerFile` chunks for each given file, for graph
 * expansion. Exact filePath match, same as the old Chroma `where` filter.
 */
export async function getChunksByFiles(
  repoId: string,
  filePaths: string[],
  limitPerFile = 2
): Promise<RetrievedChunk[]> {
  const out: RetrievedChunk[] = [];

  for (const filePath of filePaths) {
    const rows = await prisma.$queryRaw<ChunkRow[]>`
      SELECT "id", "filePath", "language", "content"
      FROM "CodeChunk"
      WHERE "repositoryId" = ${repoId}
        AND "filePath" = ${filePath}
      ORDER BY "chunkIndex" ASC
      LIMIT ${limitPerFile}
    `;

    for (const row of rows) {
      out.push({
        chunkId: row.id,
        content: row.content,
        filePath: row.filePath,
        language: row.language,
        // No vector distance for graph neighbours; rerank uses
        // graphScore. 1.0 keeps them below any real seed on `score`
        // alone, so nothing downstream can mistake it for similarity.
        score: 1,
        isSeed: false,
      });
    }
  }

  return out;
}

export async function hasChunks(repoId: string): Promise<boolean> {
  try {
    const rows = await prisma.$queryRaw<Array<{ count: bigint }>>`
      SELECT COUNT(*) AS "count"
      FROM "CodeChunk"
      WHERE "repositoryId" = ${repoId}
    `;
    return Number(rows[0]?.count ?? 0) > 0;
  } catch {
    return false;
  }
}

export async function deleteCollectionForRepo(repoId: string): Promise<void> {
  await prisma.$executeRaw`
    DELETE FROM "CodeChunk" WHERE "repositoryId" = ${repoId}
  `;
}
