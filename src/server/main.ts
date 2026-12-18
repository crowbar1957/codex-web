#!/usr/bin/env node

declare global {
  var __CODEX_SHIM_VALUES__: {
    version: string;
  };
}

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs as parseCliArgs } from "node:util";
import { WebSocket, WebSocketServer } from "ws";
import Fastify from "fastify";
import fastifyMultipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import { installModuleAliasHook } from "./module";
import { installElectronProcessVersions } from "./electron/process-versions";
import { serialize, deserialize } from "@ungap/structured-clone";
import {
  MessagePortBridge,
  type MessagePortMain,
} from "./electron/message-port";

type ServerOptions = {
  host: string;
  port: number;
};

type RendererToMainMessage =
  | {
      type: "ipc-renderer-invoke";
      requestId: string;
      channel: string;
      args: unknown[];
      sourceUrl: string;
    }
  | {
      type: "ipc-renderer-send";
      channel: string;
      args: unknown[];
      sourceUrl: string;
    }
  | {
      type: "ipc-renderer-post-message";
      channel: string;
      message: unknown;
      portIds: string[];
      sourceUrl?: string;
    }
  | {
      type: "message-port-message";
      portId: string;
      data: ReturnType<typeof serialize>;
      portIds: string[];
    }
  | {
      type: "message-port-close";
      portId: string;
    }
  | {
      type: "workspace-directory-entries-request";
      requestId: string;
      directoryPath: string | null;
      directoriesOnly: boolean;
    };

type MainToRendererMessage =
  | {
      type: "ipc-main-post-message";
      channel: string;
      message: ReturnType<typeof serialize>;
      portIds: string[];
    }
  | {
      type: "ipc-main-event";
      channel: string;
      args: unknown[];
    }
  | {
      type: "ipc-renderer-invoke-result";
      requestId: string;
      ok: true;
      result: unknown;
    }
  | {
      type: "ipc-renderer-invoke-result";
      requestId: string;
      ok: false;
      errorMessage: string;
    }
  | {
      type: "workspace-directory-entries-result";
      requestId: string;
      ok: true;
      result: WorkspaceDirectoryEntries;
    }
  | {
      type: "workspace-directory-entries-result";
      requestId: string;
      ok: false;
      errorMessage: string;
    }
  | {
      type: "message-port-message";
      portId: string;
      data: ReturnType<typeof serialize>;
      portIds: string[];
    }
  | {
      type: "message-port-close";
      portId: string;
    };

type WorkspaceDirectoryEntry = {
  name: string;
  path: string;
  type: "directory" | "file";
};

type WorkspaceDirectoryEntries = {
  directoryPath: string;
  parentPath: string | null;
  entries: WorkspaceDirectoryEntry[];
};

type MessagePortListener = (...args: unknown[]) => void;

type BridgedMessagePort = MessagePortMain;

function workspaceDirectoryEntryTypeRank(
  entry: WorkspaceDirectoryEntry,
): number {
  return entry.type === "directory" ? 0 : 1;
}

function workspaceDirectoryEntryHiddenRank(
  entry: WorkspaceDirectoryEntry,
): number {
  return entry.name.startsWith(".") ? 1 : 0;
}

function compareWorkspaceDirectoryEntries(
  left: WorkspaceDirectoryEntry,
  right: WorkspaceDirectoryEntry,
): number {
  return (
    workspaceDirectoryEntryTypeRank(left) -
      workspaceDirectoryEntryTypeRank(right) ||
    workspaceDirectoryEntryHiddenRank(left) -
      workspaceDirectoryEntryHiddenRank(right) ||
    left.name.localeCompare(right.name)
  );
}

type RendererWindow = {
  id: number;
  webContents: { id: number };
  destroy: () => void;
  isDestroyed: () => boolean;
  once: (event: string, listener: MessagePortListener) => unknown;
};

type IpcMainBridgeState = {
  postToRenderer?: (
    webContentsId: number,
    channel: string,
    message: unknown,
    ports: MessagePortMain[],
  ) => void;
  setRendererWindowFactory?: (factory: () => Promise<RendererWindow>) => void;
  sendToRenderer?: (
    webContentsId: number,
    message: MainToRendererMessage,
  ) => void;
  handleRendererInvoke?: (
    channel: string,
    args: unknown[],
    windowId: number,
  ) => Promise<unknown>;
  handleRendererPostMessage?: (
    channel: string,
    message: unknown,
    ports: BridgedMessagePort[],
    windowId: number,
  ) => void;
  handleRendererSend?: (
    channel: string,
    args: unknown[],
    windowId: number,
  ) => void;
};

