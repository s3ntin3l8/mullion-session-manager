import type { FastifyInstance } from "fastify";
import {
  LENGTH_PREFIX_BYTES,
  MAX_FRAME_BYTES,
  SSH_AGENTC_REQUEST_IDENTITIES,
  SSH_AGENT_FAILURE_FRAME,
  SignOnlyFilter,
  SshAgentFrameTooLargeError,
  type FilterResult,
} from "./ssh-agent-filter.js";
import {
  CHANNEL_WINDOW_BYTES,
  PONG_TIMEOUT_MS,
  type MuxChannel,
  type MuxConnection,
} from "./ssh-agent-mux.js";

export function pickBridge(
  app: FastifyInstance,
  exclude?: ReadonlySet<string>,
): { bridgeId: string; mux: MuxConnection } | null {
  const healthCutoff = Date.now() - PONG_TIMEOUT_MS;
  let bestHealthy: {
    bridgeId: string;
    connectedAt: number;
    mux: MuxConnection;
    lastPongAt: number;
    priority: number;
  } | null = null;
  let bestAny: {
    bridgeId: string;
    connectedAt: number;
    mux: MuxConnection;
    priority: number;
  } | null = null;
  for (const [bridgeId, bridge] of app.connectedBridges) {
    if (exclude?.has(bridgeId)) continue;
    const priority = bridge.priority ?? 0;
    const lastPongAt = bridge.lastPongAt;
    if (
      bestAny === null ||
      priority < bestAny.priority ||
      (priority === bestAny.priority && bridge.connectedAt > bestAny.connectedAt)
    ) {
      bestAny = { bridgeId, connectedAt: bridge.connectedAt, mux: bridge.mux, priority };
    }
    if (lastPongAt !== undefined && lastPongAt >= healthCutoff) {
      if (
        bestHealthy === null ||
        priority < bestHealthy.priority ||
        (priority === bestHealthy.priority &&
          (lastPongAt > bestHealthy.lastPongAt ||
            (lastPongAt === bestHealthy.lastPongAt &&
              bridge.connectedAt > bestHealthy.connectedAt)))
      ) {
        bestHealthy = {
          bridgeId,
          connectedAt: bridge.connectedAt,
          mux: bridge.mux,
          lastPongAt,
          priority,
        };
      }
    }
  }
  return bestHealthy ?? bestAny;
}

/** Per-bridge first-reply timeout for `SSH_AGENTC_REQUEST_IDENTITIES`.
 * Half of `PONG_TIMEOUT_MS` (5s) so a hung bridge fails over to the next
 * bridge well before the agent-side `FIRST_REPLY_DEADLINE_MS` (`PONG_TIMEOUT_MS`)
 * closes the client socket. Never armed for non-identity-list requests (e.g.
 * `SSH_AGENTC_SIGN_REQUEST`), which may be waiting on a human approval prompt. */
export const BRIDGE_FIRST_REPLY_TIMEOUT_MS = PONG_TIMEOUT_MS / 2;

/** Bounded total wait across all failover attempts for a single connection
 * before any usable reply has arrived. */
export const TOTAL_FAILOVER_WAIT_MS = PONG_TIMEOUT_MS;

/** Maximum buffered request bytes held for replay before a bridge replies. */
export const MAX_REPLAY_BUFFER_BYTES = CHANNEL_WINDOW_BYTES;

const BRIDGE_FAILOVER_WARN_INTERVAL_MS = 10 * 60_000;
const lastBridgeFailoverWarnAt = new Map<string, number>();

export function resetBridgeFailoverWarnThrottle(): void {
  lastBridgeFailoverWarnAt.clear();
}

export function forgetBridgeFailoverWarning(bridgeId: string): void {
  lastBridgeFailoverWarnAt.delete(bridgeId);
}

