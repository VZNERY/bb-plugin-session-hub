import type {
  BbPluginApi,
  PluginProviderDeclaration,
} from "@get-bb/plugin-sdk";
import {
  hubHostContract,
  rpcContract,
  type HubListedSession,
  type HubSession,
} from "./contract.js";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// ---------- provider-pi cache-refresh watcher ----------
// bb built-in provider-pi caches its model catalog per cwd; the cache is
// only invalidated when the bb-provider-bridge-worker idle-restarts (~12 min).
// When ~/.pi/agent/auth.json changes (e.g. user adds an xai oauth block for grok),
//  returns a stale list missing the new providers.
// Force-refresh the worker whenever auth.json mtime advances so the next
//  reflects the current auth state. Idempotent.

const PI_AUTH_PATH = join(homedir(), ".pi", "agent", "auth.json");
// bb's provider-pi runs inside a host plugin worker (not the provider-bridge worker
// which is generic and shared by every bb provider). The full cmdline looks like:
//   node bb-plugin-host-worker.mjs <artifact-dir>/host.mjs provider-pi <bridge-data> <tmpdir>
// So the match must include both the worker binary AND the pluginId "provider-pi" to
// avoid killing every other bb provider (acp-grok, acp-hermes-agent, the pi provider
// bridge itself, etc.) when we only want to invalidate the provider-pi catalog.
const PI_PROVIDER_WORKER_PATTERN = "bb-plugin-host-worker\.mjs.*provider-pi";
const PI_AUTH_POLL_INTERVAL_MS = 30_000;

function readPiAuthMtimeMs(): number {
  try {
    return statSync(PI_AUTH_PATH).mtimeMs;
  } catch {
    return 0;
  }
}