function printUsage(): void {
  console.log(
    [
      "Usage:",
      "  server [--host <host>] [--port <port>]",
      "",
      "Defaults:",
      "  --host 127.0.0.1",
      "  --port 8214",
      "",
      "Examples:",
      "  yarn server",
      "  yarn server --port 9000",
    ].join("\n"),
  );
}

function parsePort(raw: string): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    throw new Error(`Invalid port: ${raw}`);
  }
  return parsed;
}

function parseServerArgs(args: string[]): ServerOptions {
  const parsed = parseCliArgs({
    args,
    allowPositionals: false,
    options: {
      help: {
        short: "h",
        type: "boolean",
      },
      host: {
        type: "string",
      },
      port: {
        type: "string",
      },
    },
    strict: true,
  });

  if (parsed.values.help) {
    printUsage();
    process.exit(0);
  }

  return {
    host: parsed.values.host ?? "127.0.0.1",
    port: parsed.values.port ? parsePort(parsed.values.port) : 8214,
  };
}

function getIpcMainBridgeState(): IpcMainBridgeState {
  const globals = globalThis as typeof globalThis & {
    __codexElectronIpcBridge?: IpcMainBridgeState;
  };
  if (!globals.__codexElectronIpcBridge) {
    globals.__codexElectronIpcBridge = {};
  }
  return globals.__codexElectronIpcBridge;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? error.message;
  }
  return String(error);
}

async function getWorkspaceDirectoryEntries({
  directoryPath,
  directoriesOnly,
}: {
  directoryPath: string | null;
  directoriesOnly: boolean;
}): Promise<WorkspaceDirectoryEntries> {
  const requestedPath = directoryPath?.trim() || os.homedir();
  const resolvedPath = path.resolve(requestedPath);
  const stat = await fs.stat(resolvedPath);
  if (!stat.isDirectory()) {
    throw new Error(`Directory not found: ${requestedPath}`);
  }

  const entries = (await fs.readdir(resolvedPath, { withFileTypes: true }))
    .flatMap((entry): WorkspaceDirectoryEntry[] => {
      const type = entry.isDirectory() ? "directory" : "file";
      if (directoriesOnly && type !== "directory") {
        return [];
      }

      return [
        {
          name: entry.name,
          path: path.join(resolvedPath, entry.name),
          type,
        },
      ];
    })
    .sort(compareWorkspaceDirectoryEntries);

  const rootPath = path.parse(resolvedPath).root;
  const parentPath =
    resolvedPath === rootPath ? null : path.dirname(resolvedPath);

  return {
    directoryPath: resolvedPath,
    parentPath,
    entries,
  };
}

function ensureElectronLikeProcessContext(): void {
  process.env.BUILD_FLAVOR = "prod";
  installElectronProcessVersions();

  const processWithElectronFields = process as NodeJS.Process & {
    getSystemVersion?: () => string;
    resourcesPath?: string;
    type?: string;
  };
  const systemVersion =
    process.platform === "darwin"
      ? execFileSync("/usr/bin/sw_vers", ["-productVersion"], {
          encoding: "utf8",
        }).trim()
      : os.release();
  processWithElectronFields.getSystemVersion ??= () => systemVersion;
  processWithElectronFields.resourcesPath ??= path.resolve(
    __dirname,
    "../../scratch/asar",
  );
  processWithElectronFields.type ??= "browser";
}

