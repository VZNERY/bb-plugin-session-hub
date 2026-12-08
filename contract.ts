import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const sessionSchema = z.object({
  sessionId: z.string(),
  title: z.string().nullable(),
  cwd: z.string().nullable(),
  updatedAt: z.string().nullable(),
  detail: z.string().nullable(),
});
export type HubSession = z.infer<typeof sessionSchema>;

export const listSessionsOutputSchema = z.object({
  ok: z.boolean(),
  loadSession: z.boolean(),
  sessions: z.array(sessionSchema),
  error: z.string().nullable(),
});
export type ListSessionsOutput = z.infer<typeof listSessionsOutputSchema>;

/** Runs on each machine's host daemon: asks a local ACP agent for its sessions. */
export const hubHostContract = defineRpcContract({
  listSessions: {
    input: z
      .object({
        command: z.string().min(1),
        args: z.array(z.string()),
        env: z.record(z.string(), z.string()),
        timeoutMs: z.number().int().positive().max(180_000),
      })
      .strict(),
    output: listSessionsOutputSchema,
  },
  /** Every conversation in Hermes' own database, including CLI/desktop/Telegram ones ACP cannot list. */
  hermesSessions: {
    input: z.object({ timeoutMs: z.number().int().positive().max(120_000) }).strict(),
    output: listSessionsOutputSchema,
  },
  /** The home folder of the machine, used when a session records no folder. */
  hostHome: {
    input: z.object({}).strict(),
    output: z.object({ home: z.string() }),
  },
  /** Health check (and optional repair) of Hermes' bookkeeping on this machine. */
  hermesDoctor: {
    input: z.object({ repair: z.boolean(), timeoutMs: z.number().int().positive().max(60_000) }).strict(),
    output: z.object({
      ok: z.boolean(),
      /** Sessions whose source flag is still borrowed (set to acp by Session Hub). */
      stuckBorrowed: z.array(z.string()),
      /** True when Hermes' ACP interrupt fix is present. */
      interruptFixPresent: z.boolean().nullable(),
      repaired: z.number(),
      /** True when this call applied the interrupt fix. */
      patchedInterruptFix: z.boolean(),
      /** Sessions whose saved folder is a bb-made one. */
      bbFolderSessions: z.array(z.string()),
      /** How many of those this call set back. */
      foldersReset: z.number(),
      error: z.string().nullable(),
    }),
  },
  /** The recent readable messages of one session, oldest first. */
  sessionHistory: {
    input: z
      .object({
        kind: z.enum(["hermes", "acp"]),
        sessionId: z.string().min(1),
        cwd: z.string().min(1),
        command: z.string().min(1),
        args: z.array(z.string()),
        env: z.record(z.string(), z.string()),
        limit: z.number().int().positive().max(200),
        timeoutMs: z.number().int().positive().max(180_000),
      })
      .strict(),
    output: z.object({
      ok: z.boolean(),
      messages: z.array(
        z.object({ role: z.enum(["user", "assistant"]), text: z.string() }),
      ),
      total: z.number(),
      error: z.string().nullable(),
    }),
  },
});

export const agentInfoSchema = z.object({
  agentId: z.string(),
  displayName: z.string(),
  providerId: z.string(),
});
export type HubAgentInfo = z.infer<typeof agentInfoSchema>;

export const hostInfoSchema = z.object({
  hostId: z.string(),
  name: z.string(),
});
export type HubHostInfo = z.infer<typeof hostInfoSchema>;

const listedSessionSchema = sessionSchema.extend({
  /** A bb thread already created from this session by Session Hub, if any. */
  threadId: z.string().nullable(),
});
export type HubListedSession = z.infer<typeof listedSessionSchema>;

/** Plugin server <-> plugin page. */
export const rpcContract = defineRpcContract({
  hub_overview: {
    input: z.null(),
    output: z.object({
      hosts: z.array(hostInfoSchema),
      agents: z.array(agentInfoSchema),
    }),
  },
  hub_sessions: {
    input: z.object({
      hostId: z.string().min(1),
      agentId: z.string().min(1),
      refresh: z.boolean().optional(),
    }),
    output: z.object({
      ok: z.boolean(),
      loadSession: z.boolean(),
      sessions: z.array(listedSessionSchema),
      error: z.string().nullable(),
      fetchedAt: z.number(),
    }),
  },
  /** Threads opened from Session Hub and the agent each runs on, so the page script can draw their sidebar icons. */
  hub_thread_agents: {
    input: z.null(),
    output: z.array(z.object({ threadId: z.string(), agentId: z.string() })),
  },
  hub_continue: {
    input: z.object({
      hostId: z.string().min(1),
      agentId: z.string().min(1),
      sessionId: z.string().min(1),
      title: z.string().nullable().optional(),
    }),
    output: z.object({
      threadId: z.string(),
      resumed: z.boolean(),
      /** True when a thread for this session already existed and was reused. */
      existing: z.boolean(),
      /** Messages written by other apps that were added to the thread. */
      synced: z.number(),
      note: z.string(),
    }),
  },
});
