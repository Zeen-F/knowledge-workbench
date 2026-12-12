import { z } from "zod";
import {
  researchSelectionSchema,
  type ResearchProfileSnapshot,
} from "./research-profiles.ts";
import { codexOptionsSchema, type CodexOptions } from "./codex-options.ts";
import { interactiveAttachmentName } from "./interactive-attachments.ts";

export const PRODUCT = "knowledge-workbench";
export const API_VERSION = 1;
export const MANAGED = "KnowledgeWorkbench";
export type AppTheme = "paper" | "ink";
export const themeInputSchema = z.enum([
  "paper",
  "ink",
  "forest",
  "sand",
  "mist",
  "night",
]);
export function normalizeTheme(value: unknown): AppTheme {
  return value === "ink" || value === "night" ? "ink" : "paper";
}
export type AiGuidanceSummary = {
  guidePath: string;
  agentsGuide: string;
  isolation: string;
  bundledSkills: { name: string; scope: string; description: string }[];
};
export const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const relativePathSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine(
    (p) =>
      !p.includes("\\") &&
      !p.startsWith("/") &&
      !p
        .split("/")
        .some(
          (s) =>
            s === ".." ||
            s === "." ||
            !s ||
            /[. ]$/.test(s) ||
            /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s),
        ) &&
      !/[<>:"|?*\x00-\x1f]/.test(p),
    "路径必须是知识库内可用的 Windows 相对路径",
  );
export const rectSchema = z
  .object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().positive().max(1),
    height: z.number().positive().max(1),
  })
  .refine(
    (r) => r.x + r.width <= 1.001 && r.y + r.height <= 1.001,
    "选区超出页面",
  );
