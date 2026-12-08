import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { experimental_defineProviderBridge } from "@get-bb/plugin-sdk/provider-bridge";
import { experimental_acpProviderBridge } from "@get-bb/plugin-sdk/provider-bridge/acp";
import { hubHostContract, type ListSessionsOutput } from "./contract.js";

// ---------------------------------------------------------------------------
// Hermes: borrowing sessions the ACP would otherwise refuse
//
// Hermes' ACP restores a session only when its `source` column is "acp", and
// everything after that check is generic. So a session created by the Hermes
// CLI, desktop app or Telegram is borrowed: its source is set to "acp" while
// bb is using it and the original value is put back after a quiet period.
// Every change is recorded in ~/.hermes/hub-source-map.json and a dated backup
// of state.db is taken before the first change of the day.

const PY_HOME = `home = os.environ.get('HERMES_HOME') or os.path.expanduser('~/.hermes')
db = os.path.join(home, 'state.db')
`;

const HERMES_SOURCE_SCRIPT = `import sqlite3, os, json, sys, time
${PY_HOME}
mode = sys.argv[1]
sid = sys.argv[2] if len(sys.argv) > 2 else ''
mapf = os.path.join(home, 'hub-source-map.json')
if not os.path.exists(db):
    print(json.dumps({'ok': False, 'error': 'no Hermes database'}))
    raise SystemExit
try:
    m = json.load(open(mapf))
except Exception:
    m = {}
c = sqlite3.connect(db, timeout=15)
borrowed = False
if mode == 'borrow':
    row = c.execute('select source from sessions where id=?', (sid,)).fetchone()
    if row is None:
        print(json.dumps({'ok': False, 'error': 'no such session'}))
        raise SystemExit
    if row[0] != 'acp':
        bk = db + '.hub-backup-' + time.strftime('%Y%m%d')
        if not os.path.exists(bk):
            b = sqlite3.connect(bk)
            c.backup(b)
            b.close()
        m[sid] = row[0]
        json.dump(m, open(mapf, 'w'))
        c.execute("update sessions set source='acp' where id=?", (sid,))
        c.commit()
        borrowed = True
elif mode == 'return':
    orig = m.get(sid)
    if orig:
        c.execute("update sessions set source=? where id=? and source='acp'", (orig, sid))
        c.commit()
        m.pop(sid, None)
        json.dump(m, open(mapf, 'w'))
elif mode == 'return-all':
    for k, orig in list(m.items()):
        c.execute("update sessions set source=? where id=? and source='acp'", (orig, k))
    c.commit()
    json.dump({}, open(mapf, 'w'))
print(json.dumps({'ok': True, 'borrowed': borrowed}))
`;

const BORROW_QUIET_MS = 90_000;
const borrowedTimers = new Map<string, ReturnType<typeof setTimeout>>();
const notBorrowable = new Set<string>();
// Hermes sessions this bridge has resumed; only these are borrowed on later turns.
const hermesSessionIds = new Set<string>();

function pythonEnv(): NodeJS.ProcessEnv {
  const home = process.env.HOME ?? "";
  return {
    ...process.env,
    PATH: `${home}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ""}`,
  };
}

function returnSession(sessionId: string): void {
  const timer = borrowedTimers.get(sessionId);
  if (timer !== undefined) clearTimeout(timer);
  borrowedTimers.delete(sessionId);
  spawn("python3", ["-c", HERMES_SOURCE_SCRIPT, "return", sessionId], {
    env: pythonEnv(),
    stdio: "ignore",
  }).on("error", () => undefined);
}

function returnAllSync(): void {
  for (const timer of borrowedTimers.values()) clearTimeout(timer);
  borrowedTimers.clear();
  spawnSync("python3", ["-c", HERMES_SOURCE_SCRIPT, "return-all"], {
    env: pythonEnv(),
    stdio: "ignore",
    timeout: 15_000,
  });
}

