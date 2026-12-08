import { useCallback, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { definePluginApp, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { mountHubThreadIcons } from "./hub-thread-icons.js";
import type {
  HubAgentInfo,
  HubHostInfo,
  HubListedSession,
  rpcContract,
} from "./contract";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

// Show every session (the server already sorts by last update, newest first). It used to cap each agent at 20 behind a
// "Show all" button, which made a 34-session Hermes list look like a short one.
const PAGE_SIZE = 10_000;
const LIVE_WINDOW_MS = 2 * 60 * 1000;

// Per-agent icon + colour. Keyed by agentId so adding a new agent in server.ts
// just needs an entry here too.
const AGENT_THEME: Record<string, { mark: string; bg: string; text: string }> = {
  claude:  { mark: "C",  bg: "bg-amber-500/15",     text: "text-amber-700 dark:text-amber-300" },
  codex:   { mark: "Cx", bg: "bg-emerald-500/15",   text: "text-emerald-700 dark:text-emerald-300" },
  hermes:  { mark: "H",  bg: "bg-sky-500/15",       text: "text-sky-700 dark:text-sky-300" },
  pi:      { mark: "π",  bg: "bg-violet-500/15",    text: "text-violet-700 dark:text-violet-300" },
  grok:    { mark: "G",  bg: "bg-rose-500/15",      text: "text-rose-700 dark:text-rose-300" },
};
const DEFAULT_THEME = { mark: "•", bg: "bg-zinc-500/15", text: "text-zinc-700 dark:text-zinc-300" };

function Note({
  children,
  tone,
}: {
  children: ReactNode;
  tone?: "error";
}) {
  return (
    <div
      role="status"
      className={`rounded-lg border border-dashed border-border px-4 py-5 text-center text-sm ${
        tone === "error" ? "text-destructive" : "text-muted-foreground"
      }`}
    >
      {children}
    </div>
  );
}

function cleanTitle(title: string | null): string {
  if (title === null) return "(untitled)";
  const line = title.split("\n").find((part) => part.trim() !== "") ?? "";
  const collapsed = line.replace(/\s+/g, " ").trim();
  if (collapsed === "") return "(untitled)";
  return collapsed.length > 110 ? `${collapsed.slice(0, 107)}…` : collapsed;
}

function formatWhen(value: string | null): string {
  if (value === null) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const seconds = Math.round((Date.now() - date.getTime()) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 86400 * 14) return `${Math.floor(seconds / 86400)}d ago`;
  return date.toLocaleDateString();
}

function isActiveNow(value: string | null): boolean {
  if (value === null) return false;
  const time = new Date(value).getTime();
  return !Number.isNaN(time) && Date.now() - time < LIVE_WINDOW_MS;
}

type Listing =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "ready"; loadSession: boolean; sessions: HubListedSession[] };

function SessionRow({
  session,
  busy,
  loadSession,
  onContinue,
}: {
  session: HubListedSession;
  busy: string | null;
  loadSession: boolean;
  onContinue: (session: HubListedSession) => void;
}) {
  const active = isActiveNow(session.updatedAt);
  const alreadyOpened = session.threadId !== null;
  const actionLabel =
    busy === session.sessionId
      ? "Resuming…"
      : active
      ? "Active now"
      : alreadyOpened
      ? "Open thread"
      : "Continue";
  const actionVariant = alreadyOpened || active ? "outline" : "default";
  const detail = [session.detail, session.cwd ?? session.sessionId]
    .filter((part): part is string => part !== null && part !== "")
    .join(" · ");

  return (
    <li className="flex items-center gap-3 py-2.5 text-sm">
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium">{cleanTitle(session.title)}</div>
        <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
          <span className="truncate font-mono">{detail}</span>
          {active ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-300">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
              live
            </span>
          ) : null}
        </div>
      </div>
      <span
        className="hidden whitespace-nowrap text-xs text-muted-foreground md:inline"
        title={session.updatedAt ? new Date(session.updatedAt).toLocaleString() : undefined}
      >
        {formatWhen(session.updatedAt)}
      </span>
      <Button
        variant={actionVariant}
        disabled={busy !== null || !loadSession}
        onClick={() => onContinue(session)}
        title={
          active
            ? "Active in the last 2 minutes"
            : alreadyOpened
            ? `Already continued in ${session.threadId}`
            : undefined
        }
      >
        {actionLabel}
      </Button>
    </li>
  );
}