// ---------------------------------------------------------------------------
// Thread usage (read-only): GET /__backend/thread-usage?threadId=<id>
//
// Parses the thread's rollout JSONL under $CODEX_HOME/sessions (falling back
// to archived_sessions) incrementally: each poll only reads bytes appended
// since the previous one. Parsing rules follow the open-source rollout
// statistics tools (session-info-plugin, TokenBar, codex-token-meter):
//   - token_count.info.total_token_usage is a cumulative snapshot; read the
//     last one, never sum snapshots. A step is counted only when the
//     snapshot total grows, so rate-limit-only repeats don't double count.
//   - cached_input_tokens is a subset of input_tokens (cache rate =
//     cached / input); reasoning_output_tokens is a subset of output_tokens.
//   - Newer builds may also write token_usage_record lines (one per model
//     response, deduplicated by response_id); used as a fallback when
//     token_count.info is null, never added on top of the snapshot.
//   - A dialogue round is one event_msg/user_message; a step is one model
//     request. Turn timing uses task_started/task_complete (duration_ms,
//     time_to_first_token_ms); tokens/sec is output tokens divided by the
//     summed per-step generation windows (first model output event to the
//     step's token_count), so it is an estimate, not an API measurement.
// A detailed-context endpoint is intentionally left for later; this route
// returns aggregates only and never conversation content.
// ---------------------------------------------------------------------------

type UsageBucket = {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
};

type TurnAccumulator = {
  startedAtMs: number | null;
  steps: number;
  outputTokens: number;
  recordOutputTokens: number;
  generationMs: number;
  ttftSamplesMs: number[];
  stepRequestStartMs: number | null;
  stepFirstResponseMs: number | null;
};

type CompletedTurn = {
  steps: number;
  outputTokens: number;
  durationMs: number | null;
  tokensPerSecond: number | null;
  avgTimeToFirstTokenMs: number | null;
  firstTimeToFirstTokenMs: number | null;
};

type RolloutState = {
  filePath: string;
  offset: number;
  remainder: string;
  userTurns: number;
  taskStarts: number;
  steps: number;
  recordSteps: number;
  seenResponseIds: Set<string>;
  recordTotal: UsageBucket;
  snapshotTotal: UsageBucket | null;
  prevSnapshotTotalTokens: number;
  modelContextWindow: number | null;
  currentTurn: TurnAccumulator | null;
  lastCompletedTurn: CompletedTurn | null;
  // Session-wide aggregates for the statistics card.
  modelMs: number;
  toolMs: number;
  ttftSumMs: number;
  ttftCount: number;
  pendingToolCalls: Map<string, number>;
  lastUsage: UsageBucket | null;
  baseSystemEst: number;
  developerEst: number;
  messageEst: number;
  queue: Promise<unknown>;
};

const rolloutStates = new Map<string, RolloutState>();

function emptyBucket(): UsageBucket {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function bucketFromUsage(raw: Record<string, unknown>): UsageBucket {
  const input = asNumber(raw.input_tokens);
  const output = asNumber(raw.output_tokens);
  return {
    inputTokens: input,
    cachedInputTokens: asNumber(raw.cached_input_tokens),
    cacheWriteInputTokens: asNumber(raw.cache_write_input_tokens),
    outputTokens: output,
    reasoningOutputTokens: asNumber(raw.reasoning_output_tokens),
    totalTokens: asNumber(raw.total_tokens) || input + output,
  };
}

function newTurn(startedAtMs: number | null): TurnAccumulator {
  return {
    startedAtMs,
    steps: 0,
    outputTokens: 0,
    recordOutputTokens: 0,
    generationMs: 0,
    ttftSamplesMs: [],
    stepRequestStartMs: startedAtMs,
    stepFirstResponseMs: null,
  };
}

function markFirstResponse(state: RolloutState, tsMs: number | null): void {
  const turn = state.currentTurn;
  if (!turn || tsMs === null || turn.stepFirstResponseMs !== null) return;
  turn.stepFirstResponseMs = tsMs;
  const requestStart = turn.stepRequestStartMs ?? turn.startedAtMs;
  if (requestStart !== null && tsMs >= requestStart) {
    turn.ttftSamplesMs.push(tsMs - requestStart);
    state.ttftSumMs += tsMs - requestStart;
    state.ttftCount += 1;
  }
}

function finishTurn(
  state: RolloutState,
  payload: Record<string, unknown>,
  tsMs: number | null,
): void {
  const turn = state.currentTurn;
  state.currentTurn = null;
  if (!turn) return;
  const outputTokens = turn.outputTokens || turn.recordOutputTokens;
  const durationMs =
    asNumber(payload.duration_ms) ||
    (tsMs !== null && turn.startedAtMs !== null
      ? tsMs - turn.startedAtMs
      : null);
  const generationMs = turn.generationMs > 0 ? turn.generationMs : durationMs;
  const officialTtft = asNumber(payload.time_to_first_token_ms) || null;
  state.lastCompletedTurn = {
    steps: turn.steps,
    outputTokens,
    durationMs,
    tokensPerSecond:
      generationMs && generationMs > 0 && outputTokens > 0
        ? outputTokens / (generationMs / 1000)
        : null,
    avgTimeToFirstTokenMs:
      turn.ttftSamplesMs.length > 0
        ? turn.ttftSamplesMs.reduce((sum, value) => sum + value, 0) /
          turn.ttftSamplesMs.length
        : officialTtft,
    firstTimeToFirstTokenMs: officialTtft ?? turn.ttftSamplesMs[0] ?? null,
  };
}


// Heuristic token estimate for context composition: ~4 chars/token for
// Latin text, ~1 token per CJK character. Only proportions matter; the
// exact occupancy comes from the provider-reported last usage.
function estimateTextTokens(text: string): number {
  let tokens = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    tokens +=
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff)
        ? 1
        : 0.25;
  }
  return Math.ceil(tokens);
}

