// Composer statistics dock, modeled on deepseek-harness's three pills:
// activity (turns/steps/TPS), usage (total/cache hit) and a context
// occupancy ring. Each pill opens its own card above the dock; at most
// one card is open at a time, Escape or an outside click closes it.
//
// Data comes from the read-only GET /__backend/thread-usage endpoint in
// src/server/main.ts, which incrementally parses the current thread's
// rollout JSONL on the host. This module only renders and re-mounts
// itself if React re-renders the composer and drops the injected node.

type ThreadUsage = {
  threadId: string;
  inProgress: boolean;
  userTurns: number;
  steps: number;
  total: {
    inputTokens: number;
    cachedInputTokens: number;
    cacheWriteInputTokens: number;
    outputTokens: number;
    reasoningOutputTokens: number;
    totalTokens: number;
  };
  cacheRate: number | null;
  modelContextWindow: number | null;
  context: {
    usedTokens: number | null;
    contextWindow: number | null;
    percent: number | null;
    breakdown: {
      systemTokens: number;
      toolsTokens: number;
      messageTokens: number;
    };
  };
  session: {
    modelMs: number;
    toolMs: number;
    avgTimeToFirstTokenMs: number | null;
    tokensPerSecond: number | null;
  };
};

const BAR_ID = "codex-web-usage-status-bar";
const POLL_MS = 2500;

type PillId = "activity" | "usage" | "context";
let openPill: PillId | null = null;

const TEXT_TERTIARY = "var(--color-token-text-tertiary,rgba(127,127,127,0.9))";
const TEXT_SECONDARY = "var(--color-token-text-secondary,inherit)";
const TEXT_PRIMARY = "var(--color-token-text-primary,inherit)";
const HOVER_BG =
  "var(--color-token-interactive-bg-secondary-hover,rgba(127,127,127,0.14))";
const PANEL_BG =
  "var(--color-token-dropdown-background,var(--color-token-bg-primary,#fff))";
const BORDER = "var(--color-token-border-light,rgba(127,127,127,0.25))";
const SHADOW = "0 12px 32px rgba(0,0,0,0.18),0 0 0 0.5px " + BORDER;

const GAUGE_ICON =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 14a8 8 0 1 1 16 0"/><path d="M12 14l4-4"/><circle cx="12" cy="14" r="1" fill="currentColor"/></svg>';
const DB_ICON =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/></svg>';

