import { z } from "zod";
import { codexOptionsSchema, type CodexOptions } from "./codex-options.ts";
import {
  localAiEngineSchema,
  relativePathSchema,
  type LocalAiEngine,
} from "./contracts.ts";

export const MAX_CHAT_REFERENCES = 5;
export const MAX_CHAT_SELECTION_CHARS = 4000;
export const MAX_CHAT_TURNS = 100;

export const noteChatSelectionSchema = z.object({
  text: z.string().max(12000),
  line: z.number().int().positive().optional(),
  column: z.number().int().positive().optional(),
});

export type NoteChatSelection = z.infer<typeof noteChatSelectionSchema>;

export const noteChatContextRequestSchema = z.object({
  notePath: relativePathSchema,
  includeNote: z.boolean().default(true),
  includeImages: z.boolean().default(true),
  includeReferences: z.boolean().default(false),
  referencePaths: z
    .array(relativePathSchema)
    .max(MAX_CHAT_REFERENCES)
    .optional(),
  selection: noteChatSelectionSchema.nullable().optional(),
});

export type NoteChatContextRequest = z.infer<
  typeof noteChatContextRequestSchema
>;

export const noteChatTurnInputSchema = z.object({
  requestId: z.string().regex(/^[a-zA-Z0-9-]{8,80}$/),
  question: z.string().trim().min(1, "请输入问题").max(12000),
  includeNote: z.boolean().default(true),
  includeImages: z.boolean().default(true),
  includeReferences: z.boolean().default(false),
  referencePaths: z
    .array(relativePathSchema)
    .max(MAX_CHAT_REFERENCES)
    .optional(),
  selection: noteChatSelectionSchema.nullable().optional(),
  engine: localAiEngineSchema.optional(),
  codexOptions: codexOptionsSchema.optional(),
  previewId: z.string().uuid().optional(),
});

export type NoteChatTurnInput = z.infer<typeof noteChatTurnInputSchema>;

export type NoteChatSnapshotReference = {
  hash?: string;
  path: string;
  title: string;
  chars: number;
  truncated?: boolean;
};

export type NoteChatSnapshotImage = {
  path: string;
  line: number;
  mime: string;
  hash: string;
};

export type NoteChatSnapshot = {
  sourceChecks?: Record<string, string>;
  included: boolean;
  notePath: string;
  noteTitle: string;
  noteHash: string;
  noteExcerpt?: string;
  noteChars?: number;
  noteTruncated?: boolean;
  selection?: {
    text: string;
    line?: number;
    column?: number;
    truncated?: boolean;
  };
  includeImages?: boolean;
  images?: NoteChatSnapshotImage[];
  includeReferences: boolean;
  references: NoteChatSnapshotReference[];
  limitations: string[];
};

export type NoteChatTurnStatus =
  | "preparing"
  | "sending"
  | "running"
  | "stopping"
  | "completed"
  | "interrupted"
  | "failed"
  | "uncertain";

export type NoteChatTurn = {
  requestId: string;
  turnId?: string;
  question: string;
  snapshot: NoteChatSnapshot;
  engine?: LocalAiEngine;
  modelSelection?: CodexOptions;
  status: NoteChatTurnStatus;
  retrying?: boolean;
  answer: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
};

export type NoteChatSession = {
  id: string;
  notePath: string;
  noteTitle: string;
  title: string;
  engine?: LocalAiEngine;
  threadId?: string;
  threadIds?: Partial<Record<LocalAiEngine, string>>;
  createdAt: string;
  updatedAt: string;
  turns: NoteChatTurn[];
};

export type NoteChatSessionSummary = {
  id: string;
  notePath: string;
  noteTitle: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  turnCount: number;
  active: boolean;
};

export type NoteChatPreview = {
  previewId: string;
  snapshot: NoteChatSnapshot;
};