function scheduleReturn(sessionId: string): void {
  const timer = setTimeout(() => returnSession(sessionId), BORROW_QUIET_MS);
  timer.unref();
  borrowedTimers.set(sessionId, timer);
}

/** Make the session restorable by Hermes' ACP for as long as it is in use. */
function touchHermesSession(sessionId: string): void {
  const existing = borrowedTimers.get(sessionId);
  if (existing !== undefined) {
    clearTimeout(existing);
    scheduleReturn(sessionId);
    return;
  }
  if (notBorrowable.has(sessionId)) return;
  const result = spawnSync("python3", ["-c", HERMES_SOURCE_SCRIPT, "borrow", sessionId], {
    env: pythonEnv(),
    encoding: "utf8",
    timeout: 30_000,
  });
  try {
    const outcome = JSON.parse(result.stdout) as { ok?: boolean; borrowed?: boolean };
    if (outcome.ok === true && outcome.borrowed === true) scheduleReturn(sessionId);
    else notBorrowable.add(sessionId);
  } catch {
    notBorrowable.add(sessionId);
  }
}

// ---------------------------------------------------------------------------
// Bridge: resume by session id, and replay the earlier conversation
//
// bb draws user bubbles only from its own messages, and its ACP bridge throws
// away the history an agent replays while loading a session. So the plugin
// server re-sends the earlier user messages as real bb messages, and this
// bridge answers those turns straight from the recorded replies without ever
// calling the agent. Once the recorded turns are used up, turns go to the
// resumed agent session as usual, and nothing was written into that session.

interface BridgeMessage {
  id?: number | string;
  method?: string;
  params?: {
    threadId?: string;
    clientRequestId?: string;
    providerThreadId?: string;
    input?: unknown;
    options?: {
      providerOptions?: {
        hubResumeSessionId?: unknown;
        hubReplayPlan?: unknown;
        acpLaunchSpec?: { displayName?: string };
      };
    };
  };
}

interface ReplayEntry {
  user: string;
  replies: string[];
}

/** bb thread id -> recorded turns still to replay, and how many are used. */
const replayPlans = new Map<string, { plan: ReplayEntry[]; cursor: number }>();

function asPlan(value: unknown): ReplayEntry[] | null {
  if (!Array.isArray(value)) return null;
  const plan: ReplayEntry[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) return null;
    const { user, replies } = entry as { user?: unknown; replies?: unknown };
    if (
      typeof user !== "string" ||
      !Array.isArray(replies) ||
      !replies.every((reply) => typeof reply === "string")
    ) {
      return null;
    }
    plan.push({ user, replies: replies as string[] });
  }
  return plan;
}

// Invisible marker the server puts in front of every message its sync sends. Keep in sync with server.ts.
const SYNC_MARK = "⁣";

