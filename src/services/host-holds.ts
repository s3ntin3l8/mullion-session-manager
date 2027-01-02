// Issue #4351 — holding a host while it is updated. A held host takes no new
// changing step; the ones already running are counted so the update can wait
// for them. Both checks and the registration happen synchronously, so no step
// can start between "nothing is running" and the update. In memory only: a
// restart of the primary releases every hold.
import { AsyncLocalStorage } from "node:async_hooks";
import { HostHeldError, isIdempotentRequest } from "./remote-host-errors.js";

export { hostUpdatingReason } from "../shared/constants.js";

/** Changing requests that carry no risk when lost, so they are neither counted
 * nor refused: settings sent again on connect, and token refresh. (Terminal
 * input goes over a stream, never through a request.) */
export const RISK_FREE_REQUEST_PATHS =
  /^\/internal\/(terminal\/palette|background-pool|host-settings|sessions\/[^/]+\/(github-auth|attention\/ack))(\?|$)/;

/** A compound step (create a worktree, then spawn) claimed by its host; it may
 * finish sending its own requests after a hold begins. */
interface StepScope {
  parent: StepScope | undefined;
  claims: Map<string, number>;
  /** Hosts this scope may send to without having been counted (the update). */
  through: Set<string>;
  closed: boolean;
}

const scopes = new AsyncLocalStorage<StepScope>();
const held = new Map<string, string>();
const running = new Map<string, Map<number, string>>();
const deferred = new Map<string, Array<() => Promise<unknown>>>();
let nextStepId = 0;

export function holdHost(hostId: string, hostName: string): void {
  held.set(hostId, hostName);
}

export function releaseHost(hostId: string): void {
  held.delete(hostId);
  const due = deferred.get(hostId) ?? [];
  deferred.delete(hostId);
  for (const send of due) void send().catch(() => {});
}

/** Sends something a hold refused once the host is released. `send` handles its
 * own failure. */
export function afterHostRelease(hostId: string, send: () => Promise<unknown>): void {
  const due = deferred.get(hostId);
  if (due) due.push(send);
  else deferred.set(hostId, [send]);
}

export function isHostHeld(hostId: string): boolean {
  return held.has(hostId);
}

export function anyHostHeld(): boolean {
  return held.size > 0;
}

/** What is still running on a host, one label per step. */
export function runningHostSteps(hostId: string): string[] {
  return [...(running.get(hostId)?.values() ?? [])];
}

function register(hostId: string, label: string): number {
  const id = ++nextStepId;
  let steps = running.get(hostId);
  if (!steps) running.set(hostId, (steps = new Map()));
  steps.set(id, label);
  return id;
}

function unregister(hostId: string, id: number): void {
  const steps = running.get(hostId);
  steps?.delete(id);
  if (steps?.size === 0) running.delete(hostId);
}

function permitted(hostId: string): boolean {
  for (let s = scopes.getStore(); s; s = s.parent) {
    if (!s.closed && (s.claims.has(hostId) || s.through.has(hostId))) return true;
  }
  return false;
}

/** Runs `work` in a scope that can claim hosts with `claimHostStep`; the claims
 * end with it. */
export async function withHostSteps<T>(work: () => Promise<T>): Promise<T> {
  const scope: StepScope = {
    parent: scopes.getStore(),
    claims: new Map(),
    through: new Set(),
    closed: false,
  };
  try {
    return await scopes.run(scope, work);
  } finally {
    scope.closed = true;
    for (const [hostId, id] of scope.claims) unregister(hostId, id);
  }
}

/** Starts a compound step on `hostId`. False when the host is held: the caller
 * must not send anything. Needs an enclosing `withHostSteps` to be counted. */
export function claimHostStep(hostId: string, label: string): boolean {
  if (permitted(hostId)) return true;
  if (held.has(hostId)) return false;
  // A closed scope would never release it again.
  const scope = scopes.getStore();
  if (scope && !scope.closed) scope.claims.set(hostId, register(hostId, label));
  return true;
}

/** A background job's own step, counted until `work` settles rather than until
 * the caller's scope ends. False, with nothing run, when the host is held and
 * the caller has no claim on it. `work` handles its own failure. */
export function startBackgroundHostStep(
  hostId: string,
  label: string,
  work: () => Promise<void>,
): boolean {
  if (held.has(hostId) && !permitted(hostId)) return false;
  const id = register(hostId, label);
  const scope: StepScope = {
    parent: undefined,
    claims: new Map([[hostId, id]]),
    through: new Set(),
    closed: false,
  };
  void scopes
    .run(scope, work)
    .catch(() => {})
    .finally(() => {
      scope.closed = true;
      unregister(hostId, id);
    });
  return true;
}

/** Runs the update's own requests through its hold. */
export function runThroughHostHold<T>(hostId: string, work: () => Promise<T>): Promise<T> {
  return scopes.run(
    { parent: undefined, claims: new Map(), through: new Set([hostId]), closed: false },
    work,
  );
}

function describeRequest(method: string, path: string): string {
  const route = path.split("?")[0]!;
  const known: Array<[RegExp, string]> = [
    [/^\/internal\/git-worktree(\/resume|\/checkout)?$/, "creating a worktree"],
    [/^\/internal\/git-worktree\//, "changing a worktree"],
    [/^\/internal\/git-push/, "pushing"],
    [/^\/internal\/git-rebase/, "rebasing"],
    [/^\/internal\/git-clone$/, "cloning"],
    [/^\/internal\/sessions$/, "starting a session"],
    [/^\/internal\/sessions\/[^/]+\/terminate$/, "stopping a session"],
    [/^\/internal\/run-setup$/, "running a setup recipe"],
  ];
  return known.find(([re]) => re.test(route))?.[1] ?? `${method} ${route}`;
}

/** The one place a request to a host is counted (remote-host-client-core.ts).
 * A changing request to a held host is refused without being sent. */
export async function trackHostRequest<T>(
  hostId: string,
  method: string,
  path: string,
  body: unknown,
  send: () => Promise<T>,
): Promise<T> {
  const text = typeof body === "string" || Buffer.isBuffer(body) ? body : undefined;
  if (isIdempotentRequest(method, path, text) || RISK_FREE_REQUEST_PATHS.test(path)) return send();
  if (permitted(hostId)) return send();
  const name = held.get(hostId);
  if (name !== undefined) throw new HostHeldError(hostId, name);
  const id = register(hostId, describeRequest(method, path));
  try {
    return await send();
  } finally {
    unregister(hostId, id);
  }
}

export function resetHostHoldsForTests(): void {
  held.clear();
  running.clear();
  deferred.clear();
}
