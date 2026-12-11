import type { MicrosoftGraphExcelClient } from "./microsoft_graph_excel.ts";
import {
  inspectManagedOpenXmlComment,
  upsertManagedOpenXmlComment,
  validateOpenXmlCommentMutation,
  workbookSheetPart,
} from "./microsoft_graph_openxml_comments.ts";

export interface VerifiedWorkbookNote {
  sheetName: string;
  cellAddress: string;
  operationId: string;
  status: "created" | "updated" | "unchanged";
  readBack: string;
  writePerformed: boolean;
  projectionHash: string;
  desiredHash: string;
  previousHash: string;
}

export interface ProjectionHashes {
  projection_hash: string;
  desired_hash: string;
  previous_hash: string;
}

export interface ManagedExcelNoteRequest {
  sheetName: string;
  cellAddress: string;
  operationId: string;
  content: string;
}

export type BeforeWrite = (hashes: ProjectionHashes) => Promise<void>;
export type ManagedExcelNoteWriter = ((
  excel: MicrosoftGraphExcelClient,
  request: ManagedExcelNoteRequest,
  beforeWrite?: BeforeWrite,
  readOnly?: boolean,
) => Promise<VerifiedWorkbookNote>);

/** Open XML comments are written through Graph and require no external flow secret. */
export async function assertManagedExcelNoteReady(
  writer: ManagedExcelNoteWriter | undefined,
): Promise<void> {
  if (typeof writer !== "function") {
    throw new Error("MS_GRAPH_OPENXML_COMMENT_WRITER_UNAVAILABLE");
  }
}

function operationError(error: unknown): { message: string; status?: number; writeMayHaveSucceeded?: boolean } {
  const value = error as { message?: unknown; status?: unknown; writeMayHaveSucceeded?: unknown };
  return {
    message: typeof value?.message === "string" ? value.message : "MS_GRAPH_OOXML_COMMENT_OPERATION_FAILED",
    status: typeof value?.status === "number" ? value.status : undefined,
    writeMayHaveSucceeded: value?.writeMayHaveSucceeded === true,
  };
}

export async function upsertExcelNote(
  excel: MicrosoftGraphExcelClient,
  request: ManagedExcelNoteRequest,
  beforeWrite?: BeforeWrite,
  readOnly = false,
): Promise<VerifiedWorkbookNote> {
  const snapshot = await excel.downloadWorkbookPackageSnapshot();
  const prepared = await upsertManagedOpenXmlComment(snapshot.bytes, request, readOnly);
  const resultBase = {
    sheetName: request.sheetName,
    cellAddress: request.cellAddress.toUpperCase(),
    operationId: request.operationId.toLowerCase(),
    status: prepared.status,
    readBack: prepared.readBack,
    writePerformed: false,
    projectionHash: prepared.projectionHash,
    desiredHash: prepared.desiredHash,
    previousHash: prepared.previousHash,
  } as const;

  if (readOnly || !prepared.writePerformed) return resultBase;

  await beforeWrite?.({
    projection_hash: prepared.projectionHash,
    desired_hash: prepared.desiredHash,
    previous_hash: prepared.previousHash,
  });

  try {
    await excel.uploadWorkbookPackageIfMatch(snapshot.eTag, prepared.bytes);
  } catch (error) {
    const normalized = operationError(error);
    if (!normalized.writeMayHaveSucceeded) throw error;
    // For an ambiguous final chunk only, reconcile the actual remote package.
    // Never resend from this branch.
    const afterAmbiguous = await excel.downloadWorkbookPackageSnapshot();
    const observed = await inspectManagedOpenXmlComment(afterAmbiguous.bytes, request);
    if (observed.readBack !== request.content) throw error;
    validateOpenXmlCommentMutation(snapshot.bytes, afterAmbiguous.bytes, prepared.changedParts, workbookSheetPart(snapshot.bytes, request.sheetName));
    return { ...resultBase, status: "unchanged", readBack: observed.readBack, writePerformed: true };
  }

  const verified = await excel.downloadWorkbookPackageSnapshot();
  const observed = await inspectManagedOpenXmlComment(verified.bytes, request);
  if (observed.readBack !== request.content) throw new Error("MS_GRAPH_OOXML_COMMENT_READBACK_MISMATCH");
  validateOpenXmlCommentMutation(
    snapshot.bytes,
    verified.bytes,
    prepared.changedParts,
    workbookSheetPart(snapshot.bytes, request.sheetName),
  );
  return { ...resultBase, readBack: observed.readBack, writePerformed: true };
}

/** A writer with stable Open XML comment IDs and package read-after-write. */
export const openXmlWorkbookCommentWriter: ManagedExcelNoteWriter = upsertExcelNote;