function refreshProviderPiCache(): boolean {
  try {
    // pkill returns 1 if no process matches -- treat as success (idempotent).
    const { execSync } = require("node:child_process") as typeof import("node:child_process");
    execSync("pkill -f " + PI_PROVIDER_WORKER_PATTERN, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

interface HubAgent {
  agentId: string;
  displayName: string;
  providerId: string;
  command: string;
  args: string[];
  /** Hermes keeps every conversation in its own database; ACP only lists its own. */
  listing?: "hermes-db";
  nativeReasoning?: {
    configId: string;
    supportedLevels: string[];
    defaultLevel: string;
  };
}

// bb's desktop app on macOS does not inherit the user's shell PATH, so every
// agent is launched through a shim that adds the usual install locations. The
// same shim runs on Linux hosts, where the extra directories simply don't exist.
const PATH_SHIM =
  'PATH="$HOME/.local/bin:$HOME/.hermes/hermes-agent/venv/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; export PATH; exec ';

function launch(commandLine: string): { command: string; args: string[] } {
  return { command: "sh", args: ["-c", PATH_SHIM + commandLine] };
}

// Each agent speaks ACP with loadSession + session/list (checked against the
// real binaries): that gives one listing path and one native-resume path.
const AGENTS: readonly HubAgent[] = [
  {
    agentId: "claude",
    displayName: "Claude Code",
    providerId: "hub-claude",
    ...launch("npx -y @agentclientprotocol/claude-agent-acp@0.79.0"),
  },
  {
    agentId: "codex",
    displayName: "Codex",
    providerId: "hub-codex",
    ...launch("npx -y @agentclientprotocol/codex-acp@1.12.0"),
  },
  {
    agentId: "hermes",
    displayName: "Hermes",
    providerId: "hub-hermes",
    ...launch("hermes acp"),
    listing: "hermes-db",
    nativeReasoning: {
      configId: "reasoning_effort",
      supportedLevels: ["none", "low", "medium", "high", "xhigh", "max"],
      defaultLevel: "medium",
    },
  },
  // Added 2026-09-25: Grok and Pi were missing from the hub. Both were checked against the real binaries on this
  // machine: `initialize` reports loadSession: true and `session/list` returns their own sessions.
  {
    agentId: "grok",
    displayName: "Grok",
    providerId: "hub-grok",
    ...launch("grok agent stdio"),
  },
  {
    // pi-acp maps ACP sessions onto Pi's own session files under ~/.pi/agent/sessions.
    agentId: "pi",
    displayName: "Pi",
    providerId: "hub-pi",
    ...launch("npx -y pi-acp@0.0.34"),
  },
];

const LIST_TIMEOUT_MS = 60_000;
const CACHE_TTL_MS = 30_000;
const PENDING_TTL_MS = 60_000;
const BOUND_KEY = "bound-threads";
const OPEN_KEY = "open-threads";

type ReplayEntry = {
  user: string;
  /** What the assistant answered; the bridge replays it without calling the agent. */
  replies: string[];
};

interface PendingResume {
  sessionId: string;
  plan: ReplayEntry[];
  expiresAt: number;
}

interface Exchange {
  user: string;
  assistant: string[];
}

const HISTORY_FETCH_LIMIT = 60;
const MAX_EXCHANGES = 12;
const USER_TEXT_CAP = 4000;
const ASSISTANT_TEXT_CAP = 2500;
const TURN_WAIT_MS = 240_000;

function clip(text: string, cap: number): string {
  return text.length > cap ? `${text.slice(0, cap)} […]` : text;
}

/** Drop the wrappers other apps and bb add around what the person actually typed. */
// Hermes stores its own bookkeeping as "user" rows: compaction summaries, retry notes, background-process reports.
// They are not something the person typed, so they must never be replayed into a bb thread as a user message.
// An OUT-OF-BAND USER MESSAGE, by contrast, wraps the person's real words, so that text is kept and the wrapper dropped.
const INTERNAL_NOTE =
  /^\s*\[(CONTEXT COMPACTION|System:|IMPORTANT: (Background process|\d+ background process)|ASYNC DELEGATION BATCH COMPLETE)/i;
// Claude Code stores background-task notices as "user" messages; after the ACP adapter strips the tags they read
// "<task id> toolu_<id> <path?> completed|stopped|failed ...". Local command output is stored the same way.
const CLAUDE_CODE_NOTE =
  /^\s*(<task-notification>|<local-command-(caveat|stdout|stderr)>|<command-name>|\[Request interrupted by user|\S+ toolu_[A-Za-z0-9]+\b)/;
function isInternalNote(text: string): boolean {
  return INTERNAL_NOTE.test(text) || CLAUDE_CODE_NOTE.test(text);
}

function cleanUserText(raw: string): string {
  return raw
    .replace(
      /\[OUT-OF-BAND USER MESSAGE[^\]]*\]\s*([\s\S]*?)\s*\[\/OUT-OF-BAND USER MESSAGE\]/g,
      (_match, inner: string) => inner,
    )
    .replace(/<system_instructions>[\s\S]*?<\/system_instructions>/g, "")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(
      /\s*\[IMPORTANT: The user has invoked the "([^"]+)" skill[\s\S]*$/,
      (_match, name: string) => ` (skill: ${name})`,
    )
    .trim();
}

// Invisible marker put in front of every message the sync sends; host.ts never forwards a marked message to the agent.
const SYNC_MARK = "\u2063";

function normalizeText(text: string): string {
  return text.replaceAll(SYNC_MARK, "").replace(/\s+/g, " ").trim().toLowerCase();
}

function fingerprint(text: string): string {
  return normalizeText(text).slice(0, 160);
}

/** Known if the thread already has this message, or it is two thread messages run together (how Pi stores a steer). */
function isKnownUserText(text: string, known: Set<string>): boolean {
  if (known.has(fingerprint(text))) return true;
  const whole = normalizeText(text);
  for (const entry of known) {
    if (!entry.startsWith("full:")) continue;
    const first = entry.slice("full:".length);
    if (first !== "" && whole.startsWith(first) && known.has(`full:${whole.slice(first.length).trim()}`)) return true;
  }
  return false;
}

/** Pair each user message with the assistant replies that followed it. */
function toExchanges(
  messages: { role: "user" | "assistant"; text: string }[],
): Exchange[] {
  const exchanges: Exchange[] = [];
  let current: Exchange | null = null;
  for (const message of messages) {
    if (message.role === "user") {
      const text = cleanUserText(message.text);
      if (isInternalNote(text)) {
        // Not typed by the person: skip it, and let what the assistant says next continue the previous exchange.
        current = exchanges[exchanges.length - 1] ?? null;
        continue;
      }
      // Earlier Session Hub versions wrote a canned first message into resumed
      // sessions; it is not part of the real conversation.
      const canned =
        text.startsWith("This thread was reopened from an earlier session") ||
        text === "Continue where we left off.";
      current = text === "" || canned ? null : { user: clip(text, USER_TEXT_CAP), assistant: [] };
      if (current !== null) exchanges.push(current);
    } else if (current !== null && message.text.trim() !== "") {
      current.assistant.push(clip(message.text.trim(), ASSISTANT_TEXT_CAP));
    }
  }
  return exchanges.slice(-MAX_EXCHANGES);
}

interface CachedListing {
  at: number;
  ok: boolean;
  loadSession: boolean;
  sessions: HubSession[];
  error: string | null;
}

function declarationFor(
  agent: HubAgent,
  deriveResumeOptions: (
    providerId: string,
    threadId: string,
  ) => Record<string, string | ReplayEntry[]>,
): PluginProviderDeclaration {
  return {
    id: agent.providerId,
    displayName: `${agent.displayName} (Session Hub)`,
    icon: `session-hub/${agent.agentId}`,
    strings: {
      signInHint: `Sign in to ${agent.displayName} on the machine, then reload.`,
      expiredHint: `Your ${agent.displayName} session expired. Sign in on the machine, then reload.`,
      installUrl: "https://agentclientprotocol.com",
    },
    experimental_visibility: "installed",
    experimental_bridgeOptions: {
      acpLaunchSpec: {
        displayName: agent.displayName,
        command: agent.command,
        args: agent.args,
        env: {},
        ...(agent.nativeReasoning === undefined
          ? {}
          : { nativeReasoning: agent.nativeReasoning }),
      },
    },
    models: { scope: "host" },
    maintenance: { health: true, usage: false, installation: false },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      supportsManualCompaction: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      fork: "none",
      permissionModes: ["accept-edits", "full"],
      reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
    },
    composerActions: [],
    deriveProviderOptions: (context) =>
      deriveResumeOptions(agent.providerId, context.threadId),
  };
}

export default async function sessionHubPlugin(bb: BbPluginApi): Promise<void> {
  const host = bb.hosts.experimental_client({ contract: hubHostContract });

  // threadId -> the external session that thread was created to continue.
  const bound = new Map<string, string>(
    Object.entries(
      (await bb.storage.kv.get<Record<string, string>>(BOUND_KEY)) ?? {},
    ),
  );
  // threadId -> session, for threads that resumed it with the earlier turns
  // replayed. Only these are reused; older threads are left alone.
  const openThreads = new Map<string, string>(
    Object.entries(
      (await bb.storage.kv.get<Record<string, string>>(OPEN_KEY)) ?? {},
    ),
  );
  // providerId -> resume requests waiting for their thread's first command.
  const pending = new Map<string, PendingResume[]>();
  const cache = new Map<string, CachedListing>();

  function persistBound(): void {
    void bb.storage.kv.set(BOUND_KEY, Object.fromEntries(bound));
  }

  // threadId -> earlier turns still to replay; the bridge is told the plan on
  // every command until the server has finished sending them.
  const REPLAY_PLAN_TTL_MS = 10 * 60_000;
  const replayPlans = new Map<string, { entries: ReplayEntry[]; expiresAt: number }>();

  function deriveResumeOptions(
    providerId: string,
    threadId: string,
  ): Record<string, string | ReplayEntry[]> {
    let sessionId = bound.get(threadId);
    if (sessionId === undefined) {
      const queue = (pending.get(providerId) ?? []).filter(
        (entry) => entry.expiresAt > Date.now(),
      );
      const next = queue.shift();
      pending.set(providerId, queue);
      if (next === undefined) return {};
      sessionId = next.sessionId;
      bound.set(threadId, sessionId);
      persistBound();
      if (next.plan.length > 0) {
        replayPlans.set(threadId, {
          entries: next.plan,
          expiresAt: Date.now() + REPLAY_PLAN_TTL_MS,
        });
      }
    }
    const active = replayPlans.get(threadId);
    if (active !== undefined && active.expiresAt <= Date.now()) replayPlans.delete(threadId);
    const plan = replayPlans.get(threadId);
    return plan === undefined
      ? { hubResumeSessionId: sessionId }
      : { hubResumeSessionId: sessionId, hubReplayPlan: plan.entries };
  }

  for (const agent of AGENTS) {
    bb.providers.register(declarationFor(agent, deriveResumeOptions));
  }

  const agentById = (agentId: string): HubAgent | undefined =>
    AGENTS.find((agent) => agent.agentId === agentId);

  async function fetchListing(
    hostId: string,
    agent: HubAgent,
    refresh: boolean,
  ): Promise<CachedListing> {
    const key = `${hostId}|${agent.agentId}`;
    const hit = cache.get(key);
    if (!refresh && hit !== undefined && Date.now() - hit.at < CACHE_TTL_MS) {
      return hit;
    }
    let listing: CachedListing;
    try {
      let result = agent.listing === "hermes-db"
        ? await host.call("hermesSessions", { timeoutMs: 30_000 }, { hostId })
        : undefined;
      if (result === undefined || !result.ok) {
        result = await host.call(
          "listSessions",
          {
            command: agent.command,
            args: agent.args,
            env: {},
            timeoutMs: LIST_TIMEOUT_MS,
          },
          { hostId },
        );
      }
      listing = { at: Date.now(), ...result };
    } catch (error) {
      listing = {
        at: Date.now(),
        ok: false,
        loadSession: false,
        sessions: [],
        error: String(error),
      };
    }
    listing.sessions.sort((a, b) =>
      (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""),
    );
    // Do not cache failures: the next click should try again.
    if (listing.ok) cache.set(key, listing);
    else cache.delete(key);
    return listing;
  }

  function threadBySession(): Map<string, string> {
    const bySession = new Map<string, string>();
    for (const [threadId, sessionId] of bound) bySession.set(sessionId, threadId);
    for (const [threadId, sessionId] of openThreads) bySession.set(sessionId, threadId);
    return bySession;
  }

  async function listedSessions(
    hostId: string,
    agent: HubAgent,
    refresh: boolean,
  ): Promise<{
    ok: boolean;
    loadSession: boolean;
    sessions: HubListedSession[];
    error: string | null;
    fetchedAt: number;
  }> {
    const listing = await fetchListing(hostId, agent, refresh);
    const bySession = threadBySession();
    return {
      ok: listing.ok,
      loadSession: listing.loadSession,
      error: listing.error,
      fetchedAt: listing.at,
      sessions: listing.sessions.map((session) => ({
        ...session,
        threadId: bySession.get(session.sessionId) ?? null,
      })),
    };
  }

  async function connectedHosts(): Promise<{ hostId: string; name: string }[]> {
    const hosts = await bb.sdk.hosts.list();
    return hosts
      .filter((entry) => entry.status === "connected")
      .map((entry) => ({ hostId: entry.id, name: entry.name ?? entry.id }));
  }

  async function waitForTurn(threadId: string, afterSeq: string): Promise<void> {
    const deadline = Date.now() + TURN_WAIT_MS;
    while (Date.now() < deadline) {
      const event = await bb.sdk.threads.events.wait({
        threadId,
        type: "turn/completed",
        afterSeq,
        waitMs: "8000",
      });
      if (event !== null) return;
      const current = await bb.sdk.threads.get({ threadId });
      if (current.status === "error") {
        throw new Error("the thread failed while the agent session was loading");
      }
    }
    throw new Error("timed out waiting for the agent session to load");
  }

  async function latestSeq(threadId: string): Promise<string> {
    const list = await bb.sdk.threads.events.list({
      threadId,
      order: "desc",
      limit: "1",
    });
    const newest = list[0];
    return newest === undefined ? "0" : String(newest.seq);
  }

  async function boundSession(threadId: string): Promise<string | null> {
    const list = await bb.sdk.threads.events.list({
      threadId,
      types: ["thread/identity"],
      order: "desc",
      limit: "1",
    });
    const data = list[0]?.data as { providerThreadId?: string } | undefined;
    return data?.providerThreadId ?? null;
  }

  async function projectForDirectory(hostId: string, directory: string): Promise<string> {
    const projects = await bb.sdk.projects.list();
    const existing = projects.find((project) =>
      project.sources.some(
        (source) => source.hostId === hostId && source.path === directory,
      ),
    );
    if (existing !== undefined) return existing.id;
    const name = directory.split("/").filter(Boolean).pop() ?? directory;
    const created = await bb.sdk.projects.create({
      name,
      source: { hostId, type: "local_path", path: directory },
    });
    return created.id;
  }

  /**
   * bb lets only ONE thread per agent session resume it: the thread with the
   * oldest identity record for that session owns it, and every other thread
   * gets "belongs to another thread" once its agent is released. So a session
   * must only ever be continued in its owner thread: find it (even archived).
   */
  async function findOwnerThread(
    sessionId: string,
  ): Promise<{ id: string; archived: boolean } | null> {
    const ids = new Set<string>();
    for (const [threadId, session] of bound) if (session === sessionId) ids.add(threadId);
    for (const [threadId, session] of openThreads) if (session === sessionId) ids.add(threadId);
    let owner: { id: string; createdAt: number; archived: boolean } | null = null;
    for (const id of ids) {
      const thread = await bb.sdk.threads.get({ threadId: id }).catch(() => null);
      if (thread === null || thread.deletedAt !== null) continue;
      if (owner === null || thread.createdAt < owner.createdAt) {
        owner = { id, createdAt: thread.createdAt, archived: thread.archivedAt !== null };
      }
    }
    return owner === null ? null : { id: owner.id, archived: owner.archived };
  }

  /** True when bb no longer treats this thread as attached to its agent session. */
  async function contextWasCleared(threadId: string): Promise<boolean> {
    const identity = (
      await bb.sdk.threads.events.list({
        threadId,
        types: ["thread/identity"],
        order: "desc",
        limit: "1",
      })
    )[0];
    if (identity === undefined) return true;
    const operations = await bb.sdk.threads.events.list({
      threadId,
      types: ["system/operation"],
      order: "desc",
      limit: "20",
    });
    return operations.some((row) => {
      const data = row.data as { operation?: string; status?: string } | undefined;
      return (
        data?.operation === "context_clear" &&
        data?.status === "completed" &&
        Number(row.seq) > Number(identity.seq)
      );
    });
  }

  function explainBlockedResume(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes("belongs to another thread")
      ? "bb lets only the oldest thread for a session resume it, and that is a different, older thread. Delete the older copy and try again"
      : message;
  }

  /** What the bb thread already shows as the person's messages. */
  async function knownUserFingerprints(threadId: string): Promise<Set<string>> {
    const known = new Set<string>();
    let afterSeq = "0";
    // bb returns at most 100 events per request, so read the thread in pages.
    for (let page = 0; page < 200; page += 1) {
      const rows = await bb.sdk.threads.events.list({
        threadId,
        types: ["client/turn/requested"],
        order: "asc",
        limit: "100",
        afterSeq,
      });
      for (const row of rows) {
        const data = row.data as { input?: { text?: unknown }[] } | undefined;
        const text = (data?.input ?? [])
          .map((part) => (typeof part.text === "string" ? part.text : ""))
          .join("");
        if (text.trim() !== "") {
          known.add(fingerprint(text));
          known.add(`full:${normalizeText(text)}`);
        }
      }
      const last = rows[rows.length - 1];
      if (rows.length < 100 || last === undefined) return known;
      afterSeq = String(last.seq);
    }
    throw new Error("thread has too many messages to compare");
  }

  /**
   * Add messages that another app wrote into the session after this thread was
   * last shown. Only the missing exchanges are added, and only while the thread
   * is idle. Any failure leaves the thread exactly as it was.
   */
  async function syncThread(
    threadId: string,
    hostId: string,
    agent: HubAgent,
    sessionId: string,
  ): Promise<{ added: number; skipped?: string }> {
    const thread = await bb.sdk.threads.get({ threadId });
    if (thread.status !== "idle") return { added: 0, skipped: "the thread is busy, so nothing was added" };
    const known = await knownUserFingerprints(threadId);
    const listing = await fetchListing(hostId, agent, false);
    const target = listing.sessions.find((s) => s.sessionId === sessionId);
    const history = await host.call(
      "sessionHistory",
      {
        kind: agent.listing === "hermes-db" ? "hermes" : "acp",
        sessionId,
        cwd: target?.cwd ?? "/",
        command: agent.command,
        args: agent.args,
        env: {},
        limit: HISTORY_FETCH_LIMIT,
        timeoutMs: 60_000,
      },
      { hostId },
    );
    if (!history.ok) return { added: 0, skipped: history.error ?? "could not read the session" };
    const missing = toExchanges(history.messages).filter(
      (exchange) => !isKnownUserText(exchange.user, known),
    );
    if (missing.length === 0) return { added: 0 };
    // Copy only once the session has been quiet for a minute, judged from a fresh listing: copying while the agent is
    // still answering in another app froze half-finished replies, and a cached listing can be minutes old.
    const fresh = (await fetchListing(hostId, agent, true)).sessions.find((s) => s.sessionId === sessionId);
    const lastActive = fresh?.updatedAt ? Date.parse(fresh.updatedAt) : Number.NaN;
    if (Number.isFinite(lastActive) && Date.now() - lastActive < 60_000) {
      return { added: 0, skipped: "the session is still being used in another app, so it was left for the next sync" };
    }
    replayPlans.set(threadId, {
      entries: missing.map((exchange) => ({ user: exchange.user, replies: exchange.assistant })),
      expiresAt: Date.now() + REPLAY_PLAN_TTL_MS,
    });
    let added = 0;
    try {
      for (const exchange of missing) {
        if ((await bb.sdk.threads.get({ threadId })).status !== "idle") break;
        const seq = await latestSeq(threadId);
        await bb.sdk.threads.send({
          threadId,
          input: [{ type: "text", text: `${SYNC_MARK}${exchange.user}`, mentions: [] }],
          mode: "auto",
        });
        await waitForTurn(threadId, seq);
        added += 1;
      }
    } finally {
      replayPlans.delete(threadId);
    }
    return { added };
  }

  let continueLock: Promise<unknown> = Promise.resolve();

  async function continueSession(input: {
    hostId: string;
    agentId: string;
    sessionId: string;
    title?: string | null | undefined;
  }): Promise<{
    threadId: string;
    resumed: boolean;
    existing: boolean;
    synced: number;
    note: string;
  }> {
    const agent = agentById(input.agentId);
    if (agent === undefined) throw new Error(`Unknown agent "${input.agentId}"`);
    const run = async () => {
      // Continue a session only in the thread that owns it (see findOwnerThread).
      const owner = await findOwnerThread(input.sessionId);
      if (owner !== null) {
        if (await contextWasCleared(owner.id).catch(() => false)) {
          throw new Error(
            `The thread that owns this session (${owner.id}) was cleared, and bb only lets that thread resume it. Delete ${owner.id} (an old copy) and continue again.`,
          );
        }
        if (owner.archived) {
          await bb.sdk.threads.unarchive({ threadId: owner.id });
        }
        const outcome = await syncThread(owner.id, input.hostId, agent, input.sessionId).catch(
          (error: unknown) => ({
            added: 0,
            skipped: `sync skipped: ${explainBlockedResume(error)}`,
          }),
        );
        return {
          threadId: owner.id,
          resumed: true,
          existing: true,
          synced: outcome.added,
          note:
            outcome.added > 0
              ? `Opened the thread for this session (${owner.id}) and added ${outcome.added} newer exchange${outcome.added === 1 ? "" : "s"} from other apps.`
              : `Opened the thread for this session (${owner.id})${
                  outcome.skipped === undefined ? ", already up to date." : ` (${outcome.skipped}).`
                }`,
        };
      }
      const listing = await fetchListing(input.hostId, agent, true);
      if (!listing.ok) {
        throw new Error(listing.error ?? `${agent.displayName} is unavailable`);
      }
      const target = listing.sessions.find((s) => s.sessionId === input.sessionId);
      if (target === undefined) {
        throw new Error(
          `${agent.displayName} on this machine has no session ${input.sessionId}.`,
        );
      }

      const history = await host
        .call(
          "sessionHistory",
          {
            kind: agent.listing === "hermes-db" ? "hermes" : "acp",
            sessionId: input.sessionId,
            cwd: target.cwd ?? "/",
            command: agent.command,
            args: agent.args,
            env: {},
            limit: HISTORY_FETCH_LIMIT,
            timeoutMs: 60_000,
          },
          { hostId: input.hostId },
        )
        .catch(() => undefined);
      const exchanges = history?.ok === true ? toExchanges(history.messages) : [];
      const first = exchanges[0];

      const queue = pending.get(agent.providerId) ?? [];
      queue.push({
        sessionId: input.sessionId,
        plan: exchanges.map((exchange) => ({
          user: exchange.user,
          replies: exchange.assistant,
        })),
        expiresAt: Date.now() + PENDING_TTL_MS,
      });
      pending.set(agent.providerId, queue);

      // The first earlier message creates the thread, so the agent session is
      // resumed while the earlier turns are replayed as ordinary bb messages.
      // Run in the session's own directory so bb does not invent a folder for
      // it. bb only allows a real directory inside a real project, so use the
      // project that already has this folder on this machine, or create one.
      // A session with no usable directory falls back to bb's personal workspace.
      const threadTitle =
        (input.title ?? target.title?.split("\n")[0]?.trim() ?? "").slice(0, 100) ||
        `Continue ${agent.displayName} session`;
      const startThread = (
        projectId: string,
        workspace: { type: "personal" } | { type: "unmanaged"; path: string },
      ) =>
        bb.sdk.threads.spawn({
          projectId,
          environment: { type: "host", hostId: input.hostId, workspace },
          providerId: agent.providerId,
          title: threadTitle,
          prompt: first?.user ?? "Continue where we left off.",
        });
      // A session with no recorded folder runs in the machine's home folder,
      // never in a folder bb makes up.
      const recorded = target.cwd !== null && target.cwd.startsWith("/") ? target.cwd : null;
      const realDirectory =
        recorded ??
        (await host.call("hostHome", {}, { hostId: input.hostId }).then(
          (info) => info.home,
          () => null,
        ));
      let thread;
      try {
        if (realDirectory === null) throw new Error("no directory recorded");
        const projectId = await projectForDirectory(input.hostId, realDirectory);
        thread = await startThread(projectId, { type: "unmanaged", path: realDirectory });
      } catch (error) {
        bb.log.info(
          `Session Hub: using the personal workspace for ${input.sessionId} (${String(error)})`,
        );
        thread = await startThread("proj_personal", { type: "personal" });
      }
      const threadId = String(thread.id);

      let failure: string | null = null;
      try {
        if (first !== undefined) await waitForTurn(threadId, "0");
        for (const exchange of exchanges.slice(1)) {
          const seq = await latestSeq(threadId);
          await bb.sdk.threads.send({
            threadId,
            input: [{ type: "text", text: exchange.user, mentions: [] }],
            mode: "auto",
          });
          await waitForTurn(threadId, seq);
        }
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      } finally {
        replayPlans.delete(threadId);
      }

      // bb records which agent session a thread ended up on. The bridge can
      // fall back to a brand-new session if loading fails, so check it.
      const actual = failure === null ? await boundSession(threadId).catch(() => null) : null;
      const resumed = failure === null && actual === input.sessionId;
      cache.delete(`${input.hostId}|${agent.agentId}`);
      if (resumed) {
        openThreads.set(threadId, input.sessionId);
        void bb.storage.kv.set(OPEN_KEY, Object.fromEntries(openThreads));
      }
      const replayed = exchanges.length;
      return {
        threadId,
        resumed,
        existing: false,
        synced: 0,
        note: resumed
          ? `Resumed session ${input.sessionId} in thread ${threadId}${
              replayed > 0
                ? `, with the last ${replayed} exchange${replayed === 1 ? "" : "s"} shown above. The agent has the full history.`
                : "."
            }`
          : failure !== null
            ? `Thread ${threadId} could not load session ${input.sessionId}: ${failure}.`
            : `Thread ${threadId} is NOT on session ${input.sessionId} (it is on ${actual ?? "an unknown session"}): the agent could not load the original, so treat this as a fresh session.`,
      };
    };
    const result = continueLock.then(run, run);
    continueLock = result.catch(() => undefined);
    return result;
  }

  bb.rpc.register(rpcContract, {
    hub_overview: async () => ({
      hosts: await connectedHosts(),
      agents: AGENTS.map((agent) => ({
        agentId: agent.agentId,
        displayName: agent.displayName,
        providerId: agent.providerId,
      })),
    }),
    hub_sessions: async (input) => {
      const agent = agentById(input.agentId);
      if (agent === undefined) throw new Error(`Unknown agent "${input.agentId}"`);
      return listedSessions(input.hostId, agent, input.refresh === true);
    },
    hub_continue: async (input) => continueSession(input),
    hub_thread_agents: async () =>
      (await bb.sdk.threads.list())
        .filter((thread) => thread.archivedAt === null && (thread.providerId ?? "").startsWith("hub-"))
        .map((thread) => ({ threadId: thread.id, agentId: (thread.providerId ?? "").slice("hub-".length) })),
  });

  // A resumed session lives in the agent process's memory. Left loaded, it
  // goes stale as soon as another app (the Hermes app, Claude Code, the CLI)
  // continues the same session, and some agents (Codex) allow only one process
  // per session. So once a session's thread has been idle for a while, release
  // it: the next message in bb reloads the session fresh from its store.
  const settings = bb.settings.define({
    releaseIdleSeconds: {
      type: "number",
      label: "Release idle sessions after (seconds)",
      description:
        "Lets other apps take over a session bb was using. 0 keeps sessions loaded.",
      default: 45,
    },
    autoSyncMinutes: {
      type: "number",
      label: "Auto-sync session threads every (minutes)",
      description:
        "Adds newer exchanges from other apps to each session's thread, so every bb shows the latest. 0 turns it off.",
      default: 15,
    },
  });

  const SESSION_PROVIDERS = new Set([
    ...AGENTS.map((agent) => agent.providerId),
    "acp-hermes-agent",
    "claude-code",
    "codex",
  ]);
  const releasedAt = new Map<string, number>();

  // Added 2026-09-26: keep every server's copy of a session's thread current. A session that keeps going somewhere else
  // (the relay web page, another bb app, the agent's own UI) used to show up stale here until someone clicked Continue.
  // Every autoSyncMinutes, each idle hub thread that OWNS its session gets the newer exchanges added (syncThread only
  // replays what the thread is missing, and skips busy threads).
  bb.background.service("sync-bound-threads", {
    async start(signal: AbortSignal): Promise<void> {
      while (!signal.aborted) {
        let minutes = 15;
        try {
          minutes = (await settings.get()).autoSyncMinutes;
        } catch {
          // settings unreadable: keep the default
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.max(0.5, minutes > 0 ? minutes : 1) * 60_000);
          signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
        });
        if (signal.aborted || !(minutes > 0)) continue;
        try {
          const threads = (await bb.sdk.threads.list())
            .filter((thread) => thread.status === "idle" && thread.archivedAt === null)
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .slice(0, 12);
          let added = 0;
          for (const thread of threads) {
            if (signal.aborted) break;
            const agent = AGENTS.find((candidate) => candidate.providerId === thread.providerId);
            const sessionId = bound.get(thread.id) ?? openThreads.get(thread.id);
            const hostId = (thread as { environmentHostId?: string | null }).environmentHostId;
            if (agent === undefined || sessionId === undefined || !hostId) continue;
            if ((await findOwnerThread(sessionId))?.id !== thread.id) continue;
            const outcome = await syncThread(thread.id, hostId, agent, sessionId).catch(() => ({ added: 0 }));
            added += outcome.added;
          }
          if (added > 0) bb.log.info(`Session Hub: auto-sync added ${added} newer exchange(s) to session threads`);
        } catch (error) {
          bb.log.debug(`Session Hub: auto-sync pass failed: ${String(error)}`);
        }
      }
    },
  });

  bb.background.service("release-idle-sessions", {
    async start(signal: AbortSignal): Promise<void> {
      while (!signal.aborted) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 10_000);
          signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
        });
        if (signal.aborted) break;
        try {
          const { releaseIdleSeconds } = await settings.get();
          if (!(releaseIdleSeconds > 0)) continue;
          const threads = await bb.sdk.threads.list();
          for (const thread of threads) {
            if (!SESSION_PROVIDERS.has(thread.providerId ?? "")) continue;
            if (thread.status !== "idle" || thread.archivedAt !== null) continue;
            // A thread that is not the owner of its session can never resume
            // it, so it must keep its agent loaded instead of being released.
            const boundTo = bound.get(thread.id);
            if (boundTo !== undefined && (await findOwnerThread(boundTo))?.id !== thread.id) continue;
            // A thread's own updatedAt does not move while it chats, so use the
            // time of its latest event as "last activity".
            const newest = (
              await bb.sdk.threads.events.list({
                threadId: thread.id,
                order: "desc",
                limit: "1",
              })
            )[0];
            const lastActivity = newest?.createdAt ?? thread.updatedAt;
            if ((Date.now() - lastActivity) / 1000 < releaseIdleSeconds) continue;
            if (releasedAt.get(thread.id) === lastActivity) continue;
            await bb.sdk.threads.stop({ threadId: thread.id });
            releasedAt.set(thread.id, lastActivity);
          }
        } catch (error) {
          bb.log.debug(`Session Hub: idle release pass failed: ${String(error)}`);
        }
      }
    },
  });

  const usage =
    `Usage:\n  bb session-hub list [--json]\n  bb session-hub doctor [--fix]\n  bb session-hub continue <${AGENTS.map((agent) => agent.agentId).join("|")}> <session-id> --host <host-id>`;
  bb.cli.register({
    name: "session-hub",
    summary: "List agent sessions on every machine and continue them in bb",
    commands: [
      { name: "list", summary: "List resumable sessions", usage: "bb session-hub list [--json]" },
      {
        name: "doctor",
        summary: "Check Session Hub and Hermes bookkeeping; --fix puts borrowed flags back",
        usage: "bb session-hub doctor [--fix]",
      },
      {
        name: "continue",
        summary: "Continue a session in a new bb thread",
        usage: "bb session-hub continue <agent> <session-id> --host <host-id>",
      },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const args = argv.filter((arg) => arg !== "--json");
      const [command, ...rest] = args;
      if (command === "list") {
        const hosts = await connectedHosts();
        const rows = await Promise.all(
          hosts.flatMap((entry) =>
            AGENTS.map(async (agent) => ({
              host: entry,
              agent,
              listing: await listedSessions(entry.hostId, agent, true),
            })),
          ),
        );
        if (json) {
          const compact = rows.map(({ host: entry, agent, listing }) => ({
            host: entry,
            agent: agent.agentId,
            ok: listing.ok,
            error: listing.error,
            total: listing.sessions.length,
            sessions: listing.sessions.slice(0, 100),
          }));
          return { exitCode: 0, stdout: JSON.stringify(compact) };
        }
        const lines: string[] = [];
        for (const { host: entry, agent, listing } of rows) {
          lines.push(
            `${entry.name} (${entry.hostId}) / ${agent.displayName}: ${
              listing.ok
                ? `${listing.sessions.length} session(s)`
                : `unavailable (${listing.error ?? "unknown"})`
            }`,
          );
          for (const session of listing.sessions.slice(0, 15)) {
            lines.push(
              `  ${session.sessionId}  ${session.updatedAt ?? ""}  ${session.title ?? "(untitled)"}`.slice(0, 200),
            );
          }
        }
        return { exitCode: 0, stdout: lines.join("\n") || "No connected machines." };
      }
      if (command === "doctor") {
        const repair = rest.includes("--fix");
        const hosts = await connectedHosts();
        const lines: string[] = [];
        let problems = 0;
        for (const entry of hosts) {
          lines.push(`${entry.name} (${entry.hostId})`);
          for (const agent of AGENTS) {
            const listing = await fetchListing(entry.hostId, agent, true);
            lines.push(
              `  ${agent.displayName}: ${
                listing.ok ? `ok, ${listing.sessions.length} session(s)` : `PROBLEM: ${listing.error ?? "unavailable"}`
              }`,
            );
          }
          const health = await host
            .call("hermesDoctor", { repair, timeoutMs: 30_000 }, { hostId: entry.hostId })
            .catch(() => undefined);
          if (health === undefined || !health.ok) {
            lines.push("  Hermes bookkeeping: not present on this machine");
            continue;
          }
          if (health.repaired > 0) lines.push(`  Hermes: put ${health.repaired} borrowed session flag(s) back`);
          if (health.stuckBorrowed.length > 0) {
            problems += 1;
            lines.push(
              `  Hermes: PROBLEM ${health.stuckBorrowed.length} session flag(s) still borrowed (run "bb session-hub doctor --fix")`,
            );
          } else {
            lines.push("  Hermes: no borrowed session flags left over");
          }
          if (health.foldersReset > 0) lines.push(`  Hermes: set ${health.foldersReset} session folder(s) back (backup saved)`);
          if (health.bbFolderSessions.length > 0) {
            problems += 1;
            lines.push(
              `  Hermes: PROBLEM ${health.bbFolderSessions.length} session(s) remember a bb-made folder (run "bb session-hub doctor --fix")`,
            );
          }
          if (health.patchedInterruptFix) lines.push("  Hermes: applied the interrupt fix (backup saved next to the file)");
          if (health.interruptFixPresent === false) {
            problems += 1;
            lines.push("  Hermes: PROBLEM the interrupt fix is missing (a message sent mid-turn can wedge the session)");
          } else if (health.interruptFixPresent === true) {
            lines.push("  Hermes: interrupt fix present");
          }
        }
        lines.push(problems === 0 ? "All checks passed." : `${problems} problem(s) found.`);
        return { exitCode: problems === 0 ? 0 : 1, stdout: lines.join("\n") };
      }
      if (command === "continue") {
        const hostIndex = rest.indexOf("--host");
        const hostId = hostIndex === -1 ? undefined : rest[hostIndex + 1];
        const [agentId, sessionId] = rest;
        if (hostId === undefined || agentId === undefined || sessionId === undefined) {
          return { exitCode: 1, stderr: usage };
        }
        const outcome = await continueSession({ hostId, agentId, sessionId });
        return {
          exitCode: outcome.resumed ? 0 : 2,
          stdout: json ? JSON.stringify(outcome) : outcome.note,
        };
      }
      return { exitCode: command === undefined ? 0 : 1, stdout: usage };
    },
  });

  bb.onDispose(() => {
    pending.clear();
    cache.clear();
  });

  // ---- provider-pi cache-refresh watcher ----
  let lastSeenPiAuthMtimeMs = readPiAuthMtimeMs();
  const piAuthPollTimer = setInterval(() => {
    const current = readPiAuthMtimeMs();
    if (current > lastSeenPiAuthMtimeMs && current > 0) {
      lastSeenPiAuthMtimeMs = current;
      refreshProviderPiCache();
    }
  }, PI_AUTH_POLL_INTERVAL_MS);
  piAuthPollTimer.unref?.();
  bb.onDispose(() => clearInterval(piAuthPollTimer));
}