export const deletedNoteSchema = z.object({
  id: z.string().uuid(),
  path: relativePathSchema,
  hash: hashSchema,
});
export type DeletedNote = z.infer<typeof deletedNoteSchema>;
export const deletedFolderSchema = deletedNoteSchema;
export type DeletedFolder = z.infer<typeof deletedFolderSchema>;
export type FolderTrashPreview = {
  path: string;
  hash: string;
  files: number;
};
export const paperdeskRefSchema = z.object({
  documentId: z.string().uuid(),
  title: z.string().max(1000),
  pdfSha256: hashSchema,
  pdfPath: relativePathSchema.optional(),
  notePath: relativePathSchema.optional(),
  page: z.number().int().positive(),
  rects: z.array(rectSchema).max(100),
  quote: z.string().max(100000).default(""),
});
export const documentMetaSchema = z.object({
  originalName: z.string().min(1).max(500),
  byteLength: z.number().int().positive(),
  textChars: z.number().int().nonnegative().optional(),
  embeddedFigures: z.number().int().nonnegative().optional(),
  strippedInlineData: z.boolean().optional(),
  pageCount: z.number().int().positive().optional(),
  turns: z.number().int().nonnegative().optional(),
});
export type DocumentMeta = z.infer<typeof documentMetaSchema>;
export const sourceRefSchema = z.object({
  schema: z.literal("source-ref/v1"),
  id: z.string().uuid(),
  kind: z.enum(["image", "text", "paperdesk", "markdown", "pdf", "ai-answer"]),
  capturedAt: z.string(),
  title: z.string().max(1000),
  assetPath: relativePathSchema.optional(),
  sha256: hashSchema.optional(),
  mime: z
    .enum([
      "image/png",
      "image/jpeg",
      "image/webp",
      "image/svg+xml",
      "text/markdown",
      "text/plain",
      "application/pdf",
    ])
    .optional(),
  document: documentMetaSchema.optional(),
  paperdesk: paperdeskRefSchema.optional(),
  aiAnswer: z
    .object({
      engine: z.enum(["codex-cli", "antigravity-cli"]),
      model: z.string().max(200).nullable(),
      sha256: hashSchema,
      documentTitle: z.string().max(1000).optional(),
      page: z.number().int().positive().optional(),
    })
    .strict()
    .optional(),
  transferId: z.string().uuid().optional(),
  taskId: z.string().uuid().optional(),
});
export type SourceRef = z.infer<typeof sourceRefSchema>;
export type NoteSummary = {
  id: string;
  path: string;
  parentPath?: string;
  title: string;
  noteType: string;
  domain: string;
  status: string;
  hash: string;
  updatedAt: string;
  tags: string[];
  owner: "workbench" | "paperdesk" | "external";
  missing?: boolean;
};
export type Note = NoteSummary & {
  content: string;
  metadata: Record<string, unknown>;
  paperdeskId?: string;
  body?: string;
  draft?: { content: string; baseHash: string; savedAt: string };
};
export const childNoteParentSchema = z.object({
  path: relativePathSchema,
  expectedHash: hashSchema,
  offset: z.number().int().nonnegative(),
  placement: z.enum(["inline", "block"]).optional(),
  requestId: z.string().uuid(),
});
export type ChildNoteParent = z.infer<typeof childNoteParentSchema>;
export type ChildNoteResult = {
  child: Note;
  parent: Note;
  insertion?: { offset: number; text: string };
};
export type CollectionTask = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  ended: boolean;
  count: number;
};
export type Capture = {
  reviewState?: string;
  id: string;
  path: string;
  ref: SourceRef;
  text: string;
  version?: string;
};
export const localAiEngineSchema = z.enum(["codex-cli", "antigravity-cli"]);
export type LocalAiEngine = z.infer<typeof localAiEngineSchema>;
export const batchExecutorSchema = z.enum([
  "codex-cli",
  "antigravity-cli",
  "api",
  "codex",
]);
export type BatchExecutor = z.infer<typeof batchExecutorSchema>;
export const MAX_OPTIMIZATION_REFERENCES = 10;
export const noteOptimizationInputSchema = z.object({
  path: relativePathSchema,
  scope: z.enum(["workbench", "vault"]),
  referencePaths: z.array(relativePathSchema).max(MAX_OPTIMIZATION_REFERENCES),
  instruction: z.string().max(2000),
  executor: localAiEngineSchema.optional(),
  codexOptions: codexOptionsSchema.optional(),
  researchProfile: researchSelectionSchema.optional(),
});
export type NoteOptimizationInput = z.infer<typeof noteOptimizationInputSchema>;
export type CodexCliStatus = "ready" | "missing" | "signed-out" | "unavailable";
export type NoteReference = {
  path: string;
  hash: string;
  title: string;
  content: string;
};
export type NoteAnnotation = {
  line: number;
  text: string;
  nearbyImage?: number;
};
export type NoteImage = {
  path: string;
  line: number;
  hash: string;
  mime: string;
};
export type NoteImageIssue = {
  line: number;
  detail: string;
};
export const codexReviewAnchorSchema = z.object({
  text: z.string().trim().min(1).max(6000),
  offset: z.number().int().nonnegative().max(500000),
  line: z.number().int().positive().max(500001),
  column: z.number().int().positive().max(500001).optional(),
});
export type CodexReviewAnchor = z.infer<typeof codexReviewAnchorSchema>;
export const codexRevisionCommentSchema = z.object({
  text: z.string().trim().min(1).max(10000),
  anchor: codexReviewAnchorSchema.optional(),
});
export type CodexRevisionComment = z.infer<typeof codexRevisionCommentSchema>;
export const maxRevisionComments = 50;
export const codexReviewInputSchema = z
  .object({
    mode: z.enum(["chat", "revision"]),
    quote: z.string().trim().max(6000).optional(),
    comments: z
      .array(codexRevisionCommentSchema)
      .min(1)
      .max(maxRevisionComments)
      .optional(),
    executor: localAiEngineSchema.optional(),
    codexOptions: codexOptionsSchema.optional(),
  })
  .refine((review) => !review.comments || review.mode === "revision");
export type CodexReviewInput = z.infer<typeof codexReviewInputSchema>;
export type BatchSnapshot = {
  schema: "batch-snapshot/v1";
  taskId?: string;
  id: string;
  createdAt: string;
  executor: BatchExecutor;
  codexOptions?: CodexOptions;
  instruction: string;
  sources: Capture[];
  sourceChecks?: Record<string, string>;
  references: NoteReference[];
  noteRevision?: NoteReference & {
    noteType: "concept" | "learning-log";
    annotations?: NoteAnnotation[];
    images?: NoteImage[];
    imageIssues?: NoteImageIssue[];
  };
  researchProfile?: ResearchProfileSnapshot;
  codexFollowUp?: {
    rootJobId: string;
    proposalId: string;
    draftHash: string;
    base: DraftProposal;
    mode?: CodexReviewInput["mode"];
    quote?: string;
    comments?: CodexRevisionComment[];
  };
  inputHash: string;
};
export type BatchPreview = Omit<
  BatchSnapshot,
  "schema" | "id" | "createdAt" | "inputHash"
