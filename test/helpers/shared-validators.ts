import { createRequire } from "node:module";

// Issue #4275 — every app compiles every route's validation schema again with
// Ajv, which was about half of an app's start. This setup file
// (vitest.config.ts) swaps `@fastify/ajv-compiler` in Node's require cache, so
// the apps of one test file share the compiled validators. Fastify requires the
// module when an app is created, so this must run before the first one is.

type Compile = (def: { schema: unknown; httpPart?: string }) => unknown;
type Factory = (externalSchemas?: unknown, options?: unknown) => Compile;
type Selector = ((...args: unknown[]) => Factory) & Record<string | symbol, unknown>;

const ORIGINAL = Symbol.for("mullion.test.shared-validators.original");

// Ajv registers these names on the instance that compiles the schema, and
// answers a later `$id` from that registry without reading the new schema. A
// schema that holds one is compiled by its own app's Ajv instead.
const REGISTERED_KEYWORDS = new Set(["$id", "$anchor", "$dynamicAnchor"]);

/** True if JSON.stringify writes all of `value`, so it can stand for it in a key. */
function survivesJson(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (Array.isArray(value)) {
    // A hole reads as undefined; an extra own key is one JSON leaves out.
    return Object.keys(value).length === value.length && Array.from(value).every(survivesJson);
  }
  const proto: unknown = Object.getPrototypeOf(value);
  // A plain object from another realm has that realm's Object.prototype.
  if (proto !== null && Object.getPrototypeOf(proto) !== null) return false;
  if (Object.getOwnPropertySymbols(value).length > 0) return false;
  return Object.values(value).every(survivesJson);
}

function holdsRegisteredKeyword(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(
    ([key, child]) => REGISTERED_KEYWORDS.has(key) || holdsRegisteredKeyword(child),
  );
}

function share(real: Selector): Selector {
  // Outside the selector: each app calls it for itself, and they share these.
  const compilers = new Map<string, Compile>();

  const selector = (...factoryArgs: unknown[]): Factory => {
    const factory = real(...factoryArgs);
    // `jtdSerializer` makes the same export build serializers instead.
    if ((factoryArgs[0] as { jtdSerializer?: boolean } | undefined)?.jtdSerializer) return factory;

    return (externalSchemas, options) => {
      // Built on first use: a fully cached app never needs one.
      let own: Compile | undefined;
      const ownCompile: Compile = (def) => (own ??= factory(externalSchemas, options))(def);

      const parts = [factoryArgs, externalSchemas ?? null, options ?? null];
      // `code` makes the real module tag its compiler with AjvReference, for
      // standalone builds; a wrapper around it would lose the tag.
      const code = (options as { customOptions?: { code?: unknown } } | undefined)?.customOptions
        ?.code;
      if (code !== undefined || !survivesJson(parts)) return factory(externalSchemas, options);
      const compilerKey = JSON.stringify(parts);

      let shared = compilers.get(compilerKey);
      if (!shared) {
        const compile = factory(externalSchemas, options);
        const validators = new Map<string, unknown>();
        shared = (def) => {
          const key = JSON.stringify([def.schema, def.httpPart ?? null]);
          let validate = validators.get(key) as { errors?: unknown } | undefined;
          if (!validate) {
            // A copy: Ajv caches by object identity, so a schema object changed
            // between two apps would otherwise get its old validator back.
            const schema: unknown = JSON.parse(JSON.stringify(def.schema));
            validate = compile({ ...def, schema }) as { errors?: unknown };
            validators.set(key, validate);
          }
          // The last app's failed request must not show on this app's copy.
          validate.errors = null;
          return validate;
        };
        compilers.set(compilerKey, shared);
      }

      const sharedCompile = shared;
      return (def) =>
        survivesJson(def.schema) && !holdsRegisteredKeyword(def.schema)
          ? sharedCompile(def)
          : ownCompile(def);
    };
  };

  return Object.assign(selector as Selector, real, {
    default: selector,
    AjvCompiler: selector,
    [ORIGINAL]: real,
  });
}

/**
 * Installs the shared compiler, with empty caches. Throws, rather than leaving
 * the apps on the slow path, when Fastify no longer loads it the way this
 * expects. `from` is where Fastify is resolved from.
 */
export function installSharedValidators(from: string = import.meta.url): void {
  try {
    const fastifyRequire = createRequire(createRequire(from).resolve("fastify"));
    const path = fastifyRequire.resolve("@fastify/ajv-compiler");
    const current = fastifyRequire(path) as Selector;
    const real = (current[ORIGINAL] as Selector | undefined) ?? current;
    const shared = share(real);

    let used = false;
    const probe = Object.assign((...args: unknown[]) => {
      used = true;
      return shared(...args);
    }, shared);
    const entry = fastifyRequire.cache[path]!;
    entry.exports = probe;
    const controller = fastifyRequire("./lib/schema-controller.js") as {
      buildSchemaController: () => unknown;
    };
    controller.buildSchemaController();
    entry.exports = shared;
    if (!used) throw new Error("Fastify did not use the replaced module");
  } catch (cause) {
    throw new Error(
      "test/helpers/shared-validators.ts could not replace @fastify/ajv-compiler. " +
        "Check how node_modules/fastify/lib/schema-controller.js loads it (changed by a Fastify update?).",
      { cause },
    );
  }
}

installSharedValidators();