function estimatePayloadTokens(payload: Record<string, unknown>): number {
  let tokens = 4; // structural framing
  const visit = (value: unknown, key: string): void => {
    if (typeof value === "string") {
      if (
        key === "text" ||
        key === "arguments" ||
        key === "output" ||
        key === "name" ||
        key === "summary"
      ) {
        tokens += estimateTextTokens(value);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, key);
      return;
    }
    const record = asRecord(value);
    if (!record) return;
    if (record.type === "input_image" || record.type === "image") {
      tokens += 1000;
      return;
    }
    for (const [childKey, child] of Object.entries(record)) {
      if (childKey === "encrypted_content" || childKey === "id") continue;
      visit(child, childKey);
    }
  };
  visit(payload, "");
  return tokens;
}

function applyRolloutLine(state: RolloutState, line: string): void {
  if (!line.trim()) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  const record = asRecord(parsed);
  const payload = record ? asRecord(record.payload) : null;
  if (!record || !payload) return;
  const tsMs =
    typeof record.timestamp === "string"
      ? Date.parse(record.timestamp) || null
      : null;
  const payloadType = typeof payload.type === "string" ? payload.type : "";

  if (record.type === "session_meta") {
    const base = asRecord(payload.base_instructions);
    if (base && typeof base.text === "string") {
      state.baseSystemEst = Math.max(
        state.baseSystemEst,
        estimateTextTokens(base.text),
      );
    }
    return;
  }

  if (record.type === "compacted") {
    const history = Array.isArray(payload.replacement_history)
      ? payload.replacement_history
      : [];
    state.developerEst = 0;
    state.messageEst = 0;
    for (const item of history) {
      const entry = asRecord(item);
      if (!entry) continue;
      if (entry.type === "message" && entry.role === "developer") {
        state.developerEst += estimatePayloadTokens(entry);
      } else {
        state.messageEst += estimatePayloadTokens(entry);
      }
    }
    return;
  }

  if (record.type === "token_usage_record") {
    const responseId =
      typeof payload.response_id === "string" ? payload.response_id : null;
    const usage = asRecord(payload.usage);
    if (!usage || (responseId && state.seenResponseIds.has(responseId))) {
      return;
    }
    if (responseId) state.seenResponseIds.add(responseId);
    const bucket = bucketFromUsage(usage);
    state.recordSteps += 1;
    state.recordTotal.inputTokens += bucket.inputTokens;
    state.recordTotal.cachedInputTokens += bucket.cachedInputTokens;
    state.recordTotal.cacheWriteInputTokens += bucket.cacheWriteInputTokens;
    state.recordTotal.outputTokens += bucket.outputTokens;
    state.recordTotal.reasoningOutputTokens += bucket.reasoningOutputTokens;
    state.recordTotal.totalTokens += bucket.totalTokens;
    if (state.currentTurn) {
      state.currentTurn.recordOutputTokens += bucket.outputTokens;
    }
    return;
  }

  if (record.type === "response_item") {
    if (payloadType === "message" && payload.role === "developer") {
      state.developerEst += estimatePayloadTokens(payload);
    } else {
      state.messageEst += estimatePayloadTokens(payload);
    }
    if (
      payloadType === "reasoning" ||
      payloadType === "function_call" ||
      payloadType === "custom_tool_call" ||
      payloadType === "web_search_call" ||
      payloadType === "local_shell_call" ||
      (payloadType === "message" && payload.role === "assistant")
    ) {
      markFirstResponse(state, tsMs);
      const callId =
        typeof payload.call_id === "string" ? payload.call_id : null;
      if (callId && tsMs !== null && payloadType !== "reasoning" &&
          !(payloadType === "message")) {
        state.pendingToolCalls.set(callId, tsMs);
      }
    } else if (payloadType.endsWith("_output") && tsMs !== null) {
      const callId =
        typeof payload.call_id === "string" ? payload.call_id : null;
      const startedAt = callId ? state.pendingToolCalls.get(callId) : undefined;
      if (callId && startedAt !== undefined) {
        state.pendingToolCalls.delete(callId);
        if (tsMs >= startedAt) state.toolMs += tsMs - startedAt;
      }
      // Tool results feed the next model request; the last one is the
      // closest approximation of when that request was sent. Skip this
      // while the current step's token_count is still outstanding (newer
      // builds emit it after tool outputs), or it would shrink the
      // measured model time for that step.
      if (state.currentTurn && state.currentTurn.stepFirstResponseMs === null) {
        state.currentTurn.stepRequestStartMs = tsMs;
      }
    }
    return;
  }

  if (record.type !== "event_msg") return;

  switch (payloadType) {
    case "user_message":
      state.userTurns += 1;
      break;
    case "task_started":
      state.taskStarts += 1;
      state.currentTurn = newTurn(tsMs);
      break;
    case "task_complete":
    case "turn_aborted":
      finishTurn(state, payload, tsMs);
      break;
    case "agent_message":
    case "agent_reasoning":
      markFirstResponse(state, tsMs);
      break;
    case "token_count": {
      const info = asRecord(payload.info);
      if (!info) break;
      const total = asRecord(info.total_token_usage);
      if (!total) break;
      const bucket = bucketFromUsage(total);
      const last = asRecord(info.last_token_usage);
      if (last) state.lastUsage = bucketFromUsage(last);
      const contextWindow = asNumber(info.model_context_window);
      if (contextWindow > 0) state.modelContextWindow = contextWindow;
      if (bucket.totalTokens > state.prevSnapshotTotalTokens) {
        state.steps += 1;
        const turn = state.currentTurn;
        if (turn) {
          turn.steps += 1;
          turn.outputTokens += last
            ? asNumber(last.output_tokens)
            : bucket.outputTokens - (state.snapshotTotal?.outputTokens ?? 0);
          if (tsMs !== null) {
            const windowStart =
              turn.stepFirstResponseMs ??
              turn.stepRequestStartMs ??
              turn.startedAtMs;
            if (windowStart !== null && tsMs > windowStart) {
              turn.generationMs += tsMs - windowStart;
            }
            const requestStart = turn.stepRequestStartMs ?? turn.startedAtMs;
            if (requestStart !== null && tsMs > requestStart) {
              state.modelMs += tsMs - requestStart;
            }
          }
          turn.stepFirstResponseMs = null;
          // Next request starts around now; a later tool output (older
          // event ordering) will refine this.
          turn.stepRequestStartMs = tsMs;
        }
      }
      state.prevSnapshotTotalTokens = Math.max(
        state.prevSnapshotTotalTokens,
        bucket.totalTokens,
      );
      state.snapshotTotal = bucket;
      break;
    }
    default:
      break;
  }
}

