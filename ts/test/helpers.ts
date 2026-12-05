import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DataEngine, Workspace, createServer, type EngineOptions } from "../src/index.js";

export const SALES_CSV = `order_id,region,product,amount,order_date,status
1,North,Widget,100.5,2024-01-05,completed
2,South,Gadget,250,2024-01-06,completed
3,North,Widget,75,2024-02-01,pending
4, East ,Gizmo,300,2024-02-15,completed
5,N/A,Widget,,2024-03-01,cancelled
5,N/A,Widget,,2024-03-01,cancelled
6,South,Gadget,125,2024-03-10,completed
`;

export const CUSTOMERS_JSON = JSON.stringify([
  { id: 1, name: "Ada", tier: "gold" },
  { id: 2, name: "Grace", tier: "silver" },
  { id: 3, name: "Linus", tier: "gold" },
]);

export interface Harness {
  dir: string;
  engine: DataEngine;
  client: Client;
  call(name: string, args?: Record<string, unknown>): Promise<any>;
  callError(name: string, args?: Record<string, unknown>): Promise<string>;
  close(): Promise<void>;
}

/** A temp workspace with fixtures, an engine, and an MCP client connected in memory. */
export async function setup(options: EngineOptions = {}): Promise<Harness> {
  const outer = await mkdtemp(path.join(os.tmpdir(), "eyd-test-"));
  const dir = path.join(outer, "workspace");
  await mkdir(dir);
  await writeFile(path.join(dir, "sales.csv"), SALES_CSV);
  await writeFile(path.join(dir, "customers.json"), CUSTOMERS_JSON);
  await writeFile(path.join(outer, "secret.csv"), "token\nhunter2\n");

  const workspace = await Workspace.open(dir);
  // query SQL resolves relative paths against the cwd; remember it so close() can leave the folder
  // (Windows can't delete the current directory).
  const previousCwd = process.cwd();
  process.chdir(workspace.root);
  const engine = await DataEngine.create(workspace, options);
  const server = createServer(engine);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientTransport);

  const raw = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });

  return {
    dir: workspace.root,
    engine,
    client,
    async call(name, args) {
      const result = await raw(name, args);
      const text = (result.content as { text: string }[])[0]!.text;
      if (result.isError) throw new Error(`${name} failed: ${text}`);
      return JSON.parse(text);
    },
    async callError(name, args) {
      const result = await raw(name, args);
      const text = (result.content as { text: string }[])[0]!.text;
      if (!result.isError) throw new Error(`${name} unexpectedly succeeded: ${text}`);
      return text;
    },
    async close() {
      await client.close();
      await engine.close();
      process.chdir(previousCwd);
      await rm(outer, { recursive: true, force: true });
    },
  };
}
