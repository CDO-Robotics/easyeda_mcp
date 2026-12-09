import * as z from "zod/v4";
import {
  SchematicEditInputSchema,
  SchematicEditQuerySchema,
  schematicConfirmation,
  PCB_OPERATION_TYPES,
  mmToMil,
  type SchematicOperation
} from "../../src/schematic/editContracts.js";

type Api = Record<string, any>;
type Target = { documentId: string; projectId: string; tabId: string; docType: "schematic" | "pcb" };
type CreatedKind =
  | "component"
  | "wire"
  | "attribute"
  | "pcbPolyline"
  | "pcbPad"
  | "pcbPour"
  | "pcbRegion"
  | "pcbLine"
  | "pcbVia"
  | "pcbFill"
  | "pcbString";
type OpResult = {
  index: number;
  type: string;
  ok: boolean;
  created?: Array<{ primitiveId: string; kind: CreatedKind }>;
  detail?: unknown;
  error?: string;
};
type Edit = {
  editId: string;
  confirmation: string;
  target: Target;
  operations: SchematicOperation[];
  resolved: unknown[];
  status: "prepared" | "running" | "applied" | "partial" | "failed" | "expired";
  generation: number;
  expiresAt: string;
  results: OpResult[];
  error?: string;
};

const InputSchema = z.strictObject(SchematicEditInputSchema);
const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code });
};
const plain = (value: unknown): any =>
  JSON.parse(JSON.stringify(value ?? null, (_k, v) => (typeof v === "function" ? undefined : v)));
const idOf = (value: unknown): string | undefined => {
  const v = plain(value);
  const id = v?.primitiveId ?? v?.id ?? v?.uuid;
  return typeof id === "string" && id ? id : undefined;
};

/**
 * Prepared, human-confirmed schematic edits. Operations run in order, there is no rollback, and a failed edit is never
 * replayed automatically. Created primitive IDs are returned so a follow-up deleteCreated edit can undo them.
 */
export class SchematicEdits {
  private edits = new Map<string, Edit>();
  private created = new Map<string, CreatedKind>();
  private pending = new Set<string>();
  private generation = 0;
  private busy = false;
  private job: string | undefined;
  constructor(
    private api: () => Api,
    private uuid = () => globalThis.crypto.randomUUID(),
    private callTimeoutMs = 15_000
  ) {}

  connectionChanged(): void {
    this.generation++;
  }

  private async target(): Promise<Target> {
    const info = await this.api().dmt_SelectControl?.getCurrentDocumentInfo?.();
    const kind = info?.documentType ?? info?.doctype ?? info?.type;
    const docType = [1, "sch", "schematic"].includes(kind)
      ? "schematic"
      : [3, "pcb"].includes(kind)
        ? "pcb"
        : undefined;
    if (!docType) fail("wrong_document", "Open a schematic page or a PCB before editing");
    const documentId = info?.uuid ?? info?.documentUuid;
    const projectId = info?.parentProjectUuid ?? info?.projectUuid;
    const tabId = info?.tabId;
    if (![documentId, projectId, tabId].every((v) => typeof v === "string" && v.length))
      fail("missing_document_identity", "Schematic project, page and tab IDs are required");
    return { documentId, projectId, tabId, docType: docType! };
  }

