import { Router } from "express";
import { z } from "zod";
import { codexOptionsSchema } from "../../shared/codex-options.ts";
import {
  batchExecutorSchema,
  codexReviewInputSchema,
  hashSchema,
  noteOptimizationInputSchema,
  relativePathSchema,
} from "../../shared/contracts.ts";
import {
  noteChatContextRequestSchema,
  noteChatTurnInputSchema,
} from "../../shared/note-chat.ts";
import { researchSelectionSchema } from "../../shared/research-profiles.ts";
import { AppError } from "../files.ts";
import {
  routePathSchema,
  saveNote,
  taskIdSchema,
  type ApiContext,
} from "./context.ts";

export function createProcessingRouter(getCtx: () => ApiContext) {
  const router = Router();

  router.get("/collection-tasks", (_req, res) =>
    res.json(getCtx().captures.tasks()),
  );
  router.post("/collection-tasks", (req, res) => {
    const b = z
      .object({ name: z.string().trim().min(1).max(100) })
      .strict()
      .parse(req.body);
    res.status(201).json(getCtx().captures.createTask(b.name));
  });
  router.post("/collection-tasks/state", (req, res) => {
    const b = z
      .object({ taskId: taskIdSchema, ended: z.boolean() })
      .strict()
      .parse(req.body);
    res.json(getCtx().captures.setTaskEnded(b.taskId, b.ended));
  });
  router.get("/captures", (req, res) => {
    const query = z
      .object({
        deleted: z.enum(["true", "false"]).optional(),
        taskId: taskIdSchema.optional(),
      })
      .parse(req.query);
    res.json(getCtx().captures.list(query.deleted === "true", query.taskId));
  });
  for (const action of ["trash", "restore"] as const) {
    router.post(`/captures/${action}`, (req, res) => {
      const { ids, taskId } = z
        .object({
          ids: z.array(z.string().uuid()).min(1).max(100),
          taskId: taskIdSchema.default("history"),
        })
        .strict()
        .parse(req.body);
      res.json(getCtx().captures.setDeleted(ids, action === "trash", taskId));
    });
  }
  router.post("/captures", (req, res) => {
    const b = z
      .object({
        title: z.string().min(1).max(200),
        text: z.string().max(500000).default(""),
        requestId: z.string().uuid().optional(),
        taskId: taskIdSchema.default("history"),
        image: z
          .string()
          .max(28 * 1024 * 1024)
          .optional(),
      })
      .parse(req.body);
    res.status(201).json(getCtx().captures.add(b));
  });
  router.post("/captures/document", (req, res) => {
    const b = z
      .object({
        title: z.string().max(200).optional(),
        filename: z.string().min(1).max(500),
        data: z
          .string()
          .min(1)
          .max(70 * 1024 * 1024),
        note: z.string().max(50000).default(""),
        requestId: z.string().uuid().optional(),
        taskId: taskIdSchema.default("history"),
      })
      .parse(req.body);
    res.status(201).json(getCtx().captures.addDocument(b));
  });

  router.get("/jobs", (_req, res) => res.json(getCtx().processing.list()));
  const batchInputSchema = z.object({
    taskId: taskIdSchema.default("history"),
    sourceIds: z.array(z.string().uuid()),
    referencePaths: z.array(relativePathSchema).default([]),
    executor: batchExecutorSchema,
    codexOptions: codexOptionsSchema.optional(),
    instruction: z.string().max(10000).default(""),
    researchSelection: researchSelectionSchema.optional(),
    expectedPreviewHash: hashSchema.optional(),
  });
  router.post("/jobs/preview", (req, res) => {
    const b = batchInputSchema.parse(req.body);
    res.json(
      getCtx().processing.preview(
        b.sourceIds,
        b.referencePaths,
        b.executor,
        b.instruction,
        b.researchSelection,
        b.taskId,
        b.codexOptions,
      ),
    );
  });
  router.post("/note/optimize/preview", (req, res) => {
    const input = noteOptimizationInputSchema.parse(req.body);
    res.json(getCtx().processing.previewNoteOptimization(input));
  });
  router.post("/note/optimize", async (req, res) => {
    const { expectedPreviewHash, requestId, ...input } =
      noteOptimizationInputSchema
        .extend({
          expectedPreviewHash: hashSchema,
          requestId: z.string().uuid(),
        })
        .parse(req.body);
    const processing = getCtx().processing;
    const job = processing.createNoteOptimization(
      input,
      expectedPreviewHash,
      requestId,
    );
    res.status(202).json(await processing.run(job.id));
  });
  router.post("/jobs", (req, res) => {
    const b = batchInputSchema.parse(req.body);
    res
      .status(201)
      .json(
        getCtx().processing.create(
          b.sourceIds,
          b.referencePaths,
          b.executor,
          b.instruction,
          b.researchSelection,
          b.expectedPreviewHash,
          b.taskId,
          b.codexOptions,
        ),
      );
  });
  router.post("/jobs/:id/run", async (req, res) =>
    res.json(await getCtx().processing.run(String(req.params.id))),
  );
  router.post("/jobs/:id/pause", (req, res) =>
    res.json(getCtx().processing.cancel(String(req.params.id))),
  );
  router.post("/jobs/:id/share", (req, res) => {
    const ctx = getCtx();
    const j = ctx.processing.get(String(req.params.id));
    if (j.executor !== "codex") throw new AppError("此任务使用 API");
    ctx.processing.assertSources(j.snapshot);
    ctx.db
      .prepare("UPDATE jobs SET state='shared',error=NULL WHERE id=?")
      .run(j.id);
    res.json(ctx.processing.get(j.id));
  });

  router.get("/proposals", (_req, res) =>
    res.json(getCtx().processing.proposals()),
  );
  router.get("/codex/conversation", (req, res) => {
    const { jobId, brief } = z
      .object({ jobId: z.string().uuid(), brief: z.literal("1").optional() })
      .parse(req.query);
    res.json(getCtx().processing.conversation(jobId, brief !== "1"));
  });

  router.post("/note-chat/context", (req, res) => {
    const input = noteChatContextRequestSchema.parse(req.body);
    res.json(getCtx().noteChat.previewContext(input));
  });
  router.get("/note-chat/sessions", (req, res) => {
    const { path: notePath } = routePathSchema.parse(req.query);
    res.json({ sessions: getCtx().noteChat.listSessions(notePath) });
  });
  router.post("/note-chat/sessions", (req, res) => {
    const body = z
      .object({
        notePath: relativePathSchema,
        title: z.string().max(80).optional(),
      })
      .parse(req.body);
    res.status(201).json({
      session: getCtx().noteChat.createSession(body.notePath, body.title),
    });
  });
  router.get("/note-chat/sessions/:id", (req, res) => {
    res.json({ session: getCtx().noteChat.getSession(String(req.params.id)) });
  });
  router.delete("/note-chat/sessions/:id", (req, res) => {
    getCtx().noteChat.deleteSession(String(req.params.id));
    res.json({ ok: true });
  });
  router.post("/note-chat/sessions/:id/turns", (req, res) => {
    const input = noteChatTurnInputSchema.parse(req.body);
    res.status(202).json({
      session: getCtx().noteChat.sendTurn(String(req.params.id), input),
    });
  });
  router.post("/note-chat/sessions/:id/stop", (req, res) => {
    res.json({ session: getCtx().noteChat.stopTurn(String(req.params.id)) });
  });

  router.post("/proposals/:id/continue", async (req, res) => {
    const { feedback, expectedHash, requestId, review } = z
      .object({
        feedback: z.string().trim().min(1).max(10000),
        expectedHash: hashSchema,
        requestId: z.string().uuid(),
        review: codexReviewInputSchema.optional(),
      })
      .parse(req.body);
    const processing = getCtx().processing;
    const job = processing.continueWithCodex(
      z.string().uuid().parse(req.params.id),
      feedback,
      expectedHash,
      requestId,
      review,
    );
    res
      .status(202)
      .json(
        review && job.state !== "queued" ? job : await processing.run(job.id),
      );
  });
  router.put("/proposals/:id", (req, res) => {
    const b = z
      .object({ markdown: z.string().max(500000), expectedHash: hashSchema })
      .parse(req.body);
    res.json(
      getCtx().processing.edit(
        String(req.params.id),
        b.markdown,
        b.expectedHash,
      ),
    );
  });
  router.post("/proposals/:id/accept", async (req, res) => {
    const ctx = getCtx();
    const b = z
      .object({
        markdown: z.string().max(500000),
        expectedHash: hashSchema,
        folder: relativePathSchema.optional(),
      })
      .parse(req.body);
    res.json(
      await ctx.processing.accept(
        String(req.params.id),
        b.markdown,
        (relative, content, hash) => saveNote(ctx, relative, content, hash),
        b.expectedHash,
        b.folder,
      ),
    );
  });
  router.post("/proposals/:id/rebase", (req, res) => {
    const b = z
      .object({ expectedHash: hashSchema, targetHash: hashSchema })
      .parse(req.body);
    res.json(
      getCtx().processing.rebase(
        String(req.params.id),
        b.expectedHash,
        b.targetHash,
      ),
    );
  });
  router.post("/proposals/:id/reject", (req, res) =>
    res.json(getCtx().processing.reject(String(req.params.id))),
  );

  return router;
}