function fingerprint(text: string): string {
  return text.replaceAll(SYNC_MARK, "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 160);
}

function inputText(input: unknown): string {
  if (!Array.isArray(input)) return "";
  return input
    .map((part) =>
      typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .join("");
}

function writeLine(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function writeDeltas(threadId: string, deltas: Record<string, unknown>[]): void {
  writeLine({ jsonrpc: "2.0", method: "thread/delta", params: { threadId, deltas } });
}

let replayCounter = 0;

/** Answer one turn the way the ACP bridge would, from recorded text. */
function replayTurn(
  requestId: number | string,
  threadId: string,
  clientRequestId: string,
  replies: string[],
): void {
  writeDeltas(threadId, [{ kind: "turn.open" }]);
  writeDeltas(threadId, [{ kind: "input.accepted", clientRequestId }]);
  writeLine({ jsonrpc: "2.0", id: requestId, result: { threadId } });
  const deltas: Record<string, unknown>[] = [];
  for (const text of replies) {
    replayCounter += 1;
    const key = { channel: `hub-replay-${replayCounter}` };
    deltas.push({ kind: "item.textDelta", key, channel: "agentMessage", text });
    deltas.push({ kind: "item.textClose", key, channel: "agentMessage" });
  }
  deltas.push({ kind: "turn.boundary", status: "completed", claimIfIdle: true });
  writeDeltas(threadId, deltas);
}

/** Returns the line to hand to the real bridge, or null when it was handled here. */
// Hub providers exist only to continue sessions picked on the Session Hub page. Reporting "not installed" keeps them
// out of the new-thread agent picker, where they looked like duplicates of bb's own agents. bb still adds a thread's
// own provider back, so threads opened from Session Hub keep working; app.tsx registers their sidebar icons.
function answerHealth(line: string): boolean {
  if (!line.includes('"provider/health"')) return false;
  try {
    const message = JSON.parse(line) as { id?: unknown; method?: unknown };
    if (message.method !== "provider/health" || message.id === undefined) return false;
    writeLine({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        supported: true,
        health: {
          status: "not_installed",
          statusMessage: "Opened only from Session Hub",
          accountEmail: null,
          planLabel: null,
          installedVersion: null,
          minimumSupportedVersion: null,
          canInstall: false,
          canUpdate: false,
          loginCommand: null,
        },
      },
    });
    return true;
  } catch {
    return false;
  }
}

function analyzeLine(line: string): string | null {
  if (answerHealth(line)) return null;
  if (!line.includes('"thread/') && !line.includes('"turn/')) return line;
  try {
    const message = JSON.parse(line) as BridgeMessage;
    const params = message.params;
    if (params === undefined || message.method === undefined) return line;
    const providerOptions = params.options?.providerOptions;
    const threadId = params.threadId;

    if (typeof threadId === "string" && providerOptions !== undefined) {
      const plan = asPlan(providerOptions.hubReplayPlan);
      if (plan === null) replayPlans.delete(threadId);
      else if (!replayPlans.has(threadId)) replayPlans.set(threadId, { plan, cursor: 0 });
    }

    if (
      message.method === "turn/start" &&
      message.id !== undefined &&
      typeof threadId === "string" &&
      typeof params.clientRequestId === "string"
    ) {
      const state = replayPlans.get(threadId);
      const planned = state?.plan[state.cursor];
      // Only answer from the recording when the message is exactly the one the
      // plan expects. Anything else (a message you typed) goes to the agent.
      if (
        state !== undefined &&
        planned !== undefined &&
        fingerprint(inputText(params.input)) === fingerprint(planned.user)
      ) {
        state.cursor += 1;
        replayTurn(message.id, threadId, params.clientRequestId, planned.replies);
        return null;
      }
    }

    // A synced message is a copy of something already in the agent's session. If it did not match the replay plan
    // above, answer it empty rather than forward it, so a sync can never prompt the agent a second time.
    if (
      message.method === "turn/start" &&
      message.id !== undefined &&
      typeof threadId === "string" &&
      typeof params.clientRequestId === "string" &&
      inputText(params.input).includes(SYNC_MARK)
    ) {
      replayTurn(message.id, threadId, params.clientRequestId, []);
      return null;
    }

    let rewritten = false;
    const resumeId = providerOptions?.hubResumeSessionId;
    if (
      message.method === "thread/start" &&
      typeof resumeId === "string" &&
      resumeId !== ""
    ) {
      message.method = "thread/resume";
      params.providerThreadId = resumeId;
      rewritten = true;
    }

    const sessionId = params.providerThreadId;
    if (typeof sessionId === "string" && sessionId !== "") {
      const isHermes = providerOptions?.acpLaunchSpec?.displayName === "Hermes";
      if (isHermes && message.method === "thread/resume") hermesSessionIds.add(sessionId);
      if (
        hermesSessionIds.has(sessionId) &&
        (message.method === "thread/resume" ||
          message.method === "turn/start" ||
          message.method === "turn/steer")
      ) {
        touchHermesSession(sessionId);
      }
    }
    return rewritten ? JSON.stringify(message) : line;
  } catch {
    // Not JSON we understand: hand it to the real bridge untouched.
    return line;
  }
}

const {
  experimental_apiVersion: _apiVersion,
  handleLine: baseHandleLine,
  onClose: baseOnClose,
  onSigterm: baseOnSigterm,
  onSigint: baseOnSigint,
  ...bridgeRest
} = experimental_acpProviderBridge;

process.on("exit", returnAllSync);

export const experimental_providerBridge = experimental_defineProviderBridge({
  ...bridgeRest,
  handleLine: (line: string) => {
    const forwarded = analyzeLine(line);
    if (forwarded !== null) baseHandleLine(forwarded);
  },
  onClose: () => {
    returnAllSync();
    baseOnClose?.();
  },
  onSigterm: () => {
    returnAllSync();
    baseOnSigterm?.();
  },
  onSigint: () => {
    returnAllSync();
    baseOnSigint?.();
  },
});

// ---------------------------------------------------------------------------
// Host RPC: listing and reading earlier messages

interface AcpSessionInfo {
  sessionId?: unknown;
  title?: unknown;
  cwd?: unknown;
  updatedAt?: unknown;
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** Runs an ACP agent long enough to ask it one question, then stops it. */
function withAcpAgent<T>(
  command: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
  run: (helpers: {
    request: (method: string, params: unknown) => Promise<unknown>;
    onNotification: (handler: (message: Record<string, unknown>) => void) => void;
  }) => Promise<T>,
  onFailure: (error: string) => T,
): Promise<T> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const pending = new Map<number, (result: unknown) => void>();
    let buffer = "";
    let settled = false;
    let notify: (message: Record<string, unknown>) => void = () => undefined;
    const finish = (value: T): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      resolve(value);
    };
    const timer = setTimeout(
      () => finish(onFailure(`timed out after ${Math.round(timeoutMs / 1000)}s`)),
      timeoutMs,
    );
    child.on("error", (error) => finish(onFailure(error.message)));
    child.on("exit", () => finish(onFailure("agent exited before answering")));
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const raw = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (raw === "") continue;
        try {
          const message = JSON.parse(raw) as Record<string, unknown> & {
            id?: number;
            result?: unknown;
            error?: { message?: string };
          };
          if (typeof message.id === "number" && pending.has(message.id)) {
            const waiter = pending.get(message.id);
            pending.delete(message.id);
            waiter?.(message.error ?? message.result);
          } else if (typeof message.method === "string") {
            notify(message);
          }
        } catch {
          // Ignore non-JSON output.
        }
      }
    });
    let nextId = 1;
    const request = (method: string, params: unknown): Promise<unknown> =>
      new Promise((resolveRequest) => {
        const id = nextId++;
        pending.set(id, resolveRequest);
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    void run({
      request,
      onNotification: (handler) => {
        notify = handler;
      },
    }).then(finish, (error: unknown) => finish(onFailure(String(error))));
  });
}