> & { previewHash: string };
const annotationResponsesSchema = z
  .array(
    z.object({
      line: z.number().int().positive(),
      state: z.enum(["answered", "needs-context"]),
      response: z.string().trim().min(1).max(6000),
    }),
  )
  .max(80);
export const childNoteDraftSchema = z.object({
  key: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  title: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((value) => !/[\r\n]/.test(value)),
  markdown: z.string().min(1).max(160000),
});
export type ChildNoteDraft = z.infer<typeof childNoteDraftSchema>;
const childNotesSchema = z.array(childNoteDraftSchema).max(20).optional();
export const interactiveAttachmentDraftSchema = z.object({
  filename: z
    .string()
    .min(1)
    .max(200)
    .refine(
      (value) => interactiveAttachmentName(value) === value,
      "互动演示文件名须为同目录的 .interactive.html",
    ),
  html: z
    .string()
    .min(1)
    .max(2 * 1024 * 1024),
});
export type InteractiveAttachmentDraft = z.infer<
  typeof interactiveAttachmentDraftSchema
>;
export const svgAssetDraftSchema = z.object({
  filename: z
    .string()
    .min(1)
    .max(200)
    .refine(
      (value) =>
        /^[a-zA-Z0-9._\-\u4e00-\u9fff ]+\.svg$/i.test(value) &&
        !value.includes("..") &&
        !value.startsWith("."),
      "SVG 文件名须为有效的 .svg 名称",
    ),
  svg: z
    .string()
    .min(1)
    .max(2 * 1024 * 1024),
});
export type SvgAssetDraft = z.infer<typeof svgAssetDraftSchema>;
const interactiveAttachmentsSchema = z
  .array(interactiveAttachmentDraftSchema)
  .max(6)
  .optional();
const svgAssetsSchema = z.array(svgAssetDraftSchema).max(40).optional();
export const noteRevisionResultSchema = z.object({
  markdown: z.string().min(1).max(500000),
  unresolved: z.array(z.string().max(2000)).max(50).default([]),
  annotationResponses: annotationResponsesSchema.optional(),
  childNotes: childNotesSchema,
});
export const draftProposalSchema = z
  .object({
    title: z.string().min(1).max(200),
    action: z.enum(["create", "amend"]),
    targetPath: relativePathSchema.optional(),
    baseHash: hashSchema.optional(),
    noteType: z.enum(["concept", "learning-log"]).default("concept"),
    markdown: noteRevisionResultSchema.shape.markdown,
    sourceIds: z.array(z.string().uuid()).min(1),
    unresolved: noteRevisionResultSchema.shape.unresolved,
    childNotes: childNotesSchema,
    interactiveAttachments: interactiveAttachmentsSchema,
    svgAssets: svgAssetsSchema,
  })
  .refine(
    (p) => p.action !== "amend" || Boolean(p.targetPath && p.baseHash),
    "修改必须携带目标笔记和原版本",
  );
export const noteRevisionDraftSchema = draftProposalSchema.safeExtend({
  action: z.literal("amend"),
  targetPath: relativePathSchema,
  baseHash: hashSchema,
  sourceIds: z.array(z.string().uuid()).length(0),
  annotationResponses: annotationResponsesSchema.optional(),
});
export const storedProposalSchema = z.union([
  draftProposalSchema,
  noteRevisionDraftSchema,
]);
export type DraftProposal = z.infer<typeof draftProposalSchema>;
export type Proposal = DraftProposal & {
  id: string;
  jobId: string;
  status: "pending" | "accepted" | "rejected";
  path: string;
  acceptedPath?: string;
  draftHash: string;
  recovery?: string;
  unavailable?: string;
  supersededBy?: string;
  revising?: boolean;
  legacyChildren?: boolean;
  annotationResponses?: z.infer<typeof annotationResponsesSchema>;
};
export type Job = {
  id: string;
  state: string;
  executor: BatchExecutor;
  createdAt: string;
  error: string | null;
  codexThreadId?: string;
  snapshot: BatchSnapshot;
  items: {
    sourceId: string;
    state: string;
    output: string | null;
    error: string | null;
  }[];
};