function warnBridgeSkippedThrottled(app: FastifyInstance, bridgeId: string, reason: string): void {
  const now = Date.now();
  const prev = lastBridgeFailoverWarnAt.get(bridgeId);
  if (prev !== undefined && now - prev < BRIDGE_FAILOVER_WARN_INTERVAL_MS) {
    return;
  }
  lastBridgeFailoverWarnAt.set(bridgeId, now);
  app.log.warn(
    { bridgeId, reason },
    `[ssh-agent] bridge ${bridgeId} skipped (${reason}) — failing over`,
  );
}

function setBridgeAgentFailed(
  app: FastifyInstance,
  bridgeId: string,
  mux: MuxConnection,
  failed: boolean,
): void {
  const entry = app.connectedBridges.get(bridgeId);
  if (entry && entry.mux === mux) {
    entry.agentFailed = failed;
  }
  if (!failed) {
    lastBridgeFailoverWarnAt.delete(bridgeId);
  }
}

type PendingRequestKind = "unknown" | "identities" | "other";

interface PendingOutgoingChunk {
  data: Buffer;
  ackPending: boolean;
}

interface ClientSink {
  sendReply(chunk: Buffer): void;
  sendEof(): void;
  close(): void;
  getSendWindow(): number;
  acknowledgeInput(byteCount: number): void;
  emitDrain?(): void;
}

class BridgeFailoverSession {
  private readonly triedBridgeIds = new Set<string>();
  private readonly filter: SignOnlyFilter | null;

  private currentBridgeId: string | null = null;
  private currentBridgeMux: MuxConnection | null = null;
  private currentBridgeChannel: MuxChannel | null = null;
  private attemptId = 0;

  private hasReplied = false;
  private clientClosed = false;
  private clientEof = false;

  private pendingRequestKind: PendingRequestKind = "unknown";
  private requestPeekBuf = Buffer.alloc(0);
  private requestBytesToSkip = 0;
  private firstRequestFrameSeen = false;
  private hasBufferedNonIdentities = false;

  private bufferedChunks: PendingOutgoingChunk[] = [];
  private bufferedBytes = 0;
  private replayOverflowed = false;

  private outgoingPending: PendingOutgoingChunk[] = [];
  private outgoingPendingBytes = 0;

  private replyPeekBuf = Buffer.alloc(0);
  private replyPending: Buffer[] = [];

  private firstReplyTimer: ReturnType<typeof setTimeout> | null = null;
  private totalWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly startedAt = Date.now();

  constructor(
    private readonly app: FastifyInstance,
    private readonly sink: ClientSink,
    private readonly filtered: boolean,
    private readonly isStopped?: () => boolean,
  ) {
    this.filter = filtered ? new SignOnlyFilter() : null;
  }

  start(): void {
    this.totalWaitTimer = setTimeout(() => {
      this.totalWaitTimer = null;
      if (this.hasReplied || this.clientClosed) return;
      // A live bridge holding a non-identities request (e.g. SIGN_REQUEST) may
      // be waiting on a human approval prompt — never abort it on the failover
      // wait timer.
      if (
        this.hasBufferedNonIdentities &&
        this.currentBridgeChannel !== null &&
        !this.currentBridgeChannel.closed
      ) {
        return;
      }
      this.abortAll();
    }, TOTAL_FAILOVER_WAIT_MS);
    this.totalWaitTimer.unref?.();
    this.attemptNextBridge();
  }

  getRemainingSendWindow(): number {
    if (this.currentBridgeChannel) {
      return Math.max(0, this.currentBridgeChannel.sendWindow - this.outgoingPendingBytes);
    }
    return Math.max(0, CHANNEL_WINDOW_BYTES - this.outgoingPendingBytes);
  }

  acknowledgeReplyConsumed(byteCount: number): void {
    if (this.currentBridgeChannel && !this.currentBridgeChannel.closed) {
      this.currentBridgeChannel.acknowledgeConsumed(byteCount);
    }
  }

  flushReplyPending(): void {
    const channel = this.currentBridgeChannel;
    if (!channel || this.clientClosed) return;
    while (this.replyPending.length > 0) {
      const next = this.replyPending[0];
      if (next.length > this.sink.getSendWindow()) return;
      this.replyPending.shift();
      this.sink.sendReply(next);
      if (!channel.closed) {
        channel.acknowledgeConsumed(next.length);
      }
    }
  }