function currentThreadId(): string | null {
  const match = window.location.pathname.match(
    /^\/(?:thread|local)\/([^/?#]+)$/,
  );
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

/** Compact count: 517 / 12.2K / 517K / 1.2M. */
function formatTokens(value: number): string {
  const scaled = (candidate: number): string =>
    candidate >= 100
      ? String(Math.round(candidate))
      : String(Math.round(candidate * 10) / 10);
  if (value < 1_000) return String(value);
  if (value < 1_000_000) return `${scaled(value / 1_000)}K`;
  return `${scaled(value / 1_000_000)}M`;
}

function exactTokens(value: number): string {
  return `${value.toLocaleString("en-US")} tok`;
}

/** Compact duration: 45.2秒 under a minute, 2分42秒 from there on. */
function formatDuration(ms: number): string {
  const seconds = ms / 1_000;
  if (seconds < 60) return `${Math.round(seconds * 10) / 10}秒`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}分${whole % 60}秒`;
}

type PillParts = {
  root: HTMLElement;
  button: HTMLButtonElement;
  label: HTMLElement;
  card: HTMLElement;
  setCardVisible: () => void;
};

function makePill(
  id: PillId,
  iconHtml: string,
  cardAlign: "left" | "center" | "right",
  cardWidth: string,
): PillParts {
  const root = document.createElement("span");
  root.style.cssText = "position:relative;display:inline-flex;min-width:0";
  root.dataset.composerStat = id;

  const button = document.createElement("button");
  button.type = "button";
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-expanded", "false");
  button.style.cssText = [
    "display:inline-flex",
    "align-items:center",
    "gap:6px",
    "box-sizing:border-box",
    "max-width:100%",
    "padding:1px 8px",
    "border:none",
    "border-radius:8px",
    "background:transparent",
    `color:${TEXT_TERTIARY}`,
    "font:inherit",
    "font-variant-numeric:tabular-nums",
    "line-height:20px",
    "white-space:nowrap",
    "cursor:pointer",
  ].join(";");
  button.innerHTML = iconHtml;
  const label = document.createElement("span");
  label.style.cssText =
    "min-width:0;overflow:hidden;text-overflow:ellipsis;display:inline-flex;align-items:center";
  button.append(label);

  const card = document.createElement("div");
  card.setAttribute("role", "dialog");
  const align =
    cardAlign === "left"
      ? "left:0"
      : cardAlign === "right"
        ? "right:0"
        : "left:50%;transform:translateX(-50%)";
  card.style.cssText = [
    "position:absolute",
    "bottom:calc(100% + 8px)",
    align,
    "z-index:9999",
    "box-sizing:border-box",
    `width:${cardWidth}`,
    "max-width:calc(100vw - 24px)",
    "padding:16px",
    "border-radius:16px",
    `background:${PANEL_BG}`,
    `box-shadow:${SHADOW}`,
    "font-size:12px",
    "line-height:18px",
    `color:${TEXT_SECONDARY}`,
    "cursor:default",
    "display:none",
    "text-align:left",
  ].join(";");

  const setCardVisible = (): void => {
    const open = openPill === id;
    card.style.display = open ? "block" : "none";
    button.setAttribute("aria-expanded", String(open));
    button.style.background = open ? HOVER_BG : "transparent";
    button.style.color = open ? TEXT_SECONDARY : TEXT_TERTIARY;
  };
  button.addEventListener("mouseenter", () => {
    if (openPill !== id) {
      button.style.background = HOVER_BG;
      button.style.color = TEXT_SECONDARY;
    }
  });
  button.addEventListener("mouseleave", setCardVisible);
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    openPill = openPill === id ? null : id;
    syncCards();
  });
  card.addEventListener("click", (event) => event.stopPropagation());

  root.append(button, card);
  return { root, button, label, card, setCardVisible };
}

function cardHeader(iconHtml: string, title: string): {
  header: HTMLElement;
  titleValue: HTMLElement;
} {
  const wrap = document.createElement("div");
  const header = document.createElement("div");
  header.style.cssText = [
    "display:flex",
    "justify-content:space-between",
    "gap:16px",
    "margin-bottom:8px",
    `color:${TEXT_PRIMARY}`,
    "font-weight:500",
    "font-size:13px",
  ].join(";");
  const titleLabel = document.createElement("span");
  titleLabel.style.cssText =
    "display:inline-flex;align-items:center;gap:6px;min-width:0";
  titleLabel.innerHTML = iconHtml;
  titleLabel.append(document.createTextNode(title));
  const titleValue = document.createElement("span");
  titleValue.style.cssText = "font-variant-numeric:tabular-nums";
  header.append(titleLabel, titleValue);
  const rule = document.createElement("div");
  rule.style.cssText = `margin-bottom:10px;border-top:0.5px solid ${BORDER}`;
  wrap.append(header, rule);
  return { header: wrap, titleValue };
}

function detailRow(labelText: string): { row: HTMLElement; value: HTMLElement } {
  const row = document.createElement("div");
  row.style.cssText =
    "display:flex;align-items:center;justify-content:space-between;gap:16px;padding:3px 0";
  const name = document.createElement("span");
  name.textContent = labelText;
  name.style.color = TEXT_TERTIARY;
  const value = document.createElement("span");
  value.style.cssText = `color:${TEXT_SECONDARY};font-variant-numeric:tabular-nums;text-align:right`;
  row.append(name, value);
  return { row, value };
}

type BarParts = {
  root: HTMLElement;
  activity: PillParts;
  usage: PillParts;
  context: PillParts;
  activityCounts: HTMLElement;
  modelTime: HTMLElement;
  toolTime: HTMLElement;
  ttft: HTMLElement;
  tps: HTMLElement;
  usageTotal: HTMLElement;
  cacheHit: HTMLElement;
  uncachedInput: HTMLElement;
  cacheRead: HTMLElement;
  cacheWriteRow: HTMLElement;
  cacheWrite: HTMLElement;
  output: HTMLElement;
  ringFill: SVGCircleElement;
  contextPercent: HTMLElement;
  contextHeadline: HTMLElement;
  contextFigures: HTMLElement;
  contextBar: HTMLElement;
  contextRows: HTMLElement;
};

let parts: BarParts | null = null;

function syncCards(): void {
  if (!parts) return;
  parts.activity.setCardVisible();
  parts.usage.setCardVisible();
  parts.context.setCardVisible();
}

function buildBar(): BarParts {
  const root = document.createElement("div");
  root.id = BAR_ID;
  root.style.cssText = [
    "display:flex",
    "align-items:center",
    "justify-content:center",
    "gap:12px",
    "box-sizing:border-box",
    "width:100%",
    "max-width:100%",
    "padding-top:4px",
    "font-size:12px",
    "line-height:20px",
    `color:${TEXT_TERTIARY}`,
    "user-select:none",
  ].join(";");

  const activity = makePill("activity", GAUGE_ICON, "left", "min(320px,calc(100vw - 24px))");
  const usage = makePill("usage", DB_ICON, "center", "min(320px,calc(100vw - 24px))");

  // Context pill: occupancy ring + percent, no icon glyph.
  const context = makePill("context", "", "right", "min(264px,calc(100vw - 24px))");
  context.card.style.padding = "12px";
  const ring = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  ring.setAttribute("viewBox", "0 0 14 14");
  ring.setAttribute("width", "14");
  ring.setAttribute("height", "14");
  const track = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  track.setAttribute("cx", "7");
  track.setAttribute("cy", "7");
  track.setAttribute("r", "5.5");
  track.style.cssText = `fill:none;stroke:${BORDER};stroke-width:2`;
  const ringFill = document.createElementNS(
    "http://www.w3.org/2000/svg",
    "circle",
  );
  ringFill.setAttribute("cx", "7");
  ringFill.setAttribute("cy", "7");
  ringFill.setAttribute("r", "5.5");
  ringFill.setAttribute("transform", "rotate(-90 7 7)");
  ringFill.style.cssText =
    "fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round";
  ring.append(track, ringFill);
  context.button.insertBefore(ring, context.label);
  const contextPercent = document.createElement("span");
  context.label.append(contextPercent);

  // Activity card: session statistics.
  const activityHeader = cardHeader(GAUGE_ICON, "会话统计");
  activity.card.append(activityHeader.header);
  const model = detailRow("模型用时");
  const tool = detailRow("工具调用用时");
  const ttft = detailRow("首 token 平均（TTFT）");
  const tps = detailRow("输出速度（TPS）");
  activity.card.append(model.row, tool.row, ttft.row, tps.row);

  // Usage card: token buckets.
  const usageHeader = cardHeader(DB_ICON, "Token 用量");
  usage.card.append(usageHeader.header);
  const cacheHit = detailRow("缓存命中");
  const uncached = detailRow("未缓存输入");
  const cacheRead = detailRow("缓存读取");
  const cacheWrite = detailRow("缓存写入");
  const output = detailRow("输出");
  usage.card.append(
    cacheHit.row,
    uncached.row,
    cacheRead.row,
    cacheWrite.row,
    output.row,
  );

  // Context card: headline, composition bar, legend rows.
  const contextHeader = document.createElement("div");
  contextHeader.style.cssText =
    "display:flex;align-items:center;gap:6px;font-size:12px";
  const contextHeadline = document.createElement("span");
  contextHeadline.style.cssText = `color:${TEXT_PRIMARY};font-weight:500`;
  const contextFigures = document.createElement("span");
  contextFigures.style.cssText = `margin-left:auto;font-weight:500;font-variant-numeric:tabular-nums;color:${TEXT_PRIMARY}`;
  contextHeader.append(contextHeadline, contextFigures);
  const contextBar = document.createElement("div");
  contextBar.style.cssText = [
    "display:flex",
    "gap:1px",
    "margin:10px 0 12px",
    "height:4px",
    "border-radius:999px",
    `background:${HOVER_BG}`,
    "overflow:hidden",
  ].join(";");
  const contextRows = document.createElement("div");
  context.card.append(contextHeader, contextBar, contextRows);
  context.card.title =
    "占用为最近一次请求的 provider 报告值；系统提示词/对话消息为文本估算，工具定义为残差估算";

  root.append(activity.root, usage.root, context.root);
  return {
    root,
    activity,
    usage,
    context,
    activityCounts: activityHeader.titleValue,
    modelTime: model.value,
    toolTime: tool.value,
    ttft: ttft.value,
    tps: tps.value,
    usageTotal: usageHeader.titleValue,
    cacheHit: cacheHit.value,
    uncachedInput: uncached.value,
    cacheRead: cacheRead.value,
    cacheWriteRow: cacheWrite.row,
    cacheWrite: cacheWrite.value,
    output: output.value,
    ringFill,
    contextPercent,
    contextHeadline,
    contextFigures,
    contextBar,
    contextRows,
  };
}

function reading(label: HTMLElement, first: string, second: string | null): void {
  label.textContent = "";
  label.append(document.createTextNode(first));
  if (second !== null) {
    const sep = document.createElement("span");
    sep.textContent = "·";
    sep.style.cssText = `color:${BORDER};margin:0 6px`;
    label.append(sep, document.createTextNode(second));
  }
}

const CONTEXT_ROWS = [
  { key: "systemTokens", label: "系统提示词", color: "#94a3b8" },
  { key: "toolsTokens", label: "工具定义", color: "#a78bfa" },
  { key: "messageTokens", label: "对话消息", color: "#60a5fa" },
] as const;

function renderBar(usage: ThreadUsage): void {
  if (!parts) return;
  const speed =
    usage.session.tokensPerSecond === null
      ? null
      : `${Math.round(usage.session.tokensPerSecond)} tok/s`;
  const counts = `${usage.userTurns} 轮 ${usage.steps} 步`;
  reading(parts.activity.label, counts, speed);
  parts.activity.button.title = counts + (speed ? ` · ${speed}` : "");
  parts.activityCounts.textContent = counts;
  parts.modelTime.textContent = formatDuration(usage.session.modelMs);
  parts.toolTime.textContent = formatDuration(usage.session.toolMs);
  parts.ttft.textContent =
    usage.session.avgTimeToFirstTokenMs === null
      ? "—"
      : formatDuration(usage.session.avgTimeToFirstTokenMs);
  parts.tps.textContent = speed ?? "—";

  const total = usage.total.totalTokens;
  const cacheHit =
    usage.cacheRate === null
      ? null
      : `${Math.round(usage.cacheRate * 100)}%`;
  reading(
    parts.usage.label,
    `${formatTokens(total)} tok`,
    cacheHit === null ? null : `缓存命中 ${cacheHit}`,
  );
  parts.usageTotal.textContent = exactTokens(total);
  parts.cacheHit.textContent = cacheHit ?? "—";
  parts.uncachedInput.textContent = exactTokens(
    Math.max(0, usage.total.inputTokens - usage.total.cachedInputTokens),
  );
  parts.cacheRead.textContent = exactTokens(usage.total.cachedInputTokens);
  parts.cacheWriteRow.style.display =
    usage.total.cacheWriteInputTokens === 0 ? "none" : "flex";
  parts.cacheWrite.textContent = exactTokens(
    usage.total.cacheWriteInputTokens,
  );
  parts.output.textContent = exactTokens(usage.total.outputTokens);

  const context = usage.context;
  const percent = context.percent;
  parts.context.root.style.display = percent === null ? "none" : "inline-flex";
  if (percent !== null && context.usedTokens !== null && context.contextWindow) {
    const circumference = 2 * Math.PI * 5.5;
    parts.ringFill.setAttribute(
      "stroke-dasharray",
      `${(circumference * percent) / 100} ${circumference}`,
    );
    parts.contextPercent.textContent = `${percent}%`;
    parts.context.button.title = `上下文已用 ${percent}%`;
    parts.contextHeadline.textContent = `上下文已用 ${percent}%`;
    parts.contextFigures.textContent =
      `~${formatTokens(context.usedTokens)} / ${formatTokens(context.contextWindow)}`;
    const breakdownTotal =
      context.breakdown.systemTokens +
      context.breakdown.toolsTokens +
      context.breakdown.messageTokens;
    parts.contextBar.textContent = "";
    parts.contextRows.textContent = "";
    for (const row of CONTEXT_ROWS) {
      const value = context.breakdown[row.key];
      const width =
        breakdownTotal === 0 ? 0 : (percent * value) / breakdownTotal;
      if (width > 0) {
        const segment = document.createElement("div");
        segment.style.cssText = `flex:none;min-width:2px;height:100%;border-radius:1px;background:${row.color};width:${width}%`;
        parts.contextBar.append(segment);
      }
      const line = document.createElement("div");
      line.style.cssText =
        "display:flex;align-items:center;justify-content:space-between;gap:12px;padding:2px 0";
      const name = document.createElement("span");
      name.style.color = TEXT_SECONDARY;
      const swatch = document.createElement("span");
      swatch.style.cssText = `display:inline-block;margin-right:6px;width:8px;height:8px;border-radius:2px;background:${row.color};vertical-align:baseline`;
      name.append(swatch, document.createTextNode(row.label));
      const amount = document.createElement("span");
      amount.style.cssText = `font-variant-numeric:tabular-nums;color:${TEXT_PRIMARY}`;
      amount.textContent = `~${formatTokens(value)}`;
      line.append(name, amount);
      parts.contextRows.append(line);
    }
  }
  syncCards();
}

function findComposerAnchor(): HTMLElement | null {
  const editors = Array.from(
    document.querySelectorAll<HTMLElement>(
      '[contenteditable="true"], textarea',
    ),
  ).filter((el) => {
    const rect = el.getBoundingClientRect();
    return rect.width > 200 && rect.height > 10 && rect.bottom > 0;
  });
  const editor = editors[editors.length - 1];
  if (!editor) return null;
  let node: HTMLElement = editor;
  for (let depth = 0; depth < 8 && node.parentElement; depth += 1) {
    const parent = node.parentElement;
    const rect = parent.getBoundingClientRect();
    if (rect.width >= 400 && rect.height >= 40 && rect.height <= 320) {
      node = parent;
      if (parent.parentElement) {
        const grand = parent.parentElement.getBoundingClientRect();
        if (grand.width >= rect.width && grand.height <= 400) {
          node = parent.parentElement;
        }
      }
      break;
    }
    node = parent;
  }
  return node;
}

function findMountTarget(): HTMLElement | null {
  // Preferred mount point inside the composer footer column, so the
  // expanding cards stack above the composer instead of being clipped
  // by it. The footer class carries a build hash suffix, so match the
  // stable column class instead.
  const candidates = Array.from(
    document.querySelectorAll<HTMLElement>(".thread-composer-column > div"),
  ).filter((el) => {
    const rect = el.getBoundingClientRect();
    return rect.width > 200 && rect.bottom > 0;
  });
  const withEditor = candidates.filter((el) =>
    el.querySelector('[contenteditable="true"], textarea'),
  );
  return (
    withEditor[withEditor.length - 1] ?? candidates[candidates.length - 1] ?? null
  );
}

function ensureBar(): boolean {
  const target = findMountTarget();
  if (parts && document.contains(parts.root)) {
    if (target && parts.root.parentElement !== target) {
      target.appendChild(parts.root);
    }
    return true;
  }
  parts = buildBar();
  parts.activity.label.textContent = "用量统计加载中…";
  if (target) {
    target.appendChild(parts.root);
    return true;
  }
  const anchor = findComposerAnchor();
  if (!anchor?.parentElement) {
    parts = null;
    return false;
  }
  anchor.parentElement.insertBefore(parts.root, anchor.nextSibling);
  return true;
}

export function initUsageStatusBar(): void {
  let lastThreadId: string | null = null;
  let lastUsage: ThreadUsage | null = null;

  document.addEventListener("click", () => {
    if (openPill !== null) {
      openPill = null;
      syncCards();
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && openPill !== null) {
      openPill = null;
      syncCards();
    }
  });

  const tick = async (): Promise<void> => {
    const threadId = currentThreadId();
    if (!threadId) {
      parts?.root.remove();
      parts = null;
      openPill = null;
      lastThreadId = null;
      lastUsage = null;
      return;
    }
    if (threadId !== lastThreadId) {
      lastThreadId = threadId;
      lastUsage = null;
    }
    if (!ensureBar()) return;
    if (lastUsage && lastUsage.threadId === threadId) {
      renderBar(lastUsage);
    }
    if (document.hidden) return;
    try {
      const response = await fetch(
        `/__backend/thread-usage?threadId=${encodeURIComponent(threadId)}`,
        { cache: "no-store" },
      );
      if (!response.ok) {
        if (!lastUsage && parts) {
          parts.activity.label.textContent = "等待会话日志…";
        }
        return;
      }
      const usage = (await response.json()) as ThreadUsage;
      if (currentThreadId() !== threadId) return;
      lastUsage = usage;
      if (ensureBar()) renderBar(usage);
    } catch {
      // Server restarting etc.; keep the last rendered values.
    }
  };

  const observer = new MutationObserver(() => {
    if (currentThreadId() && !(parts && document.contains(parts.root))) {
      void tick();
    }
  });
  const start = (): void => {
    observer.observe(document.body, { childList: true, subtree: true });
    void tick();
    window.setInterval(() => void tick(), POLL_MS);
  };
  if (document.body) {
    start();
  } else {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  }
}
