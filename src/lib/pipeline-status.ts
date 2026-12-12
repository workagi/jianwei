import { z } from "zod";

// Serializable contract shared by the worker heartbeat and the admin reader.
export const pipelineStageSchema = z.object({
  running: z.boolean(),
  pending: z.boolean(),
  startedAt: z.iso.datetime({ offset: true }).nullable(),
  completedAt: z.iso.datetime({ offset: true }).nullable(),
  durationMs: z.number().nonnegative().nullable(),
  processed: z.int().nonnegative(),
  failures: z.int().nonnegative(),
  outcome: z.enum(["idle", "success", "paused", "error", "busy", "disabled"]),
});
export type PipelineStage = z.infer<typeof pipelineStageSchema>;