  handleClientData(chunk: Buffer): void {
    if (this.clientClosed) return;
    if (this.isStopped?.()) {
      this.abortAll();
      return;
    }

    if (this.filter) {
      let result: FilterResult;
      try {
        result = this.filter.feed(chunk);
      } catch (err) {
        if (!(err instanceof SshAgentFrameTooLargeError)) throw err;
        this.abortAll();
        return;
      }
      for (let i = 0; i < result.reject.length; i++) {
        const rejectFrame = result.reject[i];
        if (rejectFrame.length <= this.sink.getSendWindow()) {
          this.sink.sendReply(rejectFrame);
        }
        this.sink.acknowledgeInput(result.rejectedLengths[i]);
      }
      for (const frame of result.forward) {
        this.acceptRequestChunk(frame, true);
      }
    } else {
      this.acceptRequestChunk(chunk, false);
    }
  }

  handleClientEof(): void {
    if (this.clientClosed) return;
    this.clientEof = true;
    if (this.currentBridgeChannel && !this.currentBridgeChannel.closed) {
      this.currentBridgeChannel.eof();
    }
  }

  handleClientClose(): void {
    if (this.clientClosed) return;
    this.clientClosed = true;
    this.clearTimers();
    this.bufferedChunks = [];
    this.bufferedBytes = 0;
    this.outgoingPending = [];
    this.outgoingPendingBytes = 0;
    this.replyPending = [];
    if (this.currentBridgeChannel && !this.currentBridgeChannel.closed) {
      this.currentBridgeChannel.close();
    }
    this.currentBridgeChannel = null;
  }

  private acceptRequestChunk(chunk: Buffer, ackInputOnSend: boolean): void {
    if (chunk.length === 0) return;
    this.inspectPendingRequestFrames(chunk);
    const entry: PendingOutgoingChunk = { data: chunk, ackPending: ackInputOnSend };
    if (!this.hasReplied && !this.replayOverflowed) {
      if (this.bufferedBytes + chunk.length <= MAX_REPLAY_BUFFER_BYTES) {
        this.bufferedChunks.push(entry);
        this.bufferedBytes += chunk.length;
      } else {
        this.replayOverflowed = true;
        this.bufferedChunks = [];
        this.bufferedBytes = 0;
      }
    }
    this.outgoingPending.push(entry);
    this.outgoingPendingBytes += chunk.length;
    this.flushOutgoing();
    if (
      this.pendingRequestKind === "identities" &&
      !this.hasBufferedNonIdentities &&
      !this.hasReplied &&
      this.firstReplyTimer === null &&
      this.currentBridgeChannel !== null
    ) {
      this.armFirstReplyTimer(this.attemptId);
    }
  }

  private inspectPendingRequestFrames(chunk: Buffer): void {
    if (this.hasReplied || this.hasBufferedNonIdentities) return;
    let pos = 0;
    while (pos < chunk.length) {
      if (this.requestBytesToSkip > 0) {
        const skip = Math.min(this.requestBytesToSkip, chunk.length - pos);
        pos += skip;
        this.requestBytesToSkip -= skip;
        continue;
      }
      const needed = LENGTH_PREFIX_BYTES + 1;
      if (this.requestPeekBuf.length < needed) {
        const take = Math.min(chunk.length - pos, needed - this.requestPeekBuf.length);
        this.requestPeekBuf = Buffer.concat([this.requestPeekBuf, chunk.subarray(pos, pos + take)]);
        pos += take;
      }
      if (this.requestPeekBuf.length < needed) return;

      const declaredLength = this.requestPeekBuf.readUInt32BE(0);
      const messageType = this.requestPeekBuf.readUInt8(LENGTH_PREFIX_BYTES);
      this.requestPeekBuf = Buffer.alloc(0);

      const isIdentities =
        declaredLength >= 1 &&
        declaredLength <= MAX_FRAME_BYTES &&
        messageType === SSH_AGENTC_REQUEST_IDENTITIES;

      if (!this.firstRequestFrameSeen) {
        this.firstRequestFrameSeen = true;
        this.pendingRequestKind = isIdentities ? "identities" : "other";
      }
      if (!isIdentities) {
        this.hasBufferedNonIdentities = true;
        this.clearFirstReplyTimer();
        return;
      }
      this.requestBytesToSkip = declaredLength - 1;
    }
  }