  /** Starts a long EasyEDA call as a background job; the op returns at once and the edit result is updated when it settles. */
  private background(
    index: number,
    type: string,
    label: string,
    work: () => Promise<unknown>,
    timeoutMs: number
  ): OpResult {
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`${label} did not finish within ${timeoutMs / 1000} s (EasyEDA may still be working)`)),
        timeoutMs
      );
      work().then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e) => {
          clearTimeout(timer);
          reject(e);
        }
      );
    });
    return { index, type, ok: true, detail: { job: "running", label, startedAt: new Date().toISOString(), promise } };
  }

  private method(objectName: string, methodName: string): (...args: any[]) => Promise<any> {
    const owner = this.api()[objectName];
    if (typeof owner?.[methodName] !== "function")
      fail("api_unavailable", `eda.${objectName}.${methodName} is unavailable`);
    // Beta APIs can leave a promise pending forever (seen with createNetLabel on 3.2.209); never let that wedge the edit lock.
    return (...args) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(
              Object.assign(
                new Error(`eda.${objectName}.${methodName} did not return within ${this.callTimeoutMs} ms`),
                { code: "api_timeout" }
              )
            ),
          this.callTimeoutMs
        );
        Promise.resolve()
          .then(() => owner[methodName](...args))
          .then(
            (value) => {
              clearTimeout(timer);
              resolve(value);
            },
            (error) => {
              clearTimeout(timer);
              reject(error);
            }
          );
      });
  }

  private async resolveDevice(
    op: Extract<SchematicOperation, { type: "placeComponent" }>
  ): Promise<Record<string, unknown>> {
    if (op.device) return { libraryUuid: op.device.libraryUuid, uuid: op.device.uuid };
    const matches =
      plain(await this.method("lib_Device", "getByLcscIds")(op.lcsc!.toUpperCase(), undefined, true)) ?? [];
    const list = Array.isArray(matches) ? matches : [matches];
    if (list.length === 0) fail("device_not_found", `No library device for ${op.lcsc}`);
    const exact = list.filter((d: any) => String(d?.supplierId ?? "").toUpperCase() === op.lcsc!.toUpperCase());
    const chosen = (exact.length ? exact : list)[0];
    if (!chosen?.libraryUuid || !chosen?.uuid)
      fail("device_not_found", `Library result for ${op.lcsc} has no libraryUuid/uuid`);
    return chosen;
  }

  async prepare(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.busy) fail("edit_busy", "A schematic edit is in progress");
    if (this.job) fail("job_running", `Background job ${this.job} is still running; poll its edit result first`);
    this.busy = true;
    try {
      const { projectUuid, operations } = InputSchema.parse(input);
      const target = await this.target();
      if (target.projectId !== projectUuid)
        fail("project_mismatch", `Active project is ${target.projectId}, not ${projectUuid}; nothing prepared`);
      const refs = new Set<string>();
      const resolved: unknown[] = [];
      for (const [index, op] of operations.entries()) {
        const needs = (PCB_OPERATION_TYPES as readonly string[]).includes(op.type) ? "pcb" : "schematic";
        if (needs !== target.docType)
          fail(
            "wrong_document",
            `Operation ${index} (${op.type}) needs an open ${needs}; the active document is a ${target.docType}`
          );
        if (op.type === "placeComponent") {
          if (refs.has(op.ref)) fail("duplicate_ref", `ref ${op.ref} used twice`);
          refs.add(op.ref);
          const d: any = await this.resolveDevice(op);
          resolved.push({
            index,
            type: op.type,
            ref: op.ref,
            device: {
              libraryUuid: d.libraryUuid,
              uuid: d.uuid,
              name: d.name,
              manufacturerId: d.manufacturerId,
              supplierId: d.supplierId,
              footprintName: d.footprintName
            }
          });
        } else if (op.type === "replaceComponent") {
          const d: any = await this.resolveDevice({
            type: "placeComponent",
            ref: op.component,
            lcsc: op.lcsc,
            x: 0,
            y: 0
          } as any);
          resolved.push({
            index,
            type: op.type,
            ref: op.component,
            device: {
              libraryUuid: d.libraryUuid,
              uuid: d.uuid,
              name: d.name,
              manufacturerId: d.manufacturerId,
              supplierId: d.supplierId,
              footprintName: d.footprintName
            }
          });
        } else if (op.type === "deleteCreated") {
          const unknown = op.primitiveIds.filter((id) => !this.created.has(id));
          if (unknown.length)
            fail(
              "delete_not_allowed",
              `Only primitives created by this tool can be deleted; refused: ${unknown.join(", ")}`
            );
          resolved.push({ index, type: op.type, count: op.primitiveIds.length });
        } else {
          resolved.push({ index, type: op.type });
        }
      }
      if (this.edits.size >= 200) fail("edit_capacity", "200 schematic edits retained; reload the extension");
      const editId = this.uuid();
      const edit: Edit = {
        editId,
        confirmation: schematicConfirmation(editId),
        target,
        operations,
        resolved,
        status: "prepared",
        generation: this.generation,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        results: []
      };
      this.edits.set(editId, edit);
      return this.public(edit);
    } finally {
      this.busy = false;
    }
  }

  private public(edit: Edit, full = false): Record<string, unknown> {
    const { generation: _g, ...data } = edit;
    const status = edit.status === "prepared" && Date.now() > Date.parse(edit.expiresAt) ? "expired" : edit.status;
    const createdIds = edit.results.flatMap((r) => r.created ?? []);
    if (full) return plain({ ...data, status, createdIds, documentSaved: false, betaApi: true });
    // Compact view: enough to review and confirm without echoing every operation back.
    const counts: Record<string, number> = {};
    for (const op of edit.operations) counts[op.type] = (counts[op.type] ?? 0) + 1;
    const devices: Record<string, string> = {};
    for (const r of edit.resolved as any[])
      if (r?.device) devices[r.ref] = `${r.device.supplierId} ${r.device.manufacturerId} (${r.device.footprintName})`;
    return plain({
      editId: edit.editId,
      confirmation: edit.confirmation,
      status,
      target: edit.target,
      expiresAt: edit.expiresAt,
      operationCounts: counts,
      devices: Object.keys(devices).length ? devices : undefined,
      okCount: edit.results.filter((r) => r.ok).length,
      failures: edit.results
        .filter((r) => !r.ok)
        .map((r) => ({
          index: r.index,
          type: r.type,
          op: edit.operations[r.index],
          error: r.error,
          created: r.created
        })),
      createdCount: createdIds.length,
      error: edit.error,
      documentSaved: false,
      betaApi: true
    });
  }

  result(input: unknown): Record<string, unknown> {
    const { full, ...query } = (input ?? {}) as Record<string, unknown>;
    const { editId } = SchematicEditQuerySchema.parse(query);
    const edit =
      this.edits.get(editId) ?? fail("edit_not_found", "Schematic edit not retained in this extension instance");
    return this.public(edit, full === true);
  }

  async apply(input: unknown, confirmation: unknown): Promise<Record<string, unknown>> {
    const { editId } = SchematicEditQuerySchema.parse(input);
    const edit =
      this.edits.get(editId) ?? fail("edit_not_found", "Schematic edit not retained in this extension instance");
    if (confirmation !== edit.confirmation)
      fail("confirmation_required", "Use the exact edit confirmation after human approval of the preview");
    if (edit.status !== "prepared")
      fail("edit_already_started", "A schematic edit cannot be repeated; query its result");
    if (Date.now() > Date.parse(edit.expiresAt)) fail("edit_expired", "Prepare a new edit");
    if (this.busy) fail("edit_busy", "A schematic edit is in progress");
    if (this.job) fail("job_running", `Background job ${this.job} is still running; poll its edit result first`);
    this.busy = true;
    edit.status = "running";
    const refs = new Map<string, string>();
    try {
      const now = await this.target();
      if (edit.generation !== this.generation || JSON.stringify(now) !== JSON.stringify(edit.target))
        fail("stale_edit", "Active schematic or connection changed since preview; nothing was dispatched");
      for (const [index, op] of edit.operations.entries()) {
        try {
          if (JSON.stringify(await this.target()) !== JSON.stringify(edit.target))
            fail("document_changed", "Active schematic changed during the edit");
          edit.results.push(await this.run(index, op, edit.resolved[index], refs));
        } catch (error) {
          const created = [...this.pending].map((primitiveId) => ({
            primitiveId,
            kind: this.created.get(primitiveId)!
          }));
          edit.results.push({
            index,
            type: op.type,
            ok: false,
            created,
            error: error instanceof Error ? error.message : String(error)
          });
          break;
        } finally {
          this.pending.clear();
        }
      }
      const okCount = edit.results.filter((r) => r.ok).length;
      edit.status = okCount === edit.operations.length ? "applied" : okCount === 0 ? "failed" : "partial";
      // A background job (autoRoute, rebuildPours, runDrc) keeps the edit "running" until it settles.
      const bg = edit.results.find((r) => (r.detail as any)?.job === "running");
      if (bg && edit.status === "applied") {
        edit.status = "running";
        this.job = edit.editId;
        const d = bg.detail as any;
        (d.promise as Promise<unknown>)
          .then(
            (value) => {
              d.job = "done";
              d.result = value;
              edit.status = "applied";
            },
            (error) => {
              d.job = "error";
              bg.ok = false;
              bg.error = error instanceof Error ? error.message : String(error);
              edit.status = "partial";
            }
          )
          .finally(() => {
            d.finishedAt = new Date().toISOString();
            delete d.promise;
            this.job = undefined;
          });
      }
    } catch (error) {
      edit.status = "failed";
      edit.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = false;
    }
    return this.public(edit);
  }

  private track(value: unknown, kind: CreatedKind): Array<{ primitiveId: string; kind: CreatedKind }> {
    const id = idOf(value);
    if (!id) fail("create_unverified", "EasyEDA returned no primitive; outcome uncertain");
    this.created.set(id!, kind);
    this.pending.add(id!);
    return [{ primitiveId: id!, kind }];
  }

  private async componentId(name: string, refs: Map<string, string>): Promise<string> {
    if (refs.has(name)) return refs.get(name)!;
    const all = plain(await this.method("sch_PrimitiveComponent", "getAll")()) ?? [];
    const hits = (Array.isArray(all) ? all : []).filter((c: any) => c?.designator === name);
    if (hits.length !== 1) fail("component_not_found", `${hits.length} components with designator ${name}`);
    return idOf(hits[0])!;
  }

  private async run(
    index: number,
    op: SchematicOperation,
    resolved: any,
    refs: Map<string, string>
  ): Promise<OpResult> {
    switch (op.type) {
      case "placeComponent": {
        const comp = await this.method("sch_PrimitiveComponent", "create")(
          resolved.device,
          op.x,
          op.y,
          op.subPart,
          op.rotation ?? 0,
          op.mirror ?? false,
          true,
          true
        );
        const created = this.track(comp, "component");
        refs.set(op.ref, created[0].primitiveId);
        if (op.designator)
          await this.method("sch_PrimitiveComponent", "modify")(created[0].primitiveId, { designator: op.designator });
        const back = plain(await this.method("sch_PrimitiveComponent", "get")(created[0].primitiveId));
        return {
          index,
          type: op.type,
          ok: true,
          created,
          detail: { ref: op.ref, designator: back?.designator, x: back?.x, y: back?.y, supplierId: back?.supplierId }
        };
      }
      case "wire": {
        const wire = await this.method("sch_PrimitiveWire", "create")(op.points, op.net);
        return { index, type: op.type, ok: true, created: this.track(wire, "wire") };
      }
      case "netLabel": {
        const label = await this.method("sch_PrimitiveAttribute", "createNetLabel")(op.x, op.y, op.net);
        return { index, type: op.type, ok: true, created: this.track(label, "attribute") };
      }
      case "netFlag": {
        const flag = await this.method("sch_PrimitiveComponent", "createNetFlag")(
          op.kind,
          op.net,
          op.x,
          op.y,
          op.rotation ?? 0,
          false
        );
        return { index, type: op.type, ok: true, created: this.track(flag, "component") };
      }
      case "netPort": {
        const port = await this.method("sch_PrimitiveComponent", "createNetPort")(
          op.direction,
          op.net,
          op.x,
          op.y,
          op.rotation ?? 0,
          false
        );
        return { index, type: op.type, ok: true, created: this.track(port, "component") };
      }
      case "pinLabel": {
        const compId = await this.componentId(op.component, refs);
        const comp = plain(await this.method("sch_PrimitiveComponent", "get")(compId));
        const pins = plain(await this.method("sch_PrimitiveComponent", "getAllPinsByPrimitiveId")(compId)) ?? [];
        const list = Array.isArray(pins) ? pins : [];
        const pin =
          list.find((p: any) => String(p?.pinNumber) === op.pin) ??
          list.find((p: any) => String(p?.pinName) === op.pin);
        if (!pin) fail("pin_not_found", `Pin ${op.pin} not found on ${op.component} (${list.length} pins)`);
        const px = Number(pin.x),
          py = Number(pin.y),
          cx = Number(comp?.x),
          cy = Number(comp?.y);
        if (![px, py, cx, cy].every(Number.isFinite))
          fail(
            "pin_geometry_unknown",
            `Pin/component coordinates unavailable: ${JSON.stringify({ pin, comp: { x: comp?.x, y: comp?.y } })}`
          );
        // Pin rotation is the outward direction of the pin (0 = +x, 90 = +y, 180 = -x, 270 = -y). Using the offset from
        // the part origin instead sends corner pins of tall ICs vertical, along the pin column, shorting neighbours.
        const rot = Number(pin.rotation);
        const byRotation: Record<number, [number, number]> = { 0: [1, 0], 90: [0, 1], 180: [-1, 0], 270: [0, -1] };
        const dx = px - cx,
          dy = py - cy;
        const [sx, sy] =
          byRotation[((rot % 360) + 360) % 360] ??
          (Math.abs(dx) >= Math.abs(dy) ? [Math.sign(dx) || 1, 0] : [0, Math.sign(dy) || 1]);
        const ex = px + sx * op.length,
          ey = py + sy * op.length;
        // Refuse a stub that touches another pin of the same part (it would short them).
        const onStub = (x: number, y: number) =>
          sx !== 0
            ? y === py && (x - px) * sx >= 0 && (x - px) * sx <= op.length
            : x === px && (y - py) * sy >= 0 && (y - py) * sy <= op.length;
        const clash = list.find((p: any) => p !== pin && onStub(Number(p.x), Number(p.y)));
        if (clash)
          fail(
            "stub_collision",
            `Stub from ${op.component}.${op.pin} would touch pin ${clash.pinNumber}; nothing drawn`
          );
        const wire = await this.method("sch_PrimitiveWire", "create")([px, py, ex, ey], op.net);
        const created = this.track(wire, "wire");
        // Port body points away from the part: rotation follows the stub direction (0 = right, 90 = up, 180 = left, 270 = down).
        const rotation = sx > 0 ? 0 : sx < 0 ? 180 : sy < 0 ? 90 : 270;
        if (op.marker === "label") {
          created.push(
            ...this.track(await this.method("sch_PrimitiveAttribute", "createNetLabel")(ex, ey, op.net), "attribute")
          );
        } else if (op.marker === "port") {
          created.push(
            ...this.track(
              await this.method("sch_PrimitiveComponent", "createNetPort")("BI", op.net, ex, ey, rotation, false),
              "component"
            )
          );
        }
        return {
          index,
          type: op.type,
          ok: true,
          created,
          detail: { pin, componentOrigin: { x: cx, y: cy }, stub: [px, py, ex, ey], marker: op.marker, rotation }
        };
      }
      case "modifyComponent": {
        const compId = await this.componentId(op.component, refs);
        const out = await this.method("sch_PrimitiveComponent", "modify")(compId, op.properties);
        if (!out) fail("modify_failed", "EasyEDA returned no component from modify");
        const back = plain(await this.method("sch_PrimitiveComponent", "get")(compId));
        return {
          index,
          type: op.type,
          ok: true,
          detail: { designator: back?.designator, name: back?.name, x: back?.x, y: back?.y }
        };
      }
      case "replaceComponent": {
        const oldId = await this.componentId(op.component, refs);
        const prev = plain(await this.method("sch_PrimitiveComponent", "get")(oldId));
        if (!prev || !Number.isFinite(Number(prev.x))) fail("component_not_found", `Cannot read ${op.component}`);
        const comp = await this.method("sch_PrimitiveComponent", "create")(
          resolved.device,
          Number(prev.x),
          Number(prev.y),
          undefined,
          Number(prev.rotation ?? 0),
          Boolean(prev.mirror),
          true,
          true
        );
        const created = this.track(comp, "component");
        const deleted = await this.method("sch_PrimitiveComponent", "delete")([oldId]);
        if (deleted === false)
          fail("delete_failed", `New part placed (${created[0].primitiveId}) but ${op.component} could not be deleted`);
        await this.method("sch_PrimitiveComponent", "modify")(created[0].primitiveId, { designator: op.component });
        const back = plain(await this.method("sch_PrimitiveComponent", "get")(created[0].primitiveId));
        return {
          index,
          type: op.type,
          ok: true,
          created,
          detail: {
            replaced: oldId,
            designator: back?.designator,
            supplierId: back?.supplierId,
            x: back?.x,
            y: back?.y
          }
        };
      }
      case "deleteCreated": {
        const byKind: Record<CreatedKind, string[]> = {
          component: [],
          wire: [],
          attribute: [],
          pcbPolyline: [],
          pcbPad: [],
          pcbPour: [],
          pcbRegion: [],
          pcbLine: [],
          pcbVia: [],
          pcbFill: [],
          pcbString: []
        };
        for (const id of op.primitiveIds)
          byKind[this.created.get(id) ?? fail("delete_not_allowed", `${id} was not created by this tool`)].push(id);
        const api = {
          component: "sch_PrimitiveComponent",
          wire: "sch_PrimitiveWire",
          attribute: "sch_PrimitiveAttribute",
          pcbPolyline: "pcb_PrimitivePolyline",
          pcbPad: "pcb_PrimitivePad",
          pcbPour: "pcb_PrimitivePour",
          pcbRegion: "pcb_PrimitiveRegion",
          pcbLine: "pcb_PrimitiveLine",
          pcbVia: "pcb_PrimitiveVia",
          pcbFill: "pcb_PrimitiveFill",
          pcbString: "pcb_PrimitiveString"
        } as const;
        const outcome: Record<string, unknown> = {};
        for (const kind of Object.keys(byKind) as CreatedKind[]) {
          if (!byKind[kind].length) continue;
          outcome[kind] = await this.method(api[kind], "delete")(byKind[kind]);
          if (outcome[kind] !== false) byKind[kind].forEach((id) => this.created.delete(id));
        }
        if (Object.values(outcome).some((v) => v === false))
          fail("delete_failed", `EasyEDA reported a failed delete: ${JSON.stringify(outcome)}`);
        return { index, type: op.type, ok: true, detail: outcome };
      }
      case "removePinStub": {
        // Deletes the single-segment stub wire ending on one pin, plus any net port/flag at its far end. Refuses anything that
        // is not exactly that shape, so it cannot cut a real connection between parts.
        const compId = await this.componentId(op.component, refs);
        const pins = plain(await this.method("sch_PrimitiveComponent", "getAllPinsByPrimitiveId")(compId)) ?? [];
        const list = Array.isArray(pins) ? pins : [];
        const pin =
          list.find((p: any) => String(p?.pinNumber) === op.pin) ??
          list.find((p: any) => String(p?.pinName) === op.pin);
        if (!pin) fail("pin_not_found", `Pin ${op.pin} not found on ${op.component}`);
        const px = Number(pin.x),
          py = Number(pin.y);
        const wires = (plain(await this.method("sch_PrimitiveWire", "getAll")()) ?? []) as any[];
        const pts = (w: any): number[][] => {
          const line = w?.line ?? [];
          const flat = (Array.isArray(line[0]) ? line.flat(2) : line).map(Number);
          const out: number[][] = [];
          for (let i = 0; i + 1 < flat.length; i += 2) out.push([flat[i], flat[i + 1]]);
          return out;
        };
        const touching = wires.filter((w) => pts(w).some(([x, y]) => x === px && y === py));
        if (touching.length !== 1)
          fail("stub_ambiguous", `${touching.length} wires touch ${op.component}.${op.pin}; nothing deleted`);
        const stub = touching[0];
        const p = pts(stub);
        if (p.length !== 2)
          fail("stub_not_simple", `Wire on ${op.component}.${op.pin} has ${p.length} vertices; nothing deleted`);
        if (String(stub.net ?? "") !== op.expectNet)
          fail("stub_net_mismatch", `Stub carries '${stub.net}', not '${op.expectNet}'; nothing deleted`);
        const [[ax, ay], [bx, by]] = p;
        const [ex, ey] = ax === px && ay === py ? [bx, by] : [ax, ay];
        const onSeg = (x: number, y: number) =>
          (x - px) * (ey - py) === (y - py) * (ex - px) &&
          Math.min(px, ex) <= x &&
          x <= Math.max(px, ex) &&
          Math.min(py, ey) <= y &&
          y <= Math.max(py, ey);
        const other = wires.find((w) => idOf(w) !== idOf(stub) && pts(w).some(([x, y]) => onSeg(x, y)));
        if (other) fail("stub_shared", `Another wire (${idOf(other)}) touches the stub; nothing deleted`);
        const clash = list.find((q: any) => q !== pin && onSeg(Number(q.x), Number(q.y)));
        if (clash) fail("stub_shared", `Stub also touches pin ${clash.pinNumber}; nothing deleted`);
        const comps = (plain(await this.method("sch_PrimitiveComponent", "getAll")()) ?? []) as any[];
        const markers = comps.filter(
          (c) =>
            idOf(c) !== compId &&
            /net/i.test(String(c?.componentType ?? "")) &&
            Number(c?.x) === ex &&
            Number(c?.y) === ey
        );
        const otherParts = comps.filter((c) => !/net/i.test(String(c?.componentType ?? "")) && idOf(c) !== compId);
        for (const c of otherParts) {
          const cp = plain(await this.method("sch_PrimitiveComponent", "getAllPinsByPrimitiveId")(idOf(c))) ?? [];
          const hit = (Array.isArray(cp) ? cp : []).find((q: any) => onSeg(Number(q.x), Number(q.y)));
          if (hit) fail("stub_shared", `Stub also touches ${c.designator}.${hit.pinNumber}; nothing deleted`);
        }
        if (markers.length) {
          const ok = await this.method("sch_PrimitiveComponent", "delete")(markers.map((m) => idOf(m)));
          if (ok === false) fail("delete_failed", "Net port at the stub end could not be deleted; wire kept");
        }
        const ok = await this.method("sch_PrimitiveWire", "delete")([idOf(stub)]);
        if (ok === false)
          fail(
            "delete_failed",
            `Stub wire ${idOf(stub)} could not be deleted (ports already removed: ${markers.length})`
          );
        return {
          index,
          type: op.type,
          ok: true,
          detail: {
            wire: idOf(stub),
            net: stub.net,
            stub: [px, py, ex, ey],
            markersDeleted: markers.map((m) => ({ id: idOf(m), type: m.componentType, net: m.net ?? m.name }))
          }
        };
      }
      case "setCopperLayers": {
        const ok = await this.method("pcb_Layer", "setTheNumberOfCopperLayers")(op.count);
        if (ok === false) fail("layer_change_failed", `EasyEDA refused ${op.count} copper layers`);
        return { index, type: op.type, ok: true, detail: { count: op.count } };
      }
      case "boardOutline": {
        const [x, y, w, h, r] = [op.x, op.y, op.width, op.height, op.cornerRadius].map(mmToMil);
        // Square corners: explicit points, independent of the canvas y direction. Rounded: EasyEDA's 'R' form (x/y = corner).
        const source = r > 0 ? ["R", x, y, w, h, 0, r] : [x, y, "L", x + w, y, x + w, y + h, x, y + h];
        const polygon = await this.method("pcb_MathPolygon", "createPolygon")(source);
        if (!polygon) fail("polygon_invalid", "EasyEDA could not build the outline polygon");
        const line = await this.method("pcb_PrimitivePolyline", "create")("", 11, polygon, 10);
        return {
          index,
          type: op.type,
          ok: true,
          created: this.track(line, "pcbPolyline"),
          detail: { mil: { x, y, w, h, r } }
        };
      }
      case "pour": {
        const layer = { top: 1, bottom: 2, inner1: 15, inner2: 16, inner3: 17, inner4: 18 }[op.layer];
        const pts = op.points.map(mmToMil);
        const src: unknown[] = [pts[0], pts[1], "L", ...pts.slice(2)];
        const polygon = await this.method("pcb_MathPolygon", "createPolygon")(src);
        if (!polygon) fail("polygon_invalid", "EasyEDA could not build the pour polygon");
        const fill = { solid: "solid", grid45: "45grid", grid: "90grid" }[op.fill];
        // The beta API is picky about the polygon form; try the documented variants in order and report which one worked.
        const complex = await this.method("pcb_MathPolygon", "createComplexPolygon")(src).catch(() => undefined);
        // Regions only accept a CLOSED polygon (first point repeated) through createComplexPolygon; pours likely the same.
        const closedSrc: unknown[] = [...src, pts[0], pts[1]];
        const complexClosed = await this.method(
          "pcb_MathPolygon",
          "createComplexPolygon"
        )(closedSrc).catch(() => undefined);
        const polygonClosed = await this.method("pcb_MathPolygon", "createPolygon")(closedSrc).catch(() => undefined);
        const attempts: Array<[string, () => Promise<any>]> = [
          [
            "complexClosed+args",
            () =>
              this.method("pcb_PrimitivePour", "create")(
                op.net,
                layer,
                complexClosed,
                fill,
                false,
                op.name,
                op.priority
              )
          ],
          ["complexClosed", () => this.method("pcb_PrimitivePour", "create")(op.net, layer, complexClosed)],
          [
            "polygonClosed+args",
            () =>
              this.method("pcb_PrimitivePour", "create")(
                op.net,
                layer,
                polygonClosed,
                fill,
                false,
                op.name,
                op.priority
              )
          ],
          [
            "complex+args",
            () => this.method("pcb_PrimitivePour", "create")(op.net, layer, complex, fill, false, op.name, op.priority)
          ],
          ["complex", () => this.method("pcb_PrimitivePour", "create")(op.net, layer, complex)],
          ["polygon", () => this.method("pcb_PrimitivePour", "create")(op.net, layer, polygon)],
          [
            "polygon+args",
            () => this.method("pcb_PrimitivePour", "create")(op.net, layer, polygon, fill, false, op.name, op.priority)
          ]
        ];
        const errors: string[] = [];
        for (const [label, fn] of attempts) {
          try {
            const pour = await fn();
            if (pour) {
              const created = this.track(pour, "pcbPour");
              if (label === "complex" || label === "polygon" || label === "complexClosed") {
                await this.method("pcb_PrimitivePour", "modify")(created[0].primitiveId, {
                  pourName: op.name,
                  pourPriority: op.priority,
                  pourFillMethod: fill
                }).catch(() => undefined);
              }
              return {
                index,
                type: op.type,
                ok: true,
                created,
                detail: { net: op.net, layer: op.layer, name: op.name, variant: label }
              };
            }
            errors.push(`${label}: no primitive`);
          } catch (e) {
            errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        fail("pour_failed", errors.join(" | "));
        return { index, type: op.type, ok: false };
      }
      case "region": {
        const layer = { top: 1, bottom: 2, inner1: 15, inner2: 16, inner3: 17, inner4: 18, multi: 12 }[op.layer];
        const ruleMap = {
          noComponents: 2,
          noWires: 5,
          noFills: 6,
          noPours: 7,
          noInnerElectrical: 8,
          followRegionRule: 9
        } as const;
        const rules = op.rules.map((r) => ruleMap[r]);
        const pts = op.points.map(mmToMil);
        const src: unknown[] = [pts[0], pts[1], "L", ...pts.slice(2)];
        const closed: unknown[] = [...src, pts[0], pts[1]];
        const xs = pts.filter((_, i) => i % 2 === 0),
          ys = pts.filter((_, i) => i % 2 === 1);
        const rect: unknown[] = [
          "R",
          Math.min(...xs),
          Math.max(...ys),
          Math.max(...xs) - Math.min(...xs),
          Math.max(...ys) - Math.min(...ys),
          0,
          0
        ];
        const mk = async (kind: string, arg: unknown) => {
          try {
            return await this.method("pcb_MathPolygon", kind)(arg);
          } catch {
            return undefined;
          }
        };
        const create = (poly: unknown, r: unknown, name?: string) => () =>
          this.method("pcb_PrimitiveRegion", "create")(layer, poly, r, name);
        // The beta API's accepted polygon form is undocumented; try the variants in order and report which one worked.
        const attempts: Array<[string, () => Promise<any>]> = [
          ["complex", create(await mk("createComplexPolygon", src), rules, op.name)],
          ["complexClosed", create(await mk("createComplexPolygon", closed), rules, op.name)],
          ["complexArr", create(await mk("createComplexPolygon", [src]), rules, op.name)],
          ["polygon", create(await mk("createPolygon", src), rules, op.name)],
          ["polygonClosed", create(await mk("createPolygon", closed), rules, op.name)],
          ["complexNoName", create(await mk("createComplexPolygon", src), rules)],
          ["complexNoRules", create(await mk("createComplexPolygon", src), undefined, op.name)],
          ["rawSource", create(src, rules, op.name)],
          ["rectComplex", create(await mk("createComplexPolygon", rect), rules, op.name)]
        ];
        const errors: string[] = [];
        for (const [label, fn] of attempts) {
          try {
            const region = await fn();
            if (region)
              return {
                index,
                type: op.type,
                ok: true,
                created: this.track(region, "pcbRegion"),
                detail: { layer: op.layer, name: op.name, rules, variant: label }
              };
            errors.push(`${label}: no primitive`);
          } catch (e) {
            errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        fail("region_failed", errors.join(" | "));
        return { index, type: op.type, ok: false };
      }
      case "removeRegions": {
        const regions = (plain(await this.method("pcb_PrimitiveRegion", "getAll")()) ?? []) as any[];
        const ids = regions
          .filter((r) => String(r?.regionName ?? r?.name ?? "").startsWith(op.namePrefix))
          .map((r) => idOf(r))
          .filter(Boolean) as string[];
        if (ids.length) {
          const ok = await this.method("pcb_PrimitiveRegion", "delete")(ids);
          if (ok === false) fail("delete_failed", "Regions could not be deleted");
        }
        return { index, type: op.type, ok: true, detail: { deleted: ids.length } };
      }
      case "removePours": {
        const pours = (plain(await this.method("pcb_PrimitivePour", "getAll")()) ?? []) as any[];
        const ids = pours
          .filter((p) => String(p?.pourName ?? p?.name ?? "").startsWith(op.namePrefix))
          .map((p) => idOf(p))
          .filter(Boolean) as string[];
        if (ids.length) {
          const ok = await this.method("pcb_PrimitivePour", "delete")(ids);
          if (ok === false) fail("delete_failed", "Pours could not be deleted");
        }
        return { index, type: op.type, ok: true, detail: { deleted: ids.length } };
      }
      case "movePours": {
        const L = { top: 1, bottom: 2, inner1: 15, inner2: 16, inner3: 17, inner4: 18 } as const;
        const from = L[op.fromLayer as keyof typeof L],
          to = L[op.toLayer as keyof typeof L];
        const pours = (plain(await this.method("pcb_PrimitivePour", "getAll")()) ?? []) as any[];
        const name = (p: any) => String(p?.pourName ?? p?.name ?? "");
        const layerOf = (p: any) => Number(p?.layer ?? p?.layerId);
        const listing = pours.map((p) => ({ id: idOf(p), name: name(p), net: p?.net, layer: layerOf(p) }));
        const hits = pours.filter((p) => layerOf(p) === from && (!op.namePrefix || name(p).startsWith(op.namePrefix)));
        const moved: string[] = [];
        for (const p of hits) {
          const out = await this.method("pcb_PrimitivePour", "modify")(idOf(p), { layer: to });
          if (!out) fail("modify_failed", `EasyEDA returned nothing moving pour ${name(p) || idOf(p)}`);
          moved.push(`${name(p) || idOf(p)} (${p?.net})`);
        }
        return { index, type: op.type, ok: true, detail: { moved, before: listing } };
      }
      case "track": {
        const layer = { top: 1, bottom: 2, inner1: 15, inner2: 16, inner3: 17, inner4: 18 }[op.layer];
        const pts = op.points.map(mmToMil),
          w = mmToMil(op.width);
        const created: Array<{ primitiveId: string; kind: CreatedKind }> = [];
        for (let i = 0; i + 3 < pts.length; i += 2) {
          const line = await this.method("pcb_PrimitiveLine", "create")(
            op.net,
            layer,
            pts[i],
            pts[i + 1],
            pts[i + 2],
            pts[i + 3],
            w
          );
          created.push(...this.track(line, "pcbLine"));
        }
        return { index, type: op.type, ok: true, created, detail: { net: op.net, segments: created.length } };
      }
      case "via": {
        const v = await this.method("pcb_PrimitiveVia", "create")(
          op.net,
          mmToMil(op.x),
          mmToMil(op.y),
          mmToMil(op.drill),
          mmToMil(op.diameter)
        );
        return { index, type: op.type, ok: true, created: this.track(v, "pcbVia") };
      }
      case "removeNetCopper": {
        if (op.net !== op.confirmNet) fail("confirm_mismatch", "net and confirmNet differ");
        const lines = (plain(await this.method("pcb_PrimitiveLine", "getAll")(op.net)) ?? []) as any[];
        const vias = (plain(await this.method("pcb_PrimitiveVia", "getAll")(op.net)) ?? []) as any[];
        const li = lines
          .filter((l) => l?.net === op.net)
          .map((l) => idOf(l))
          .filter(Boolean) as string[];
        const vi = vias
          .filter((v) => v?.net === op.net)
          .map((v) => idOf(v))
          .filter(Boolean) as string[];
        if (li.length && (await this.method("pcb_PrimitiveLine", "delete")(li)) === false)
          fail("delete_failed", "tracks not deleted");
        if (vi.length && (await this.method("pcb_PrimitiveVia", "delete")(vi)) === false)
          fail("delete_failed", "vias not deleted");
        return { index, type: op.type, ok: true, detail: { tracks: li.length, vias: vi.length } };
      }
      case "removeBoardOutline": {
        const lines = (plain(await this.method("pcb_PrimitivePolyline", "getAll")(undefined, 11)) ?? []) as any[];
        const ids = lines
          .filter((l) => Number(l?.layer ?? 11) === 11)
          .map((l) => idOf(l))
          .filter(Boolean) as string[];
        if (ids.length) {
          const ok = await this.method("pcb_PrimitivePolyline", "delete")(ids);
          if (ok === false) fail("delete_failed", "Board outline could not be deleted");
        }
        return { index, type: op.type, ok: true, detail: { deleted: ids } };
      }
      case "removeMountingHoles": {
        const pads = (plain(await this.method("pcb_PrimitivePad", "getAll")()) ?? []) as any[];
        const ids = pads
          .filter((p) => String(p?.padNumber) === "MH")
          .map((p) => idOf(p))
          .filter(Boolean) as string[];
        if (ids.length) {
          const ok = await this.method("pcb_PrimitivePad", "delete")(ids);
          if (ok === false) fail("delete_failed", "Mounting-hole pads could not be deleted");
        }
        return { index, type: op.type, ok: true, detail: { deleted: ids } };
      }
      case "moveComponent": {
        const all = (plain(await this.method("pcb_PrimitiveComponent", "getAll")()) ?? []) as any[];
        const hits = all.filter((c) => c?.designator === op.component);
        if (hits.length !== 1)
          fail("component_not_found", `${hits.length} PCB components with designator ${op.component}`);
        const props: Record<string, unknown> = { x: mmToMil(op.x), y: mmToMil(op.y) };
        if (op.rotation !== undefined) props.rotation = op.rotation;
        if (op.side) props.layer = op.side === "top" ? 1 : 2;
        const out = await this.method("pcb_PrimitiveComponent", "modify")(idOf(hits[0]), props);
        if (!out) fail("modify_failed", `EasyEDA returned nothing moving ${op.component}`);
        const back = plain(out);
        return {
          index,
          type: op.type,
          ok: true,
          detail: { designator: op.component, x: back?.x, y: back?.y, rotation: back?.rotation, layer: back?.layer }
        };
      }
      case "mountingHole": {
        const [x, y, hole, pad] = [op.x, op.y, op.holeDiameter, op.padDiameter].map(mmToMil);
        const created = await this.method("pcb_PrimitivePad", "create")(
          12,
          "MH",
          x,
          y,
          0,
          ["ELLIPSE", pad, pad],
          op.net ?? "",
          // Round hole takes one diameter; ["ROUND", d, d] made EasyEDA place a wrong hole (fixed in the 0.4.7 bridge, CDO 2026-12-08)
          ["ROUND", hole],
          0,
          0,
          0,
          op.plated
        );
        return {
          index,
          type: op.type,
          ok: true,
          created: this.track(created, "pcbPad"),
          detail: { mil: { x, y, hole, pad }, net: op.net ?? "", plated: op.plated }
        };
      }
      case "rebuildPours": {
        const all = (await this.method("pcb_PrimitivePour", "getAll")()) ?? [];
        const nameOf = (p: any) => String(p?.pourName ?? p?.getState_PourName?.() ?? idOf(p) ?? "");
        const pours = (Array.isArray(all) ? all : [all]).filter(
          (p: any) => !op.namePrefix || nameOf(p).startsWith(op.namePrefix)
        );
        if (pours.some((p: any) => typeof p?.rebuildCopperRegion !== "function"))
          fail("api_unavailable", "IPCB_PrimitivePour.rebuildCopperRegion is unavailable");
        return this.background(
          index,
          op.type,
          `rebuild ${pours.length} pours`,
          async () => {
            const done: string[] = [],
              failed: string[] = [];
            for (const p of pours as any[]) {
              try {
                await p.rebuildCopperRegion();
                done.push(nameOf(p));
              } catch (e) {
                failed.push(`${nameOf(p)}: ${e instanceof Error ? e.message : String(e)}`);
              }
            }
            return { rebuilt: done.length, names: done, failed };
          },
          30 * 60_000
        );
      }
      case "autoRoute": {
        const L = { top: 1, bottom: 2, inner1: 15, inner2: 16, inner3: 17, inner4: 18 } as const;
        const props: Record<string, unknown> = {
          layers: op.layers.map((l) => L[l]),
          ignoreNets: op.ignoreNets,
          existingPrimitiveMode: op.existing,
          optimization: op.optimization === "completion" ? 1 : 0,
          cornerStyle: op.corner === "45" ? 0 : 1
        };
        if (op.routingNets?.length) props.RoutingNets = op.routingNets;
        const owner = this.api().pcb_Document;
        if (typeof owner?.autoRouting !== "function")
          fail("api_unavailable", "eda.pcb_Document.autoRouting is unavailable");
        return this.background(
          index,
          op.type,
          "auto routing",
          async () => plain(await owner.autoRouting(props)),
          2 * 3600_000
        );
      }
      case "runDrc": {
        const owner = this.api().pcb_Drc;
        if (typeof owner?.check !== "function") fail("api_unavailable", "eda.pcb_Drc.check is unavailable");
        return this.background(
          index,
          op.type,
          "DRC",
          async () => {
            // The result is a {name, list} tree: flatten it to compact leaf rows (10 mil units) and cap those,
            // so a busy board cannot produce a payload that drops the bridge connection.
            const items = plain(await owner.check(true, false, true)) ?? [];
            const rows: unknown[] = [];
            const counts: Record<string, number> = {};
            let total = 0;
            const walk = (n: any, path: string[]) => {
              if (Array.isArray(n?.list)) {
                for (const c of n.list) walk(c, [...path, String(n.name ?? "")]);
                return;
              }
              total++;
              const key = path.slice(0, 2).join(" / ");
              counts[key] = (counts[key] ?? 0) + 1;
              if (rows.length >= op.maxItems) return;
              const e = n?.explanation?.errData ?? {};
              rows.push({
                cat: path[0] ?? "",
                sub: path[1] ?? "",
                type: n?.errorObjType,
                rule: n?.ruleName,
                layer: n?.layer,
                net: n?.net,
                o1: n?.obj1?.suffix,
                o2: n?.obj2?.suffix,
                x: n?.pos?.x,
                y: n?.pos?.y,
                min: e.minDistance,
                req: e.clearance
              });
            };
            for (const top of Array.isArray(items) ? items : [items]) walk(top, []);
            return { count: total, truncated: total > rows.length, counts, rows };
          },
          20 * 60_000
        );
      }
      case "removeTracks": {
        const L = { top: 1, bottom: 2, inner1: 15, inner2: 16, inner3: 17, inner4: 18 } as const;
        const layer = L[op.layer];
        const lines = (plain(await this.method("pcb_PrimitiveLine", "getAll")(op.net)) ?? []) as any[];
        const tol = mmToMil(op.tolerance);
        const near = (a: number, b: number) => Math.abs(a - b) <= tol;
        const ids: string[] = [],
          missing: number[][] = [];
        for (const seg of op.segments) {
          const [x1, y1, x2, y2] = seg.map(mmToMil);
          const hit = lines.find(
            (l) =>
              l?.net === op.net &&
              Number(l?.layer) === layer &&
              !ids.includes(idOf(l)!) &&
              ((near(l.startX, x1) && near(l.startY, y1) && near(l.endX, x2) && near(l.endY, y2)) ||
                (near(l.startX, x2) && near(l.startY, y2) && near(l.endX, x1) && near(l.endY, y1)))
          );
          if (hit) ids.push(idOf(hit)!);
          else missing.push(seg);
        }
        if (missing.length)
          fail(
            "track_not_found",
            `${missing.length} segment(s) not found, nothing deleted: ${JSON.stringify(missing.slice(0, 5))}`
          );
        if ((await this.method("pcb_PrimitiveLine", "delete")(ids)) === false)
          fail("delete_failed", "tracks not deleted");
        return { index, type: op.type, ok: true, detail: { deleted: ids.length } };
      }
      case "removeVias": {
        const vias = (plain(await this.method("pcb_PrimitiveVia", "getAll")(op.net)) ?? []) as any[];
        const tol = mmToMil(op.tolerance);
        const ids: string[] = [],
          missing: number[][] = [];
        for (const pt of op.points) {
          const [x, y] = pt.map(mmToMil);
          const hit = vias.find(
            (v) => v?.net === op.net && !ids.includes(idOf(v)!) && Math.abs(v.x - x) <= tol && Math.abs(v.y - y) <= tol
          );
          if (hit) ids.push(idOf(hit)!);
          else missing.push(pt);
        }
        if (missing.length)
          fail(
            "via_not_found",
            `${missing.length} via(s) not found, nothing deleted: ${JSON.stringify(missing.slice(0, 5))}`
          );
        if ((await this.method("pcb_PrimitiveVia", "delete")(ids)) === false) fail("delete_failed", "vias not deleted");
        return { index, type: op.type, ok: true, detail: { deleted: ids.length } };
      }
      case "maskFill": {
        const ids = op.layerId ? [op.layerId] : op.side === "top" ? [5, 3] : [6, 4];
        const pts = op.points.map(mmToMil);
        const src: unknown[] = [pts[0], pts[1], "L", ...pts.slice(2)];
        const closed: unknown[] = [...src, pts[0], pts[1]];
        const mk = async (kind: string, arg: unknown) => {
          try {
            return await this.method("pcb_MathPolygon", kind)(arg);
          } catch {
            return undefined;
          }
        };
        const polys: Array<[string, unknown]> = [
          ["complexClosed", await mk("createComplexPolygon", closed)],
          ["complex", await mk("createComplexPolygon", src)],
          ["polygonClosed", await mk("createPolygon", closed)]
        ];
        const errors: string[] = [];
        for (const layer of ids) {
          for (const [label, poly] of polys) {
            if (!poly) continue;
            try {
              const fill = await this.method("pcb_PrimitiveFill", "create")(layer, poly);
              if (fill) {
                const st = plain(fill) as any;
                return {
                  index,
                  type: op.type,
                  ok: true,
                  created: this.track(fill, "pcbFill"),
                  detail: { requestedLayer: layer, layer: st?.layer ?? st?.layerId, variant: label }
                };
              }
              errors.push(`${layer}/${label}: no primitive`);
            } catch (e) {
              errors.push(`${layer}/${label}: ${String((e as Error)?.message ?? e).slice(0, 80)}`);
            }
          }
        }
        fail("fill_failed", errors.join("; ").slice(0, 600));
        return { index, type: op.type, ok: false };
      }
      case "removeMaskFills": {
        const layer = op.layerId ?? (op.side === "top" ? 5 : 6);
        const fills = (plain(await this.method("pcb_PrimitiveFill", "getAll")()) ?? []) as any[];
        const ids = fills
          .filter((f) => (f?.layer ?? f?.layerId) === layer)
          .map((f) => idOf(f))
          .filter(Boolean) as string[];
        if (ids.length && (await this.method("pcb_PrimitiveFill", "delete")(ids)) === false)
          fail("delete_failed", "fills not deleted");
        return { index, type: op.type, ok: true, detail: { deleted: ids.length, layer } };
      }
      case "silkText": {
        const layer = op.side === "bottom" ? 4 : 3;
        const align = op.align === "left" ? 2 : op.align === "right" ? 8 : 5; // EPCB_PrimitiveStringAlignMode LEFT_MIDDLE / CENTER / RIGHT_MIDDLE
        const str = await this.method("pcb_PrimitiveString", "create")(
          layer,
          mmToMil(op.x),
          mmToMil(op.y),
          op.text,
          "default",
          mmToMil(op.size),
          mmToMil(op.lineWidth),
          align,
          op.rotation,
          op.reverse ?? false,
          0,
          op.mirror ?? false,
          false
        );
        if (!str) fail("create_failed", "pcb_PrimitiveString.create returned nothing");
        return { index, type: op.type, ok: true, created: this.track(str, "pcbString"), detail: { layer, align } };
      }
      case "removeSilkText": {
        const layer = op.side === "bottom" ? 4 : 3;
        const want = new Set(op.texts);
        const all = (plain(await this.method("pcb_PrimitiveString", "getAll")(layer)) ?? []) as any[];
        const ids = all
          .filter((t) => want.has(t?.text))
          .map((t) => idOf(t))
          .filter(Boolean) as string[];
        if (ids.length && (await this.method("pcb_PrimitiveString", "delete")(ids)) === false)
          fail("delete_failed", "strings not deleted");
        return { index, type: op.type, ok: true, detail: { deleted: ids.length, layer } };
      }
      case "removeArcs": {
        if (op.net !== op.confirmNet) fail("confirm_mismatch", "net and confirmNet differ");
        const arcs = (plain(await this.method("pcb_PrimitiveArc", "getAll")()) ?? []) as any[];
        const ids = arcs
          .filter((a) => a?.net === op.net)
          .map((a) => idOf(a))
          .filter(Boolean) as string[];
        if (ids.length && (await this.method("pcb_PrimitiveArc", "delete")(ids)) === false)
          fail("delete_failed", "arcs not deleted");
        return { index, type: op.type, ok: true, detail: { deleted: ids.length } };
      }
      case "saveDocument": {
        const ok = await this.method("pcb_Document", "save")();
        if (ok !== true) fail("save_failed", "EasyEDA reported the save failed");
        return { index, type: op.type, ok: true, detail: { saved: true } };
      }
      case "createPage": {
        const info = plain(await this.method("dmt_Schematic", "getCurrentSchematicInfo")());
        const schematicUuid = info?.uuid ?? fail("missing_schematic", "No current schematic");
        const pageUuid = await this.method("dmt_Schematic", "createSchematicPage")(schematicUuid);
        if (typeof pageUuid !== "string" || !pageUuid)
          fail("create_unverified", "createSchematicPage returned no UUID");
        const renamed = await this.method("dmt_Schematic", "modifySchematicPageName")(pageUuid, op.name);
        return { index, type: op.type, ok: true, detail: { schematicUuid, pageUuid, renamed } };
      }
    }
  }
}