async function findRolloutFile(threadId: string): Promise<string | null> {
  const codexHome =
    process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
  let best: { filePath: string; mtimeMs: number } | null = null;
  for (const root of ["sessions", "archived_sessions"]) {
    let entries: string[];
    try {
      entries = await fs.readdir(path.join(codexHome, root), {
        recursive: true,
      });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const name = path.basename(entry);
      if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
      if (!name.includes(threadId)) continue;
      const filePath = path.join(codexHome, root, entry);
      try {
        const stat = await fs.stat(filePath);
        if (!best || stat.mtimeMs > best.mtimeMs) {
          best = { filePath, mtimeMs: stat.mtimeMs };
        }
      } catch {
        // File rotated away between listing and stat; skip it.
      }
    }
  }
  return best?.filePath ?? null;
}

async function refreshRolloutState(
  threadId: string,
): Promise<RolloutState | null> {
  let state = rolloutStates.get(threadId);
  if (!state) {
    const filePath = await findRolloutFile(threadId);
    if (!filePath) return null;
    state = {
      filePath,
      offset: 0,
      remainder: "",
      userTurns: 0,
      taskStarts: 0,
      steps: 0,
      recordSteps: 0,
      seenResponseIds: new Set(),
      recordTotal: emptyBucket(),
      snapshotTotal: null,
      prevSnapshotTotalTokens: 0,
      modelContextWindow: null,
      currentTurn: null,
      lastCompletedTurn: null,
      modelMs: 0,
      toolMs: 0,
      ttftSumMs: 0,
      ttftCount: 0,
      pendingToolCalls: new Map(),
      lastUsage: null,
      baseSystemEst: 0,
      developerEst: 0,
      messageEst: 0,
      queue: Promise.resolve(),
    };
    rolloutStates.set(threadId, state);
  }
  const current = state;
  const run = async (): Promise<void> => {
    let size: number;
    try {
      size = (await fs.stat(current.filePath)).size;
    } catch {
      rolloutStates.delete(threadId);
      return;
    }
    if (size < current.offset) {
      // Truncated or replaced; start over from the beginning.
      Object.assign(current, {
        offset: 0,
        remainder: "",
        userTurns: 0,
        taskStarts: 0,
        steps: 0,
        recordSteps: 0,
        seenResponseIds: new Set<string>(),
        recordTotal: emptyBucket(),
        snapshotTotal: null,
        prevSnapshotTotalTokens: 0,
        modelContextWindow: null,
        currentTurn: null,
        lastCompletedTurn: null,
        modelMs: 0,
        toolMs: 0,
        ttftSumMs: 0,
        ttftCount: 0,
        pendingToolCalls: new Map<string, number>(),
        lastUsage: null,
        baseSystemEst: 0,
        developerEst: 0,
        messageEst: 0,
      });
    }
    if (size === current.offset) return;
    const handle = await fs.open(current.filePath, "r");
    try {
      const length = size - current.offset;
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, current.offset);
      current.offset = size;
      const text = current.remainder + buffer.toString("utf8");
      const lines = text.split("\n");
      current.remainder = lines.pop() ?? "";
      for (const line of lines) applyRolloutLine(current, line);
    } finally {
      await handle.close();
    }
  };
  current.queue = current.queue.then(run, run);
  await current.queue;
  return rolloutStates.get(threadId) ?? null;
}

