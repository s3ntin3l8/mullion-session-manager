import { pathToFileURL } from "node:url";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { installSharedValidators } from "./shared-validators.js";

// The helper is installed by vitest.config.ts's setupFiles, as for every suite.

const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

/** An app with one POST route; `seen` collects the validator each request ran. */
async function appWith(body: object, customOptions: { coerceTypes?: boolean } = {}) {
  const app = Fastify({ ajv: { customOptions } });
  apps.push(app);
  const seen: unknown[] = [];
  app.post("/thing", { schema: { body } }, async (request) => {
    seen.push(request.getValidationFunction("body"));
    return "ok";
  });
  await app.ready();
  const post = (payload: object) => app.inject({ method: "POST", url: "/thing", payload });
  return { post, seen };
}

const bodyWith = (field: string) => ({
  type: "object",
  required: [field],
  properties: { [field]: { type: "integer" } },
});

describe("shared validators", () => {
  it("compiles one validator for two apps with the same schema", async () => {
    const first = await appWith(bodyWith("a"));
    const second = await appWith(bodyWith("a"));

    await first.post({ a: 1 });
    await second.post({ a: 1 });
    expect(second.seen[0]).toBe(first.seen[0]);

    const errors = [await first.post({}), await second.post({})].map((res) => res.json());
    expect(errors[0]).toMatchObject({ statusCode: 400, code: "FST_ERR_VALIDATION" });
    expect(errors[1]).toEqual(errors[0]);
  });

  it("gives two schemas on the same URL a validator each", async () => {
    const first = await appWith(bodyWith("a"));
    const second = await appWith(bodyWith("b"));

    expect((await first.post({ a: 1 })).statusCode).toBe(200);
    expect((await second.post({ b: 1 })).statusCode).toBe(200);
    expect((await second.post({ a: 1 })).statusCode).toBe(400);
    expect(second.seen[0]).not.toBe(first.seen[0]);
  });

  it("leaves no error from one app's invalid request in another", async () => {
    const first = await appWith(bodyWith("a"));
    await first.post({ a: 1 });
    const validate = first.seen[0] as { errors: unknown };
    expect((await first.post({})).statusCode).toBe(400);
    expect(validate.errors).not.toBeNull();

    const second = await appWith(bodyWith("a"));
    expect(validate.errors).toBeNull();
    expect((await second.post({ a: 1 })).statusCode).toBe(200);
  });

  it("gives two sets of Ajv options a validator each", async () => {
    const withDefaults = await appWith(bodyWith("a"));
    const strictTypes = await appWith(bodyWith("a"), { coerceTypes: false });

    expect((await withDefaults.post({ a: "1" })).statusCode).toBe(200);
    expect((await strictTypes.post({ a: "1" })).statusCode).toBe(400);
    expect(strictTypes.seen[0]).not.toBe(withDefaults.seen[0]);
  });

  it("does not share a schema that holds something JSON drops", async () => {
    const withRegExp = () => ({ ...bodyWith("a"), "x-note": /a/ });
    const app = () => {
      const instance = Fastify({ ajv: { customOptions: { strict: false } } });
      apps.push(instance);
      let validate: unknown;
      instance.post("/thing", { schema: { body: withRegExp() } }, async (request) => {
        validate = request.getValidationFunction("body");
        return "ok";
      });
      return async () => {
        await instance.inject({ method: "POST", url: "/thing", payload: { a: 1 } });
        return validate;
      };
    };

    const first = await app()();
    expect(first).toBeTypeOf("function");
    expect(await app()()).not.toBe(first);
  });

  it("gives two schemas with the same $id a validator each", async () => {
    const named = (field: string) => ({ $id: "thing", ...bodyWith(field) });
    const first = await appWith(named("a"));
    const second = await appWith(named("b"));

    expect((await first.post({ a: 1 })).statusCode).toBe(200);
    expect((await second.post({ b: 1 })).statusCode).toBe(200);
  });

  it("fails with a clear message when the module cannot be found", () => {
    const nowhere = pathToFileURL(path.join(os.tmpdir(), "no-such-project", "x.js")).href;
    expect(() => installSharedValidators(nowhere)).toThrow(/could not replace @fastify\/ajv/);
  });
});