function listOnce(
  command: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<ListSessionsOutput> {
  let loadSession = false;
  const sessions: ListSessionsOutput["sessions"] = [];
  return withAcpAgent<ListSessionsOutput>(
    command,
    args,
    env,
    timeoutMs,
    async ({ request }) => {
      const init = (await request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      })) as { agentCapabilities?: { loadSession?: boolean } };
      loadSession = init?.agentCapabilities?.loadSession === true;
      let cursor: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const reply = (await request(
          "session/list",
          cursor === undefined ? {} : { cursor },
        )) as { sessions?: AcpSessionInfo[]; nextCursor?: string; message?: string };
        if (reply?.sessions === undefined) {
          return {
            ok: false,
            loadSession,
            sessions,
            error: reply?.message ?? "session/list is not supported by this agent",
          };
        }
        for (const item of reply.sessions) {
          const sessionId = asStringOrNull(item.sessionId);
          if (sessionId === null) continue;
          sessions.push({
            sessionId,
            title: asStringOrNull(item.title),
            cwd: asStringOrNull(item.cwd),
            updatedAt: asStringOrNull(item.updatedAt),
            detail: null,
          });
        }
        if (typeof reply.nextCursor !== "string" || reply.nextCursor === "") break;
        cursor = reply.nextCursor;
      }
      return { ok: true, loadSession, sessions, error: null };
    },
    (error) => ({ ok: false, loadSession, sessions, error }),
  );
}