  private clearFirstReplyTimer(): void {
    if (this.firstReplyTimer !== null) {
      clearTimeout(this.firstReplyTimer);
      this.firstReplyTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearFirstReplyTimer();
    if (this.totalWaitTimer !== null) {
      clearTimeout(this.totalWaitTimer);
      this.totalWaitTimer = null;
    }
  }

  private countUntriedBridgesIncludingCurrent(): number {
    let untried = 1;
    for (const bridgeId of this.app.connectedBridges.keys()) {
      if (!this.triedBridgeIds.has(bridgeId)) {
        untried++;
      }
    }
    return untried;
  }

  private armFirstReplyTimer(attempt: number): void {
    this.clearFirstReplyTimer();
    if (
      this.pendingRequestKind !== "identities" ||
      this.hasBufferedNonIdentities ||
      this.hasReplied ||
      this.clientClosed
    ) {
      return;
    }
    const elapsed = Date.now() - this.startedAt;
    const remaining = Math.max(0, TOTAL_FAILOVER_WAIT_MS - elapsed);
    const bridgesLeft = this.countUntriedBridgesIncludingCurrent();
    const delay = Math.min(
      BRIDGE_FIRST_REPLY_TIMEOUT_MS,
      Math.max(Math.floor(remaining / bridgesLeft), Math.min(remaining, 500)),
    );
    this.firstReplyTimer = setTimeout(() => {
      this.firstReplyTimer = null;
      if (attempt !== this.attemptId || this.hasReplied || this.clientClosed) return;
      if (this.pendingRequestKind !== "identities" || this.hasBufferedNonIdentities) return;
      this.failoverFromCurrentBridge("first-reply timeout");
    }, delay);
    this.firstReplyTimer.unref?.();
  }

  private flushOutgoing(): void {
    const channel = this.currentBridgeChannel;
    if (!channel || channel.closed || this.clientClosed) return;
    let sentAny = false;
    while (this.outgoingPending.length > 0) {
      const next = this.outgoingPending[0];
      if (next.data.length > channel.sendWindow) break;
      this.outgoingPending.shift();
      this.outgoingPendingBytes -= next.data.length;
      channel.send(next.data);
      if (next.ackPending) {
        next.ackPending = false;
        this.sink.acknowledgeInput(next.data.length);
      }
      sentAny = true;
    }
    if (sentAny) {
      this.sink.emitDrain?.();
    }
  }

  private attemptNextBridge(): void {
    if (this.clientClosed || this.isStopped?.()) {
      this.abortAll();
      return;
    }
    const picked = pickBridge(this.app, this.triedBridgeIds);
    if (!picked) {
      this.abortAll();
      return;
    }

    const attempt = ++this.attemptId;
    this.triedBridgeIds.add(picked.bridgeId);
    this.currentBridgeId = picked.bridgeId;
    this.currentBridgeMux = picked.mux;
    this.currentBridgeChannel = null;
    this.replyPeekBuf = Buffer.alloc(0);

    picked.mux
      .openChannel({ stream: true })
      .then((bridgeChannel) => {
        if (attempt !== this.attemptId || this.clientClosed || this.isStopped?.()) {
          if (!bridgeChannel.closed) bridgeChannel.close();
          return;
        }
        this.attachBridgeChannel(bridgeChannel, attempt, picked.bridgeId, picked.mux);
      })
      .catch(() => {
        if (attempt !== this.attemptId || this.clientClosed) return;
        this.failoverFromCurrentBridge("channel open failed");
      });
  }

  private attachBridgeChannel(
    bridgeChannel: MuxChannel,
    attempt: number,
    bridgeId: string,
    bridgeMux: MuxConnection,
  ): void {
    this.currentBridgeChannel = bridgeChannel;

    bridgeChannel.onDrain(() => {
      if (attempt !== this.attemptId || this.clientClosed) return;
      this.flushOutgoing();
    });

    bridgeChannel.onData((chunk) => {
      if (attempt !== this.attemptId || this.clientClosed) return;
      this.handleBridgeData(chunk, bridgeId, bridgeMux);
    });

    bridgeChannel.onEof(() => {
      if (attempt !== this.attemptId || this.clientClosed) return;
      if (this.hasReplied) {
        this.sink.sendEof();
      }
    });

    bridgeChannel.onClose(() => {
      if (attempt !== this.attemptId || this.clientClosed) return;
      if (this.hasReplied) {
        this.abortAll();
        return;
      }
      this.failoverFromCurrentBridge("channel closed early");
    });

    if (bridgeChannel.closed) {
      this.failoverFromCurrentBridge("channel closed early");
      return;
    }

    this.flushOutgoing();
    if (this.clientEof && !bridgeChannel.closed) {
      bridgeChannel.eof();
    }
    if (
      this.pendingRequestKind === "identities" &&
      !this.hasBufferedNonIdentities &&
      !this.hasReplied
    ) {
      this.armFirstReplyTimer(attempt);
    }
  }

  private handleBridgeData(chunk: Buffer, bridgeId: string, bridgeMux: MuxConnection): void {
    if (this.hasReplied) {
      this.enqueueReply(chunk);
      return;
    }

    if (this.pendingRequestKind !== "identities") {
      this.markBridgeReplied(bridgeId, bridgeMux);
      this.enqueueReply(chunk);
      return;
    }

    this.replyPeekBuf = Buffer.concat([this.replyPeekBuf, chunk]);
    const failureLen = SSH_AGENT_FAILURE_FRAME.length;
    const compareLen = Math.min(this.replyPeekBuf.length, failureLen);
    const matchesPrefix = this.replyPeekBuf
      .subarray(0, compareLen)
      .equals(SSH_AGENT_FAILURE_FRAME.subarray(0, compareLen));

    if (!matchesPrefix || this.replyPeekBuf.length > failureLen || this.hasBufferedNonIdentities) {
      const flushed = this.replyPeekBuf;
      this.replyPeekBuf = Buffer.alloc(0);
      this.markBridgeReplied(bridgeId, bridgeMux);
      this.enqueueReply(flushed);
      return;
    }

    if (this.replyPeekBuf.length === failureLen) {
      this.replyPeekBuf = Buffer.alloc(0);
      this.failoverFromCurrentBridge("agent returned SSH_AGENT_FAILURE");
    }
  }

  private markBridgeReplied(bridgeId: string, bridgeMux: MuxConnection): void {
    this.hasReplied = true;
    this.clearTimers();
    this.bufferedChunks = [];
    this.bufferedBytes = 0;
    setBridgeAgentFailed(this.app, bridgeId, bridgeMux, false);
  }

  private enqueueReply(chunk: Buffer): void {
    if (this.filtered) {
      this.replyPending.push(chunk);
      this.flushReplyPending();
    } else {
      this.sink.sendReply(chunk);
    }
  }

  private failoverFromCurrentBridge(reason: string): void {
    this.clearFirstReplyTimer();
    const failedId = this.currentBridgeId;
    const failedMux = this.currentBridgeMux;
    const oldChannel = this.currentBridgeChannel;
    this.currentBridgeChannel = null;
    this.attemptId++;
    if (oldChannel && !oldChannel.closed) {
      oldChannel.close();
    }
    if (failedId && failedMux) {
      setBridgeAgentFailed(this.app, failedId, failedMux, true);
      warnBridgeSkippedThrottled(this.app, failedId, reason);
    }
    if (this.replayOverflowed) {
      this.abortAll();
      return;
    }
    this.outgoingPending = [...this.bufferedChunks];
    this.outgoingPendingBytes = this.bufferedBytes;
    this.attemptNextBridge();
  }

  private abortAll(): void {
    if (this.clientClosed) return;
    this.clientClosed = true;
    this.attemptId++;
    this.clearTimers();
    this.bufferedChunks = [];
    this.bufferedBytes = 0;
    this.outgoingPending = [];
    this.outgoingPendingBytes = 0;
    this.replyPending = [];
    const oldChannel = this.currentBridgeChannel;
    this.currentBridgeChannel = null;
    if (oldChannel && !oldChannel.closed) {
      oldChannel.close();
    }
    this.sink.close();
  }
}

/**
 * Opens a virtual `MuxChannel` for the primary's own local `ssh-agent.sock`
 * (`src/plugins/ssh-agent.ts`) that fails over across `app.connectedBridges`.
 * Returns `null` immediately when no bridge is connected.
 */
export function openPrimaryBridgeChannel(app: FastifyInstance): MuxChannel | null {
  if (app.connectedBridges.size === 0) return null;

  let closed = false;
  const dataListeners: Array<(chunk: Buffer) => void> = [];
  const eofListeners: Array<() => void> = [];
  const closeListeners: Array<() => void> = [];
  const drainListeners: Array<() => void> = [];

  const sink: ClientSink = {
    sendReply(chunk) {
      for (const listener of dataListeners) listener(chunk);
    },
    sendEof() {
      for (const listener of eofListeners) listener();
    },
    close() {
      if (closed) return;
      closed = true;
      for (const listener of closeListeners) listener();
    },
    getSendWindow() {
      return CHANNEL_WINDOW_BYTES;
    },
    acknowledgeInput() {},
    emitDrain() {
      for (const listener of drainListeners) listener();
    },
  };

  const session = new BridgeFailoverSession(app, sink, false);

  const channel: MuxChannel = {
    id: 0,
    get sendWindow() {
      return session.getRemainingSendWindow();
    },
    get closed() {
      return closed;
    },
    send(chunk) {
      session.handleClientData(chunk);
    },
    eof() {
      session.handleClientEof();
    },
    close() {
      if (closed) return;
      closed = true;
      session.handleClientClose();
      for (const listener of closeListeners) listener();
    },
    onData(listener) {
      dataListeners.push(listener);
    },
    onEof(listener) {
      eofListeners.push(listener);
    },
    onClose(listener) {
      closeListeners.push(listener);
      if (closed) listener();
    },
    onDrain(listener) {
      drainListeners.push(listener);
    },
    acknowledgeConsumed(byteCount) {
      session.acknowledgeReplyConsumed(byteCount);
    },
  };

  session.start();
  return channel;
}

/**
 * Pipes an agent-side `MuxChannel` to connected bridges with `SignOnlyFilter`
 * enforcement and automatic failover across `app.connectedBridges`.
 */
export function pipeFilteredChannelWithFailover(
  app: FastifyInstance,
  agentChannel: MuxChannel,
  opts?: { isStopped?: () => boolean },
): void {
  const sink: ClientSink = {
    sendReply(chunk) {
      if (!agentChannel.closed) agentChannel.send(chunk);
    },
    sendEof() {
      if (!agentChannel.closed) agentChannel.eof();
    },
    close() {
      if (!agentChannel.closed) agentChannel.close();
    },
    getSendWindow() {
      return agentChannel.sendWindow;
    },
    acknowledgeInput(byteCount) {
      if (!agentChannel.closed) agentChannel.acknowledgeConsumed(byteCount);
    },
  };

  const session = new BridgeFailoverSession(app, sink, true, opts?.isStopped);
  agentChannel.onData((chunk) => session.handleClientData(chunk));
  agentChannel.onEof(() => session.handleClientEof());
  agentChannel.onClose(() => session.handleClientClose());
  agentChannel.onDrain(() => session.flushReplyPending());
  session.start();
}
