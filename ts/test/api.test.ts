import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setup, type Harness } from "./helpers.js";

let h: Harness;
let api: Server;
let base: string;
const seenAuth: (string | undefined)[] = [];

beforeAll(async () => {
  h = await setup();
  api = createServer((req, res) => {
    seenAuth.push(req.headers.authorization);
    if (req.url?.startsWith("/orders")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: { items: [{ id: 1, total: 10 }, { id: 2, total: 32.5 }] } }));
    } else if (req.url === "/text") {
      res.end("plain text body");
    } else {
      res.statusCode = 404;
      res.end("not here");
    }
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => api.close(resolve));
  await h.close();
});

describe("fetch_api_data", () => {
  it("extracts records and loads them into a table", async () => {
    process.env.TEST_API_TOKEN = "s3cret";
    const result = await h.call("fetch_api_data", {
      url: `${base}/orders`,
      query: { page: 1 },
      records_path: "data.items",
      auth: { type: "bearer", token_env: "TEST_API_TOKEN" },
      save_as: "orders",
    });
    expect(result).toMatchObject({ status: 200, saved_as: "orders", row_count: 2 });
    expect(seenAuth.at(-1)).toBe("Bearer s3cret");

    const total = await h.call("query", { sql: "SELECT sum(total) AS t FROM orders" });
    expect(total.rows[0].t).toBe(42.5);
  });

  it("returns a preview without save_as", async () => {
    const result = await h.call("fetch_api_data", { url: `${base}/orders`, records_path: "data.items", limit: 1 });
    expect(result).toMatchObject({ record_count: 2, truncated: true, records: [{ id: 1, total: 10 }] });
  });

  it("reports HTTP errors, missing secrets, bad paths and non-JSON bodies", async () => {
    expect(await h.callError("fetch_api_data", { url: `${base}/missing` })).toMatch(/HTTP 404/);
    expect(
      await h.callError("fetch_api_data", { url: `${base}/orders`, auth: { type: "bearer", token_env: "NOT_SET_ANYWHERE" } }),
    ).toMatch(/NOT_SET_ANYWHERE is not set/);
    expect(await h.callError("fetch_api_data", { url: `${base}/orders`, records_path: "data.nope" })).toMatch(/not found/);
    const text = await h.call("fetch_api_data", { url: `${base}/text` });
    expect(text.text).toBe("plain text body");
  });
});