async function startIpcBridgeServer(options: ServerOptions): Promise<void> {
  const bridgeState = getIpcMainBridgeState();
  const app = Fastify({ logger: false });
  const websocketServer = new WebSocketServer({ noServer: true });

  await app.register(fastifyMultipart, {
    limits: {
      fileSize: Infinity,
    },
  });

  const uploadRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), "codex-web-uploads-"),
  );

  app.post("/__backend/upload", async (request, reply) => {
    if (!request.isMultipart()) {
      return reply.code(400).send({ error: "expected multipart upload body" });
    }

    const files = await Array.fromAsync(
      (async function* () {
        for await (const part of request.files()) {
          const label = part.filename?.trim() || "upload";

          const uploadedPath = path.join(uploadRoot, randomUUID());

          await fs.writeFile(uploadedPath, await part.toBuffer());

          yield {
            label,
            path: uploadedPath,
            fsPath: uploadedPath,
          };
        }
      })(),
    );

    return reply.send({ files });
  });

  app.get("/__backend/thread-usage", async (request, reply) => {
    const query = asRecord(request.query);
    const threadId =
      query && typeof query.threadId === "string" ? query.threadId : "";
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(threadId)) {
      return reply.code(400).send({ error: "invalid threadId" });
    }
    const state = await refreshRolloutState(threadId);
    if (!state) {
      return reply.code(404).send({ error: "rollout_not_found" });
    }
    const total = state.snapshotTotal ?? state.recordTotal;
    return reply
      .header("Cache-Control", "no-store")
      .send({
        threadId,
        inProgress: state.currentTurn !== null,
        userTurns: state.userTurns || state.taskStarts,
        steps: Math.max(state.steps, state.recordSteps),
        total,
        cacheRate:
          total.inputTokens > 0
            ? total.cachedInputTokens / total.inputTokens
            : null,
        modelContextWindow: state.modelContextWindow,
        lastCompletedTurn: state.lastCompletedTurn,
        context: (() => {
          const usedTokens = state.lastUsage?.totalTokens ?? null;
          const systemTokens = state.baseSystemEst + state.developerEst;
          const messageTokens = state.messageEst;
          return {
            usedTokens,
            contextWindow: state.modelContextWindow,
            percent:
              usedTokens !== null && state.modelContextWindow
                ? Math.min(
                    100,
                    Math.round((usedTokens / state.modelContextWindow) * 100),
                  )
                : null,
            breakdown: {
              systemTokens,
              // Tool definitions are not stored in the rollout; estimate
              // them as the residual between provider-reported occupancy
              // and the estimated system + message composition.
              toolsTokens:
                usedTokens === null
                  ? 0
                  : Math.max(0, usedTokens - systemTokens - messageTokens),
              messageTokens,
            },
          };
        })(),
        session: {
          modelMs: state.modelMs,
          toolMs: state.toolMs,
          avgTimeToFirstTokenMs:
            state.ttftCount > 0 ? state.ttftSumMs / state.ttftCount : null,
          tokensPerSecond:
            state.modelMs > 0 && total.outputTokens > 0
              ? total.outputTokens / (state.modelMs / 1000)
              : null,
        },
      });
  });

  await app.register(fastifyStatic, {
    root: "/",
    prefix: "/@fs/",
    decorateReply: false,
  });

  await app.register(fastifyStatic, {
    root: path.resolve(__dirname, "../../scratch/asar/webview"),
    prefix: "/",
  });

  app.get("/", async (_request, reply) => {
    return reply.sendFile("index.html");
  });

  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith("/@fs/")) {
      return reply.code(404).send({ error: "Not Found" });
    }

    if (request.method === "GET") {
      return reply.sendFile("index.html");
    }
    return reply.code(404).send({ error: "Not Found" });
  });

  app.server.on("upgrade", (request, socket, head) => {
    const requestUrl = request.url ?? "/";
    const host = request.headers.host ?? "localhost";
    const url = new URL(requestUrl, `http://${host}`);
    if (url.pathname !== "/__backend/ipc") {
      socket.destroy();
      return;
    }

    websocketServer.handleUpgrade(request, socket, head, (upgradedSocket) => {
      websocketServer.emit("connection", upgradedSocket, request);
    });
  });

  const rendererSockets = new Map<number, WebSocket>();
  const rendererPorts = new Map<number, MessagePortBridge>();
  const rendererWindowFactory = new Promise<() => Promise<RendererWindow>>(
    (resolve) => {
      bridgeState.setRendererWindowFactory = resolve;
    },
  );
  bridgeState.sendToRenderer = (webContentsId, message): void => {
    const socket = rendererSockets.get(webContentsId);
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  };

  bridgeState.postToRenderer = (
    webContentsId,
    channel,
    message,
    ports,
  ): void => {
    const bridge = rendererPorts.get(webContentsId);
    if (!bridge) {
      for (const port of ports) port.close();
      return;
    }
    bridgeState.sendToRenderer?.(webContentsId, {
      type: "ipc-main-post-message",
      channel,
      message: serialize(message),
      portIds: bridge.exportPorts(ports),
    });
  };

  websocketServer.on("connection", (socket) => {
    const portBridge = new MessagePortBridge((packet) => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(
          JSON.stringify(
            packet.type === "message-port-message"
              ? { ...packet, data: serialize(packet.data) }
              : packet,
          ),
        );
      }
    });
    let rendererWindow: RendererWindow | undefined;
    // Each tab is a real registered app view, with its own IPC client and ownership.
    const rendererReady = rendererWindowFactory
      .then(async (createWindow) => {
        if (socket.readyState !== WebSocket.OPEN) return undefined;
        const window = await createWindow();
        if (socket.readyState !== WebSocket.OPEN || window.isDestroyed()) {
          window.destroy();
          socket.close(1012, "Renderer window closed");
          return undefined;
        }
        rendererWindow = window;
        // Workspace changes can close an app view while its browser is connected.
        // Let the browser reconnect instead of dispatching IPC to a dead window.
        window.once("closed", () =>
          socket.close(1012, "Renderer window closed"),
        );
        rendererSockets.set(window.webContents.id, socket);
        rendererPorts.set(window.webContents.id, portBridge);
        return window;
      })
      .catch((error) => {
        console.error("[ipc-bridge] failed to create renderer window", error);
        socket.close(1011, "Renderer initialization failed");
        return undefined;
      });

    const dispatchPostMessage = (
      channel: string,
      message: unknown,
      ports: MessagePortMain[],
      windowId: number,
    ): void => {
      const handler = bridgeState.handleRendererPostMessage;
      if (handler) {
        handler(channel, message, ports, windowId);
        return;
      }

      console.error(
        `[ipc-bridge] no ipcMain postMessage handler for channel ${channel}`,
      );
      for (const port of ports) {
        port.close();
      }
    };

    socket.on("close", () => {
      portBridge.close();
      if (rendererWindow) {
        rendererSockets.delete(rendererWindow.webContents.id);
        rendererPorts.delete(rendererWindow.webContents.id);
        rendererWindow.destroy();
      }
    });

    socket.on("message", async (rawData) => {
      const window = await rendererReady;
      if (!window || socket.readyState !== WebSocket.OPEN) return;
      let message: RendererToMainMessage;
      try {
        message = JSON.parse(String(rawData)) as RendererToMainMessage;
      } catch (error) {
        console.error("[ipc-bridge] invalid JSON payload", error);
        return;
      }

      if (message.type === "ipc-renderer-send") {
        bridgeState.handleRendererSend?.(
          message.channel,
          message.args,
          window.id,
        );
        return;
      }

      if (
        message.type === "ipc-renderer-post-message" ||
        message.type === "message-port-message" ||
        message.type === "message-port-close"
      ) {
        try {
          if (message.type === "ipc-renderer-post-message") {
            const ports = portBridge.importPorts(message.portIds);
            dispatchPostMessage(
              message.channel,
              message.message,
              ports,
              window.id,
            );
          } else if (message.type === "message-port-message") {
            portBridge.receive({ ...message, data: deserialize(message.data) });
          } else {
            portBridge.receive(message);
          }
        } catch (error) {
          console.error("[ipc-bridge] invalid MessagePort payload", error);
          socket.close(1003, "Invalid MessagePort payload");
        }
        return;
      }

      if (message.type === "workspace-directory-entries-request") {
        const { requestId } = message;
        getWorkspaceDirectoryEntries(message)
          .then((result) => {
            const payload: MainToRendererMessage = {
              type: "workspace-directory-entries-result",
              requestId,
              ok: true,
              result,
            };
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify(payload));
            }
          })
          .catch((error) => {
            const payload: MainToRendererMessage = {
              type: "workspace-directory-entries-result",
              requestId,
              ok: false,
              errorMessage: errorMessage(error),
            };
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify(payload));
            }
          });
        return;
      }

      if (message.type === "ipc-renderer-invoke") {
        const { channel, requestId, args } = message;
        Promise.resolve(
          bridgeState.handleRendererInvoke?.(channel, args, window.id) ??
            Promise.reject(
              new Error(
                `[ipc-bridge] no ipcMain.handle for channel ${channel}`,
              ),
            ),
        )
          .then((result) => {
            const payload: MainToRendererMessage = {
              type: "ipc-renderer-invoke-result",
              requestId,
              ok: true,
              result,
            };
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify(payload));
            }
          })
          .catch((error) => {
            const payload: MainToRendererMessage = {
              type: "ipc-renderer-invoke-result",
              requestId,
              ok: false,
              errorMessage: errorMessage(error),
            };
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify(payload));
            }
          });
      }
    });
  });

  await app.listen({ host: options.host, port: options.port });
  console.log(`IPC bridge listening at ws://${options.host}:${options.port}`);

  ensureElectronLikeProcessContext();
  installModuleAliasHook();

  const packageJson = JSON.parse(
    await fs.readFile(
      path.resolve(__dirname, "../../scratch/asar/package.json"),
      "utf8",
    ),
  );

  globalThis.__CODEX_SHIM_VALUES__ = {
    version: packageJson.version,
  };

  // The upstream entrypoint initializes network policy and starts the app once.
  require(path.resolve(__dirname, "../../scratch/asar", packageJson.main));
}

async function main(args: string[]) {
  const options = parseServerArgs(args);

  await startIpcBridgeServer(options);
}

main(process.argv.slice(2));