interface HistoryMessage {
  role: "user" | "assistant";
  text: string;
}
type HistoryResult = { messages: HistoryMessage[]; total: number } | null;

// Claude Code and Codex replay a session's messages when it is loaded; read
// them from a short-lived load of their own so the bridge's copy is untouched.
function readAcpHistory(input: {
  command: string;
  args: string[];
  env: Record<string, string>;
  sessionId: string;
  cwd: string;
  limit: number;
  timeoutMs: number;
}): Promise<HistoryResult> {
  const collected: (HistoryMessage & { messageId: string | null })[] = [];
  return withAcpAgent<HistoryResult>(
    input.command,
    input.args,
    input.env,
    input.timeoutMs,
    async ({ request, onNotification }) => {
      onNotification((message) => {
        if (message.method !== "session/update") return;
        const update = (
          message.params as {
            update?: {
              sessionUpdate?: string;
              messageId?: string;
              content?: { type?: string; text?: string };
            };
          }
        )?.update;
        const kind = update?.sessionUpdate;
        if (
          (kind !== "user_message_chunk" && kind !== "agent_message_chunk") ||
          update?.content?.type !== "text" ||
          typeof update.content.text !== "string"
        ) {
          return;
        }
        const role = kind === "user_message_chunk" ? "user" : "assistant";
        const messageId = update.messageId ?? null;
        const last = collected[collected.length - 1];
        if (
          last !== undefined &&
          last.role === role &&
          (messageId === null || last.messageId === messageId)
        ) {
          last.text += update.content.text;
        } else {
          collected.push({ role, text: update.content.text, messageId });
        }
      });
      await request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const loaded = await request("session/load", {
        sessionId: input.sessionId,
        cwd: input.cwd,
        mcpServers: [],
      });
      if (loaded === null || (loaded as { message?: string }).message !== undefined) {
        return null;
      }
      const kept = collected
        .filter((m) => m.text.trim() !== "")
        .map(({ role, text }) => ({ role, text }));
      return { messages: kept.slice(-input.limit), total: kept.length };
    },
    () => null,
  );
}

const HERMES_HISTORY_SCRIPT = `import sqlite3, os, json, sys
${PY_HOME}
sid = sys.argv[1]
limit = int(sys.argv[2])
if not os.path.exists(db):
    print(json.dumps({'error': 'no Hermes database'}))
    raise SystemExit
c = sqlite3.connect('file:' + db + '?mode=ro', uri=True)
base = "from messages where session_id=? and role in ('user', 'assistant') and content is not null and trim(content) != ''"
try:
    total = c.execute("select count(*) " + base + " and coalesce(active, 1) = 1", (sid,)).fetchone()[0]
    rows = c.execute("select role, content " + base + " and coalesce(active, 1) = 1 order by timestamp desc, id desc limit ?", (sid, limit)).fetchall()
except sqlite3.OperationalError:
    total = c.execute("select count(*) " + base, (sid,)).fetchone()[0]
    rows = c.execute("select role, content " + base + " order by timestamp desc, id desc limit ?", (sid, limit)).fetchall()
rows.reverse()
print(json.dumps({'total': total, 'messages': [{'role': r[0], 'text': r[1]} for r in rows]}))
`;

