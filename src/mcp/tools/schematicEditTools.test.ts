import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createMcpServer } from "../server.js";
import type { EditorClient } from "../../editor/EditorClient.js";
import { createDisconnectedStatus } from "../../protocol/messages.js";
import { BridgeTimeoutError } from "../../bridge/errors.js";

const EDIT_ID = "00000000-0000-4000-8000-000000000001";
const clients: Client[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

type Call = { method: string; params: any };

async function connect(respond: (call: Call) => unknown = () => ({ status: "applied" })) {
  const calls: Call[] = [];
  const editor: EditorClient = {
    endpoint: "ws://editor-test:1234",
    getStatus: () => createDisconnectedStatus(),
    async call(method, params) {
      const call = { method, params };
      calls.push(call);
      return respond(call);
    }
  };
  const client = new Client({ name: "batch-edit-test", version: "0.0.0" });
  clients.push(client);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([createMcpServer(editor).connect(serverTransport), client.connect(clientTransport)]);
  return { client, calls };
}

const operations = [{ type: "placeComponent", ref: "R1", lcsc: "C25804", x: 100, y: 200 }];

describe("batch edit tools", () => {
  it("forwards a validated batch to the extension", async () => {
    const { client, calls } = await connect(() => ({ editId: EDIT_ID }));
    const result = await client.callTool({
      name: "easyeda_prepare_schematic_edit",
      arguments: { projectUuid: "project-0001", operations }
    });

    expect(result.isError).toBeFalsy();
    expect(calls).toEqual([{ method: "prepareSchematicEdit", params: { projectUuid: "project-0001", operations } }]);
  });

  it("loads operations from a JSON file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "easyeda-batch-"));
    dirs.push(dir);
    const file = join(dir, "ops.json");
    writeFileSync(file, JSON.stringify(operations));
    const { client, calls } = await connect(() => ({ editId: EDIT_ID }));

    await client.callTool({
      name: "easyeda_prepare_schematic_edit",
      arguments: { projectUuid: "project-0001", operationsFile: file }
    });

    expect(calls[0]?.params.operations).toEqual(operations);
  });

  it("refuses both or neither of operations and operationsFile without calling the extension", async () => {
    const { client, calls } = await connect();
    const neither = await client.callTool({
      name: "easyeda_prepare_schematic_edit",
      arguments: { projectUuid: "project-0001" }
    });
    const both = await client.callTool({
      name: "easyeda_prepare_schematic_edit",
      arguments: { projectUuid: "project-0001", operations, operationsFile: "C:/ops.json" }
    });

    expect(neither.isError).toBe(true);
    expect(both.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("blocks editSchematic without the exact confirmation", async () => {
    const { client, calls } = await connect();
    const result = await client.callTool({
      name: "easyeda_confirmed_action",
      arguments: { action: "editSchematic", params: { editId: EDIT_ID }, confirmation: "I confirm" }
    });

    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("applies editSchematic with the exact confirmation and treats a running background job as success", async () => {
    const { client, calls } = await connect(() => ({ status: "running" }));
    const result = await client.callTool({
      name: "easyeda_confirmed_action",
      arguments: {
        action: "editSchematic",
        params: { editId: EDIT_ID },
        confirmation: `CONFIRM editSchematic ${EDIT_ID}`
      }
    });

    expect(result.isError).toBeFalsy();
    expect(calls[0]?.method).toBe("confirmedAction");
  });

  it("flags a partial edit as an error", async () => {
    const { client } = await connect(() => ({ status: "partial" }));
    const result = await client.callTool({
      name: "easyeda_confirmed_action",
      arguments: {
        action: "editSchematic",
        params: { editId: EDIT_ID },
        confirmation: `CONFIRM editSchematic ${EDIT_ID}`
      }
    });

    expect(result.isError).toBe(true);
  });

  it("reports an unknown outcome instead of a retryable error when the call times out", async () => {
    const { client } = await connect(() => {
      throw new BridgeTimeoutError("confirmedAction", 60_000);
    });
    const result = await client.callTool({
      name: "easyeda_confirmed_action",
      arguments: {
        action: "editSchematic",
        params: { editId: EDIT_ID },
        confirmation: `CONFIRM editSchematic ${EDIT_ID}`
      }
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: "schematic_edit_outcome_unknown",
      editId: EDIT_ID,
      retryable: false
    });
  });
});