export type CodexConversation = {
  rootJobId: string;
  threadId?: string;
  title: string;
  turns: {
    jobId: string;
    at: string;
    instruction: string;
    state: string;
    error: string | null;
    executor?: BatchExecutor;
    followUp: boolean;
    mode?: CodexReviewInput["mode"];
    quote?: string;
    comments?: CodexRevisionComment[];
    baseId?: string;
    codexOptions?: CodexOptions;
    answer?: string;
    replies: { id: string; title: string; markdown: string }[];
  }[];
};
export function codexRootJob(job: Pick<Job, "id" | "snapshot">) {
  return job.snapshot.codexFollowUp?.rootJobId || job.id;
}
export const providerSchema = z.object({
  baseUrl: z.string().url(),
  protocol: z.enum(["responses", "chat-completions"]),
  model: z.string().min(1).max(200),
  apiKey: z.string().max(10000).optional(),
});
export type Provider = z.infer<typeof providerSchema>;
const answerPage = z.number().int().positive();
const answerPageText = z
  .object({
    page: answerPage,
    text: z.string().max(4000),
    truncated: z.boolean(),
    textAvailable: z.boolean(),
  })
  .strict();
const answerEvidence = z
  .object({
    documentId: z.string().uuid(),
    title: z.string().max(1000),
    pdfSha256: hashSchema,
    page: answerPage,
    pages: z.array(answerPageText).max(3),
    selection: z
      .discriminatedUnion("kind", [
        z
          .object({
            kind: z.literal("text"),
            page: answerPage,
            quote: z.string().max(4000),
            truncated: z.boolean(),
          })
          .strict(),
        z
          .object({
            kind: z.literal("region"),
            page: answerPage,
            imageSent: z.literal(false),
          })
          .strict(),
      ])
      .nullable(),
    annotation: z
      .object({
        kind: z.string().max(100),
        page: answerPage,
        quote: z.string().max(4000),
        comment: z.string().max(2000),
        truncated: z.boolean(),
      })
      .strict()
      .nullable(),
    supplements: z
      .array(
        z
          .object({
            pages: z.array(answerPageText).min(1).max(3),
            limitations: z.array(z.string().max(1000)).max(20),
          })
          .strict(),
      )
      .max(4),
    limitations: z.array(z.string().max(1000)).max(20),
  })
  .strict();

export const answerPacketSchema = z
  .object({
    schema: z.literal("xireader-answer/v1"),
    id: z.string().uuid(),
    createdAt: z.iso.datetime(),
    engine: z.enum(["codex-cli", "antigravity-cli"]),
    model: z.string().max(200).nullable(),
    answer: z
      .string()
      .max(100000)
      .refine((s) => !!s.trim()),
    comment: z.string().max(20000),
    evidence: answerEvidence.nullable(),
    digestScope: z.literal("manifest-except-sha256/sorted-json-utf8/v1"),
    sha256: hashSchema,
  })
  .strict();
export type AnswerPacket = z.infer<typeof answerPacketSchema>;

export const transferSchema = z.object({
  schema: z.literal("paperdesk-capture/v1"),
  id: z.string().uuid(),
  createdAt: z.iso.datetime(),
  source: paperdeskRefSchema,
  requestHash: hashSchema.optional(),
  comment: z.string().max(20000).default(""),
  image: z
    .object({
      file: z.literal("selection.png"),
      sha256: hashSchema,
      mime: z.literal("image/png"),
    })
    .optional(),
});

export interface DesktopBridge {
  panel?: boolean;
  sendToCodex?(text: string): Promise<void>;
  chooseVault(): Promise<void>;
  capture(taskId?: string): Promise<void>;
  invoke(method: string, route: string, body?: unknown): Promise<any>;
  invokeResult?(
    method: string,
    route: string,
    body?: unknown,
  ): Promise<{
    data?: unknown;
    error?: string;
    code?: string;
    status?: number;
    details?: unknown;
  }>;
  openExternal(url: string): Promise<void>;
  openInteractive?(path: string, target: string): Promise<void>;
  openAsset?(assetPath: string): Promise<void>;
  onFlush(callback: () => Promise<void>): () => void;
  onCapture(callback: () => void): () => void;
  onCollectionRequested?(callback: () => void): () => void;
  onShortcutRecorded?(callback: (accelerator: string) => void): () => void;
}
declare global {
  interface Window {
    workbench?: DesktopBridge;
  }
}
