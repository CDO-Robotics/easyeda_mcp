import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import * as z from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/server";
import type { EditorClient } from "../../editor/EditorClient.js";
import {
  SchematicEditInputSchema,
  SchematicEditQuerySchema,
  SchematicOperationSchema
} from "../../schematic/editContracts.js";
import { ok, fail } from "../toolResult.js";
import { DefaultTimeoutSchema, registerReadTool } from "./common.js";

/** Reads a JSON file given by absolute path, so large operation lists need not be sent inline. */
export function loadJsonFile(path: unknown, what: string): unknown {
  if (typeof path !== "string" || !path.toLowerCase().endsWith(".json")) {
    throw new Error(`${what} must be an absolute path to a .json file`);
  }
  if (!isAbsolute(path)) throw new Error(`${what} must be absolute: ${path}`);
  return JSON.parse(readFileSync(path, "utf-8"));
}

/** Resolves operations from either the inline list or operationsFile; exactly one must be given. */
export function resolveSchematicOperations(params: {
  operations?: unknown;
  operationsFile?: string;
}): z.infer<typeof SchematicOperationSchema>[] {
  if (params.operationsFile !== undefined) {
    if (params.operations !== undefined) throw new Error("Give operations or operationsFile, not both");
    return z
      .array(SchematicOperationSchema)
      .min(1)
      .max(300)
      .parse(loadJsonFile(params.operationsFile, "operationsFile"));
  }
  if (params.operations === undefined) throw new Error("operations or operationsFile is required");
  return params.operations as z.infer<typeof SchematicOperationSchema>[];
}

export function registerSchematicEditTools(server: McpServer, bridge: EditorClient): void {
  server.registerTool(
    "easyeda_prepare_schematic_edit",
    {
      title: "Prepare a batch schematic/PCB edit",
      description:
        "Validates a batch of up to 300 operations against the active document WITHOUT writing. " +
        "Schematic (editor units, 10 mil): placeComponent by LCSC number, wire, netLabel, netFlag, netPort, pinLabel, " +
        "modifyComponent, replaceComponent, removePinStub, deleteCreated, createPage. " +
        "PCB (mm): setCopperLayers, boardOutline, removeBoardOutline, moveComponent, mountingHole, removeMountingHoles, " +
        "pour, removePours, movePours, region, removeRegions, track, via, removeTracks, removeVias, removeArcs, " +
        "removeNetCopper, maskFill, removeMaskFills, silkText, removeSilkText, rebuildPours, autoRoute, runDrc, saveDocument. " +
        "Refused unless projectUuid equals the active project. Show the preview to the human, then apply with " +
        "easyeda_confirmed_action action=editSchematic, params {editId}, confirmation 'CONFIRM editSchematic <editId>'. " +
        "Operations run in order with no rollback; created primitive IDs are returned so deleteCreated can undo them.",
      inputSchema: {
        projectUuid: SchematicEditInputSchema.projectUuid,
        operations: SchematicEditInputSchema.operations.optional(),
        operationsFile: z
          .string()
          .min(1)
          .optional()
          .describe("Absolute path to a .json array of operations (instead of inline operations)"),
        timeoutMs: z.number().int().positive().max(120_000).default(60_000)
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async ({ projectUuid, operations, operationsFile, timeoutMs }) => {
      try {
        const resolved = resolveSchematicOperations({ operations, operationsFile });
        const result = await bridge.call("prepareSchematicEdit", { projectUuid, operations: resolved }, timeoutMs);
        return ok("Prepared a batch edit without writing.", { result });
      } catch (error) {
        return fail(error);
      }
    }
  );

  registerReadTool(server, bridge, {
    name: "easyeda_get_schematic_edit_result",
    title: "Query a batch schematic/PCB edit",
    description:
      "Returns the status, per-operation results and created primitive IDs of a retained batch edit (including background jobs such as autoRoute, rebuildPours and runDrc). Never re-apply an edit whose outcome is uncertain; inspect the document instead.",
    method: "getSchematicEditResult",
    inputSchema: {
      ...SchematicEditQuerySchema.shape,
      full: z
        .boolean()
        .default(false)
        .describe("Return every operation, per-op detail and created IDs instead of the compact summary"),
      timeoutMs: DefaultTimeoutSchema
    },
    summary: "Read retained batch edit result."
  });
}
