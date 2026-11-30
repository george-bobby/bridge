import { defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/** Where Bridge's server listens on this Mac. */
export const connection = defineSettings({
  id: "connection",
  scope: "host",
  version: 1,
  schema: z.object({
    url: z
      .string()
      .trim()
      .regex(/^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}$/, "Use http://127.0.0.1:<port>")
      .default("http://127.0.0.1:4319"),
  }),
});

export const MirrorStatusSchema = z.object({
  state: z.enum(["connecting", "connected", "offline"]),
  sessions: z.number().int(),
  error: z.string(),
});

export type MirrorStatus = z.infer<typeof MirrorStatusSchema>;

/**
 * Every Paseo client holds this open while the plugin runs on its host, so
 * Bridge's sessions are mirrored whenever any of them is connected.
 */
export const mirror = defineSubscription({
  name: "bridge.mirror",
  input: z.object({}),
  event: MirrorStatusSchema,
});

