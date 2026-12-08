import { HUB_ICON_MARKUP } from "./hub-icons.js";

// bb's thread list draws a row's agent icon only for agents in its provider list. Session Hub's agents are hidden from
// that list (so the new-thread picker has no duplicates), so this adds their badged icon to those rows with CSS.
const REFRESH_MS = 15_000;

function maskUrl(markup: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="#000">${markup.replaceAll("currentColor", "#000")}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

const MASKS: Record<string, string> = Object.fromEntries(
  Object.entries(HUB_ICON_MARKUP).map(([agentId, markup]) => [agentId, maskUrl(markup)]),
);

function rowCss(threadId: string, agentId: string): string | null {
  const mask = MASKS[agentId];
  if (mask === undefined) return null;
  const row = `a[data-sidebar-thread-id="${CSS.escape(threadId)}"] + span`;
  return (
    `${row} .bb-thread-title{display:flex;align-items:center;min-width:0}` +
    `${row} .bb-thread-title::before{content:"";flex:none;width:1rem;height:1rem;margin-right:0.375rem;` +
    `background-color:currentColor;opacity:0.65;-webkit-mask:${mask} center/contain no-repeat;mask:${mask} center/contain no-repeat}`
  );
}

export function mountHubThreadIcons(signal: AbortSignal): void {
  const style = document.createElement("style");
  style.dataset.sessionHub = "thread-icons";
  document.head.append(style);
  let applied = "";

  const refresh = async () => {
    try {
      const response = await fetch("/api/v1/plugins/session-hub/rpc/hub_thread_agents", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "null",
        credentials: "same-origin",
        signal,
      });
      const payload = (await response.json()) as {
        ok?: boolean;
        result?: { threadId: string; agentId: string }[];
      };
      if (!response.ok || payload.ok !== true || payload.result === undefined) return;
      const css = payload.result
        .map((row) => rowCss(row.threadId, row.agentId))
        .filter((rule): rule is string => rule !== null)
        .join("\n");
      if (css !== applied) {
        style.textContent = css;
        applied = css;
      }
    } catch {
      // Offline or aborted: keep the icons already drawn and try again on the next tick.
    }
  };

  void refresh();
  const timer = setInterval(() => void refresh(), REFRESH_MS);
  signal.addEventListener(
    "abort",
    () => {
      clearInterval(timer);
      style.remove();
    },
    { once: true },
  );
}