function HostSection({
  host,
  agent,
  query,
  busy,
  reloadToken,
  onContinue,
}: {
  host: HubHostInfo;
  agent: HubAgentInfo;
  query: string;
  busy: string | null;
  reloadToken: number;
  onContinue: (session: HubListedSession) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [listing, setListing] = useState<Listing>({ state: "loading" });
  const [showAll, setShowAll] = useState(false);

  const load = useCallback(
    (refresh: boolean) => {
      setListing({ state: "loading" });
      rpc
        .call("hub_sessions", { hostId: host.hostId, agentId: agent.agentId, refresh })
        .then(
          (result) =>
            setListing(
              result.ok
                ? { state: "ready", loadSession: result.loadSession, sessions: result.sessions }
                : { state: "error", message: result.error ?? "Could not list sessions" }
            ),
          (cause: unknown) =>
            setListing({
              state: "error",
              message: cause instanceof Error ? cause.message : String(cause),
            })
        );
    },
    [rpc, host.hostId, agent.agentId]
  );

  useEffect(() => {
    load(reloadToken > 0);
  }, [load, reloadToken]);

  const visible = useMemo(() => {
    if (listing.state !== "ready") return [];
    const needle = query.trim().toLowerCase();
    if (needle === "") return listing.sessions;
    return listing.sessions.filter((s) =>
      `${s.title ?? ""} ${s.cwd ?? ""} ${s.sessionId}`.toLowerCase().includes(needle)
    );
  }, [listing, query]);

  if (listing.state === "loading") {
    return <Note>Loading {agent.displayName} sessions on {host.name}…</Note>;
  }
  if (listing.state === "error") {
    return <Note tone="error">Unavailable on {host.name}: {listing.message}</Note>;
  }
  if (visible.length === 0) return null;

  const shown = showAll || query.trim() !== "" ? visible : visible.slice(0, PAGE_SIZE);
  const total = listing.sessions.length;

  return (
    <section className="mb-5">
      <header className="mb-1.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-medium">{host.name}</h3>
          <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
            {total} {total === 1 ? "session" : "sessions"}
          </span>
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => load(true)}
          className="h-7 px-2 text-xs"
        >
          Refresh
        </Button>
      </header>
      <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card px-4">
        {shown.map((session) => (
          <SessionRow
            key={session.sessionId}
            session={session}
            busy={busy}
            loadSession={listing.loadSession}
            onContinue={onContinue}
          />
        ))}
      </ul>
      {!showAll && query.trim() === "" && visible.length > PAGE_SIZE ? (
        <Button
          variant="ghost"
          className="mt-1 h-7 px-2 text-xs"
          onClick={() => setShowAll(true)}
        >
          Show all {visible.length}
        </Button>
      ) : null}
    </section>
  );
}

function AgentTab({
  agent,
  active,
  count,
  onClick,
}: {
  agent: HubAgentInfo;
  active: boolean;
  count?: number | undefined;
  onClick: () => void;
}) {
  const theme = AGENT_THEME[agent.agentId] ?? DEFAULT_THEME;
  return (
    <button
      type="button"
      onClick={onClick}
      className={`group inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm transition-colors ${
        active
          ? "border-foreground/30 bg-foreground text-background shadow-sm"
          : "border-border bg-card text-foreground hover:border-foreground/20 hover:bg-accent"
      }`}
    >
      <span
        className={`inline-flex h-5 w-5 items-center justify-center rounded-full ${
          active ? "bg-background/15" : theme.bg
        }`}
      >
        <span className="text-[10px] font-semibold leading-none">{theme.mark}</span>
      </span>
      <span className="font-medium">{agent.displayName}</span>
      {count === undefined ? null : (
        <span className="text-xs tabular-nums opacity-70">{count}</span>
      )}
    </button>
  );
}