// Hermes' ACP only lists sessions it created itself (source "acp"). Its own
// database also holds the CLI, desktop and Telegram conversations, so read it
// directly, read-only. Rows with a parent are sub-agent runs, not conversations.
const HERMES_LIST_SCRIPT = `import sqlite3, os, json, datetime
${PY_HOME}
if not os.path.exists(db):
    print(json.dumps({'error': 'no Hermes database at ' + db}))
    raise SystemExit
c = sqlite3.connect('file:' + db + '?mode=ro', uri=True)
c.row_factory = sqlite3.Row
def iso(v):
    try:
        return datetime.datetime.fromtimestamp(float(v), datetime.timezone.utc).isoformat().replace('+00:00', 'Z')
    except Exception:
        return None
try:
    rows = c.execute("select id, source, title, display_name, cwd, started_at, last_activity_at, ended_at, message_count, archived from sessions where parent_session_id is null and coalesce(hidden, 0) = 0").fetchall()
except sqlite3.OperationalError:
    rows = c.execute("select id, source, title, null as display_name, null as cwd, started_at, null as last_activity_at, ended_at, message_count, 0 as archived from sessions where parent_session_id is null").fetchall()
mapf = os.path.join(home, 'hub-source-map.json')
try:
    borrowed = json.load(open(mapf))
except Exception:
    borrowed = {}
out = []
for r in rows:
    title = r['title'] or r['display_name']
    if not title:
        m = c.execute("select content from messages where session_id=? and role='user' and content is not null and content != '' order by timestamp limit 1", (r['id'],)).fetchone()
        title = ((m[0] if m else '') or '')[:120] or None
    stamps = [x for x in (r['last_activity_at'], r['ended_at'], r['started_at']) if x is not None]
    ts = max(stamps) if stamps else None
    source = borrowed.get(r['id']) or r['source']
    detail = str(source) + ' · ' + str(r['message_count'] or 0) + ' msgs' + (' · archived' if r['archived'] else '')
    out.append({'sessionId': r['id'], 'title': title, 'cwd': r['cwd'], 'updatedAt': iso(ts) if ts is not None else None, 'detail': detail})
print(json.dumps({'sessions': out}))
`;

const HERMES_DOCTOR_SCRIPT = `import os, json, sys, sqlite3
${PY_HOME}
repair = sys.argv[1] == '1'
mapf = os.path.join(home, 'hub-source-map.json')
if not os.path.exists(db):
    print(json.dumps({'error': 'no Hermes database'}))
    raise SystemExit
try:
    m = json.load(open(mapf))
except Exception:
    m = {}
stuck = sorted(m.keys())
repaired = 0
if repair and m:
    c = sqlite3.connect(db, timeout=15)
    for k, orig in m.items():
        c.execute("update sessions set source=? where id=? and source='acp'", (orig, k))
        repaired += 1
    c.commit()
    json.dump({}, open(mapf, 'w'))
    stuck = []
# Sessions whose saved folder is one bb made (Personal workspace), not the
# person's own: Hermes restores a session in its saved folder.
def is_bb_folder(v):
    return isinstance(v, str) and ('.bb-machines' in v or 'environment-personal-workspace' in v or '/.bb/plugins/' in v)
bb_rows = []
conn = sqlite3.connect(db, timeout=15)
for sid, col, mc in conn.execute("select id, cwd, model_config from sessions where model_config is not null"):
    try:
        meta = json.loads(mc)
    except Exception:
        continue
    if isinstance(meta, dict) and is_bb_folder(meta.get('cwd')):
        bb_rows.append((sid, col, meta))
bb_sessions = [r[0] for r in bb_rows]
folders_reset = 0
if repair and bb_rows:
    import time
    bk = db + '.hub-backup-' + time.strftime('%Y%m%d')
    if not os.path.exists(bk):
        b = sqlite3.connect(bk)
        conn.backup(b)
        b.close()
    for sid, col, meta in bb_rows:
        if is_bb_folder(col) or not col:
            meta.pop('cwd', None)
        else:
            meta['cwd'] = col
        conn.execute("update sessions set model_config=? where id=?", (json.dumps(meta), sid))
        folders_reset += 1
    conn.commit()
    bb_sessions = []
fix = None
patched = False
OLD = 'final_response = result.get("final_response", "")'
NEW = 'final_response = result.get("final_response") or ""'
cand = os.path.join(home, 'hermes-agent', 'acp_adapter', 'server.py')
if os.path.exists(cand):
    src = open(cand).read()
    fix = NEW in src
    if repair and not fix and src.count(OLD) == 1:
        updated = src.replace(OLD, NEW)
        compile(updated, cand, 'exec')
        bk = cand + '.bak-hub'
        if not os.path.exists(bk):
            open(bk, 'w').write(src)
        open(cand, 'w').write(updated)
        fix = True
        patched = True
print(json.dumps({'stuckBorrowed': stuck, 'interruptFixPresent': fix, 'repaired': repaired, 'patched': patched, 'bbFolderSessions': bb_sessions, 'foldersReset': folders_reset}))
`;

