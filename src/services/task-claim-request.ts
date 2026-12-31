// "A task just became startable": asks for the start sweep now rather than at the
// next poll. An indirection because task-dispatch.ts imports the modules that ask.
import type { FastifyInstance } from "fastify";

let handler: (app: FastifyInstance) => void = () => {};

export function onStartRequest(listener: (app: FastifyInstance) => void): void {
  handler = listener;
}

export function requestStart(app: FastifyInstance): void {
  handler(app);
}