function SessionHubPage() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [hosts, setHosts] = useState<HubHostInfo[] | null>(null);
  const [agents, setAgents] = useState<HubAgentInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [activeAgentId, setActiveAgentId] = useState<string | null>(null);
  // Per-agent totals (all machines) so every tab can show how many sessions it holds, and so the page can open on the
  // agent that was used most recently instead of always on the first tab.
  const [counts, setCounts] = useState<Record<string, { n: number; latest: string | null }>>({});
  const [picked, setPicked] = useState(false);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [notice, setNotice] = useState<{ text: string; ok: boolean } | null>(null);

  useEffect(() => {
    rpc.call("hub_overview", null).then(
      (result) => {
        setHosts(result.hosts);
        setAgents(result.agents);
        if (result.agents.length > 0 && activeAgentId === null) {
          setActiveAgentId(result.agents[0].agentId);
        }
      },
      (cause: unknown) => {
        setHosts([]);
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    );
  }, [rpc]);

  useEffect(() => {
    if (hosts === null || hosts.length === 0 || agents.length === 0) return;
    let cancelled = false;
    agents.forEach((agent) => {
      Promise.all(
        hosts.map((host) =>
          rpc
            .call("hub_sessions", { hostId: host.hostId, agentId: agent.agentId, refresh: false })
            .catch(() => null)
        )
      ).then((results) => {
        if (cancelled) return;
        let n = 0;
        let latest: string | null = null;
        for (const result of results) {
          if (result === null || !result.ok) continue;
          n += result.sessions.length;
          for (const session of result.sessions) {
            if (session.updatedAt && (latest === null || session.updatedAt > latest)) latest = session.updatedAt;
          }
        }
        setCounts((previous) => ({ ...previous, [agent.agentId]: { n, latest } }));
      });
    });
    return () => {
      cancelled = true;
    };
  }, [rpc, hosts, agents, reloadToken]);

  // Once every agent has reported, open on the one with the newest session, unless the person already picked a tab.
  useEffect(() => {
    if (picked || agents.length === 0) return;
    if (!agents.every((agent) => counts[agent.agentId] !== undefined)) return;
    const best = [...agents].sort((a, b) =>
      (counts[b.agentId]?.latest ?? "").localeCompare(counts[a.agentId]?.latest ?? "")
    )[0];
    if (best !== undefined) setActiveAgentId(best.agentId);
  }, [counts, agents, picked]);

  const resume = (
    host: HubHostInfo,
    agent: HubAgentInfo,
    session: HubListedSession
  ) => {
    setBusy(session.sessionId);
    setNotice(null);
    rpc
      .call("hub_continue", {
        hostId: host.hostId,
        agentId: agent.agentId,
        sessionId: session.sessionId,
        title: session.title === null ? null : cleanTitle(session.title),
      })
      .then(
        (outcome) => {
          setNotice({ text: outcome.note, ok: outcome.resumed });
          if (outcome.resumed) navigate.toThread(outcome.threadId);
        },
        (cause: unknown) =>
          setNotice({
            text: cause instanceof Error ? cause.message : String(cause),
            ok: false,
          })
      )
      .finally(() => {
        setBusy(null);
        setReloadToken((token) => token + 1);
      });
  };

  const activeAgent = agents.find((a) => a.agentId === activeAgentId) ?? null;

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-3xl px-4 pb-8 pt-3 md:px-5 md:pt-4">
        <div className="mb-2 flex items-baseline justify-between gap-3">
          <h1 className="text-lg font-semibold">Session Hub</h1>
          <p className="hidden text-xs text-muted-foreground md:block">
            Resume a Claude Code, Codex, Hermes, Grok or Pi session in bb, newest first. Bound to the original agent state.
          </p>
        </div>

        {/* Agent chooser */}
        {agents.length > 0 ? (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {agents.map((agent) => (
              <AgentTab
                key={agent.agentId}
                agent={agent}
                active={activeAgentId === agent.agentId}
                count={counts[agent.agentId]?.n}
                onClick={() => {
                  setPicked(true);
                  setActiveAgentId(agent.agentId);
                }}
              />
            ))}
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto h-7 px-2 text-xs"
              onClick={() => setReloadToken((token) => token + 1)}
            >
              Refresh all
            </Button>
          </div>
        ) : null}

        {/* Search */}
        <Input
          className="mt-3"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search sessions by title, folder or id"
          aria-label="Search sessions"
        />

        {error === null ? null : (
          <p role="alert" className="mt-3 text-sm text-destructive">
            {error}
          </p>
        )}
        {notice === null ? null : (
          <p
            role="status"
            className={`mt-3 text-sm ${notice.ok ? "text-foreground" : "text-destructive"}`}
          >
            {notice.text}
          </p>
        )}

        {/* Active agent's sessions, grouped by host */}
        <div className="mt-4">
          {hosts === null ? (
            <Note>Looking for connected machines…</Note>
          ) : hosts.length === 0 ? (
            <Note>No connected machines.</Note>
          ) : activeAgent === null ? (
            <Note>Pick an agent above to see its sessions.</Note>
          ) : (
            <>
              <div className="mb-3 flex items-center gap-2">
                <span
                  className={`inline-flex h-6 w-6 items-center justify-center rounded-full ${
                    AGENT_THEME[activeAgent.agentId]?.bg ?? DEFAULT_THEME.bg
                  }`}
                >
                  <span className="text-xs font-semibold leading-none">
                  {AGENT_THEME[activeAgent.agentId]?.mark ?? DEFAULT_THEME.mark}
                </span>
                </span>
                <h2 className="text-base font-medium">{activeAgent.displayName}</h2>
                <span className="text-sm text-muted-foreground">
                  across {hosts.length} {hosts.length === 1 ? "machine" : "machines"}
                </span>
              </div>
              {hosts.map((host) => (
                <HostSection
                  key={host.hostId}
                  host={host}
                  agent={activeAgent}
                  query={query}
                  busy={busy}
                  reloadToken={reloadToken}
                  onContinue={(session) => resume(host, activeAgent, session)}
                />
              ))}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "sessions",
    title: "Session Hub",
    icon: "History",
    path: "sessions",
    component: SessionHubPage,
  });
  app.contentScripts.register({
    id: "hub-thread-icons",
    mount: ({ signal }) => mountHubThreadIcons(signal),
  });
});