function runPython(
  script: string,
  args: string[],
  timeoutMs: number,
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    const child = spawn("python3", ["-c", script, ...args], {
      env: pythonEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (value: { ok: true; data: unknown } | { ok: false; error: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      resolve(value);
    };
    const timer = setTimeout(
      () => done({ ok: false, error: `timed out after ${Math.round(timeoutMs / 1000)}s` }),
      timeoutMs,
    );
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", (error) => done({ ok: false, error: error.message }));
    child.on("close", () => {
      try {
        const data = JSON.parse(stdout) as { error?: string };
        if (typeof data.error === "string") done({ ok: false, error: data.error });
        else done({ ok: true, data });
      } catch {
        done({ ok: false, error: stderr.trim().split("\n").pop() || "no output" });
      }
    });
  });
}

export default experimental_defineHostEntry({
  contract: hubHostContract,
  handlers: {
    listSessions: (input): Promise<ListSessionsOutput> =>
      listOnce(input.command, input.args, input.env, input.timeoutMs),
    hermesSessions: async (input): Promise<ListSessionsOutput> => {
      const result = await runPython(HERMES_LIST_SCRIPT, [], input.timeoutMs);
      if (!result.ok) {
        return { ok: false, loadSession: false, sessions: [], error: result.error };
      }
      const sessions = (result.data as { sessions?: ListSessionsOutput["sessions"] }).sessions ?? [];
      return { ok: true, loadSession: true, sessions, error: null };
    },
    hostHome: async () => ({ home: os.homedir() }),
    hermesDoctor: async (input) => {
      const result = await runPython(
        HERMES_DOCTOR_SCRIPT,
        [input.repair ? "1" : "0"],
        input.timeoutMs,
      );
      if (!result.ok) {
        return {
          ok: false,
          stuckBorrowed: [],
          interruptFixPresent: null,
          repaired: 0,
          patchedInterruptFix: false,
          bbFolderSessions: [],
          foldersReset: 0,
          error: result.error,
        };
      }
      const data = result.data as {
        stuckBorrowed?: string[];
        interruptFixPresent?: boolean | null;
        repaired?: number;
        patched?: boolean;
        bbFolderSessions?: string[];
        foldersReset?: number;
      };
      return {
        ok: true,
        stuckBorrowed: data.stuckBorrowed ?? [],
        interruptFixPresent: data.interruptFixPresent ?? null,
        repaired: data.repaired ?? 0,
        patchedInterruptFix: data.patched === true,
        bbFolderSessions: data.bbFolderSessions ?? [],
        foldersReset: data.foldersReset ?? 0,
        error: null,
      };
    },
    sessionHistory: async (input) => {
      let history: HistoryResult;
      if (input.kind === "hermes") {
        const result = await runPython(
          HERMES_HISTORY_SCRIPT,
          [input.sessionId, String(input.limit)],
          input.timeoutMs,
        );
        history = result.ok
          ? (result.data as { messages: HistoryMessage[]; total: number })
          : null;
      } else {
        history = await readAcpHistory(input);
      }
      if (history === null) {
        return {
          ok: false,
          messages: [],
          total: 0,
          error: "could not read the earlier messages of this session",
        };
      }
      return { ok: true, messages: history.messages, total: history.total, error: null };
    },
  },
});
