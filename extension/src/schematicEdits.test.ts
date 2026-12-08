import { describe, expect, it, vi } from "vitest";
import { SchematicEdits } from "./schematicEdits.js";

const PROJECT = "proj-scratch-0001";

function mockApi(overrides: Record<string, any> = {}) {
  let n = 0;
  const id = (p: string) => `${p}${++n}`;
  const api: Record<string, any> = {
    dmt_SelectControl: {
      getCurrentDocumentInfo: vi.fn(async () => ({
        documentType: 1,
        uuid: "page1",
        parentProjectUuid: PROJECT,
        tabId: "tab1"
      }))
    },
    lib_Device: {
      getByLcscIds: vi.fn(async () => [{ libraryUuid: "lib", uuid: "dev", supplierId: "C25804", name: "10k" }])
    },
    sch_PrimitiveComponent: {
      create: vi.fn(async () => ({ primitiveId: id("c") })),
      modify: vi.fn(async () => ({ primitiveId: "c1" })),
      get: vi.fn(async (pid: string) => ({ primitiveId: pid, designator: "R1", x: 100, y: 200 })),
      getAll: vi.fn(async () => [{ primitiveId: "c1", designator: "R1" }]),
      getAllPinsByPrimitiveId: vi.fn(async () => [
        { pinNumber: "1", x: 80, y: 200 },
        { pinNumber: "2", x: 120, y: 200 }
      ]),
      createNetFlag: vi.fn(async () => ({ primitiveId: id("f") })),
      createNetPort: vi.fn(async () => ({ primitiveId: id("p") })),
      delete: vi.fn(async () => true)
    },
    sch_PrimitiveWire: { create: vi.fn(async () => ({ primitiveId: id("w") })), delete: vi.fn(async () => true) },
    sch_PrimitiveAttribute: {
      createNetLabel: vi.fn(async () => ({ primitiveId: id("a") })),
      delete: vi.fn(async () => true)
    },
    ...overrides
  };
  return api;
}

describe("SchematicEdits", () => {
  it("refuses to prepare for a project other than the active one", async () => {
    const edits = new SchematicEdits(() => mockApi());
    await expect(
      edits.prepare({ projectUuid: "proj-real-9999", operations: [{ type: "netLabel", x: 0, y: 0, net: "GND" }] })
    ).rejects.toMatchObject({ code: "project_mismatch" });
  });

  it("does not write during prepare and requires the exact confirmation", async () => {
    const api = mockApi();
    const edits = new SchematicEdits(
      () => api,
      () => "00000000-0000-4000-8000-000000000001"
    );
    const prepared = await edits.prepare({
      projectUuid: PROJECT,
      operations: [{ type: "placeComponent", ref: "Rtest", lcsc: "C25804", x: 100, y: 200 }]
    });
    expect(api.sch_PrimitiveComponent.create).not.toHaveBeenCalled();
    expect(prepared.confirmation).toBe("CONFIRM editSchematic 00000000-0000-4000-8000-000000000001");
    await expect(edits.apply({ editId: prepared.editId }, "yes")).rejects.toMatchObject({
      code: "confirmation_required"
    });
    const applied = await edits.apply({ editId: prepared.editId }, prepared.confirmation);
    expect(applied.status).toBe("applied");
    expect(api.sch_PrimitiveComponent.create).toHaveBeenCalledTimes(1);
    await expect(edits.apply({ editId: prepared.editId }, prepared.confirmation)).rejects.toMatchObject({
      code: "edit_already_started"
    });
  });

  it("draws a pin stub away from the component and labels its end", async () => {
    const api = mockApi();
    const edits = new SchematicEdits(() => api);
    const p = await edits.prepare({
      projectUuid: PROJECT,
      operations: [
        { type: "placeComponent", ref: "R", lcsc: "C25804", x: 100, y: 200 },
        { type: "pinLabel", component: "R", pin: "2", net: "VBUS_SENSE", length: 20, marker: "label" }
      ]
    });
    const r: any = await edits.apply({ editId: p.editId }, p.confirmation);
    expect(r.status).toBe("applied");
    expect(api.sch_PrimitiveWire.create).toHaveBeenCalledWith([120, 200, 140, 200], "VBUS_SENSE");
    expect(api.sch_PrimitiveAttribute.createNetLabel).toHaveBeenCalledWith(140, 200, "VBUS_SENSE");
  });

  it("only deletes primitives it created", async () => {
    const api = mockApi();
    const edits = new SchematicEdits(() => api);
    await expect(
      edits.prepare({ projectUuid: PROJECT, operations: [{ type: "deleteCreated", primitiveIds: ["someone-elses"] }] })
    ).rejects.toMatchObject({ code: "delete_not_allowed" });
    const p = await edits.prepare({ projectUuid: PROJECT, operations: [{ type: "netLabel", x: 1, y: 2, net: "GND" }] });
    await edits.apply({ editId: p.editId }, p.confirmation);
    const r: any = edits.result({ editId: p.editId, full: true });
    const del = await edits.prepare({
      projectUuid: PROJECT,
      operations: [{ type: "deleteCreated", primitiveIds: r.createdIds.map((c: any) => c.primitiveId) }]
    });
    const d: any = await edits.apply({ editId: del.editId }, del.confirmation);
    expect(d.status).toBe("applied");
    expect(api.sch_PrimitiveAttribute.delete).toHaveBeenCalledWith([r.createdIds[0].primitiveId]);
  });

  it("stops at the first failing operation and reports partial", async () => {
    const api = mockApi({ sch_PrimitiveWire: { create: vi.fn(async () => undefined), delete: vi.fn() } });
    const edits = new SchematicEdits(() => api);
    const p = await edits.prepare({
      projectUuid: PROJECT,
      operations: [
        { type: "netLabel", x: 0, y: 0, net: "A" },
        { type: "wire", points: [0, 0, 10, 0] },
        { type: "netLabel", x: 10, y: 0, net: "B" }
      ]
    });
    const compact: any = await edits.apply({ editId: p.editId }, p.confirmation);
    expect(compact.status).toBe("partial");
    expect(compact.okCount).toBe(1);
    expect(compact.failures).toHaveLength(1);
    const r: any = edits.result({ editId: p.editId, full: true });
    expect(r.results).toHaveLength(2);
    expect(api.sch_PrimitiveAttribute.createNetLabel).toHaveBeenCalledTimes(1);
  });
});

describe("SchematicEdits call timeout", () => {
  it("fails an operation whose EasyEDA call never returns, reports what it created, and releases the lock", async () => {
    const api = mockApi({
      sch_PrimitiveAttribute: { createNetLabel: vi.fn(() => new Promise(() => {})), delete: vi.fn(async () => true) }
    });
    const edits = new SchematicEdits(() => api, undefined, 20);
    const p = await edits.prepare({
      projectUuid: PROJECT,
      operations: [
        { type: "placeComponent", ref: "R", lcsc: "C25804", x: 100, y: 200 },
        { type: "pinLabel", component: "R", pin: "1", net: "TEST_A", marker: "label" }
      ]
    });
    await edits.apply({ editId: p.editId }, p.confirmation);
    const r: any = edits.result({ editId: p.editId, full: true });
    expect(r.status).toBe("partial");
    expect(r.results[1].error).toMatch(/did not return/);
    expect(r.results[1].created.map((c: any) => c.kind)).toEqual(["wire"]);
    const next = await edits.prepare({
      projectUuid: PROJECT,
      operations: [{ type: "netLabel", x: 0, y: 0, net: "X" }]
    });
    expect(next.status).toBe("prepared");
  });
});

describe("SchematicEdits pinLabel port marker", () => {
  it("ends the stub with a BI net port rotated away from the part", async () => {
    const api = mockApi();
    const edits = new SchematicEdits(() => api);
    const p = await edits.prepare({
      projectUuid: PROJECT,
      operations: [
        { type: "placeComponent", ref: "R", lcsc: "C25804", x: 100, y: 200 },
        { type: "pinLabel", component: "R", pin: "1", net: "DRV_SDO" }
      ]
    });
    const r: any = await edits.apply({ editId: p.editId }, p.confirmation);
    expect(r.status).toBe("applied");
    expect(api.sch_PrimitiveWire.create).toHaveBeenCalledWith([80, 200, 60, 200], "DRV_SDO");
    expect(api.sch_PrimitiveComponent.createNetPort).toHaveBeenCalledWith("BI", "DRV_SDO", 60, 200, 180, false);
    expect(api.sch_PrimitiveAttribute.createNetLabel).not.toHaveBeenCalled();
  });
});

describe("SchematicEdits pin rotation and collisions", () => {
  it("uses pin rotation for the stub axis on a tall IC corner pin", async () => {
    const api = mockApi();
    api.sch_PrimitiveComponent.get = vi.fn(async (pid: string) => ({
      primitiveId: pid,
      designator: "U1",
      x: 700,
      y: 800
    }));
    api.sch_PrimitiveComponent.getAll = vi.fn(async () => [{ primitiveId: "u1", designator: "U1" }]);
    api.sch_PrimitiveComponent.getAllPinsByPrimitiveId = vi.fn(async () => [
      { pinNumber: "1", x: 645, y: 890, rotation: 180 },
      { pinNumber: "2", x: 645, y: 880, rotation: 180 }
    ]);
    const edits = new SchematicEdits(() => api);
    const p = await edits.prepare({
      projectUuid: PROJECT,
      operations: [{ type: "pinLabel", component: "U1", pin: "1", net: "CPL" }]
    });
    const r: any = await edits.apply({ editId: p.editId }, p.confirmation);
    expect(r.status).toBe("applied");
    expect(api.sch_PrimitiveWire.create).toHaveBeenCalledWith([645, 890, 625, 890], "CPL");
  });

  it("refuses a stub that would touch another pin of the same part", async () => {
    const api = mockApi();
    api.sch_PrimitiveComponent.getAllPinsByPrimitiveId = vi.fn(async () => [
      { pinNumber: "1", x: 80, y: 200, rotation: 90 },
      { pinNumber: "2", x: 80, y: 210, rotation: 90 }
    ]);
    const edits = new SchematicEdits(() => api);
    const p = await edits.prepare({
      projectUuid: PROJECT,
      operations: [
        { type: "placeComponent", ref: "R", lcsc: "C25804", x: 100, y: 200 },
        { type: "pinLabel", component: "R", pin: "1", net: "X" }
      ]
    });
    const r: any = await edits.apply({ editId: p.editId }, p.confirmation);
    expect(r.status).toBe("partial");
    expect(r.failures[0].error).toMatch(/would touch pin 2/);
    expect(api.sch_PrimitiveWire.create).not.toHaveBeenCalled();
  });
});

describe("SchematicEdits replaceComponent", () => {
  it("places the new device at the old position, deletes the old part and keeps the designator", async () => {
    const api = mockApi();
    api.sch_PrimitiveComponent.get = vi.fn(async (pid: string) => ({
      primitiveId: pid,
      designator: "R1",
      x: 100,
      y: 200,
      rotation: 90,
      mirror: false
    }));
    const edits = new SchematicEdits(() => api);
    const p = await edits.prepare({
      projectUuid: PROJECT,
      operations: [{ type: "replaceComponent", component: "R1", lcsc: "C25804" }]
    });
    const r: any = await edits.apply({ editId: p.editId }, p.confirmation);
    expect(r.status).toBe("applied");
    expect(api.sch_PrimitiveComponent.create).toHaveBeenCalledWith(
      expect.anything(),
      100,
      200,
      undefined,
      90,
      false,
      true,
      true
    );
    expect(api.sch_PrimitiveComponent.delete).toHaveBeenCalledWith(["c1"]);
    expect(api.sch_PrimitiveComponent.modify).toHaveBeenCalledWith(expect.any(String), { designator: "R1" });
  });
});

describe("SchematicEdits removePinStub", () => {
  function stubApi(wires: any[], extraComps: any[] = []) {
    const api = mockApi();
    api.sch_PrimitiveComponent.getAll = vi.fn(async () => [
      { primitiveId: "c1", designator: "R1", componentType: "part" },
      ...extraComps
    ]);
    api.sch_PrimitiveWire.getAll = vi.fn(async () => wires);
    return api;
  }

  it("deletes the stub wire and the port at its far end", async () => {
    const api = stubApi(
      [{ primitiveId: "w1", net: "GND", line: [80, 200, 60, 200] }],
      [{ primitiveId: "p1", componentType: "netport", x: 60, y: 200, net: "GND" }]
    );
    const edits = new SchematicEdits(() => api);
    const p = await edits.prepare({
      projectUuid: PROJECT,
      operations: [{ type: "removePinStub", component: "R1", pin: "1", expectNet: "GND" }]
    });
    const r: any = await edits.apply({ editId: p.editId }, p.confirmation);
    expect(r.status).toBe("applied");
    expect(api.sch_PrimitiveComponent.delete).toHaveBeenCalledWith(["p1"]);
    expect(api.sch_PrimitiveWire.delete).toHaveBeenCalledWith(["w1"]);
  });

  it("refuses when the stub carries another net or another wire joins it", async () => {
    for (const wires of [
      [{ primitiveId: "w1", net: "VBUS", line: [80, 200, 60, 200] }],
      [
        {
          primitiveId: "w1",
          net: "GND",
          line: [
            [80, 200],
            [60, 200]
          ]
        },
        { primitiveId: "w2", net: "GND", line: [70, 200, 70, 300] }
      ]
    ]) {
      const api = stubApi(wires);
      const edits = new SchematicEdits(() => api);
      const p = await edits.prepare({
        projectUuid: PROJECT,
        operations: [{ type: "removePinStub", component: "R1", pin: "1", expectNet: "GND" }]
      });
      const r: any = await edits.apply({ editId: p.editId }, p.confirmation);
      expect(r.status).toBe("failed");
      expect(api.sch_PrimitiveWire.delete).not.toHaveBeenCalled();
    }
  });
});

describe("SchematicEdits PCB operations", () => {
  function pcbApi() {
    const api = mockApi();
    api.dmt_SelectControl.getCurrentDocumentInfo = vi.fn(async () => ({
      documentType: 3,
      uuid: "pcb1",
      parentProjectUuid: PROJECT,
      tabId: "tabp"
    }));
    api.pcb_Layer = { setTheNumberOfCopperLayers: vi.fn(async () => true) };
    api.pcb_MathPolygon = { createPolygon: vi.fn((src: unknown) => ({ src })) };
    api.pcb_PrimitivePolyline = {
      create: vi.fn(async () => ({ primitiveId: "poly1" })),
      delete: vi.fn(async () => true)
    };
    api.pcb_PrimitivePad = { create: vi.fn(async () => ({ primitiveId: "pad1" })), delete: vi.fn(async () => true) };
    api.pcb_PrimitiveComponent = {
      getAll: vi.fn(async () => [{ primitiveId: "u1", designator: "U601" }]),
      modify: vi.fn(async (_id: string, p: any) => ({ primitiveId: "u1", ...p }))
    };
    return api;
  }

  it("refuses PCB operations on a schematic page", async () => {
    const edits = new SchematicEdits(() => mockApi());
    await expect(
      edits.prepare({ projectUuid: PROJECT, operations: [{ type: "setCopperLayers", count: 4 }] })
    ).rejects.toMatchObject({ code: "wrong_document" });
  });

  it("sets layers, draws the outline in mil, moves a part and adds a plated hole", async () => {
    const api = pcbApi();
    const edits = new SchematicEdits(() => api);
    const p = await edits.prepare({
      projectUuid: PROJECT,
      operations: [
        { type: "setCopperLayers", count: 4 },
        { type: "boardOutline", x: 0, y: 0, width: 160, height: 110, cornerRadius: 2 },
        { type: "moveComponent", component: "U601", x: 25.4, y: 2.54, rotation: 90, side: "top" },
        { type: "mountingHole", x: 4, y: 4, holeDiameter: 3.2, padDiameter: 6, net: "GND" }
      ]
    });
    const r: any = await edits.apply({ editId: p.editId }, p.confirmation);
    expect(r.status).toBe("applied");
    expect(api.pcb_Layer.setTheNumberOfCopperLayers).toHaveBeenCalledWith(4);
    expect(api.pcb_MathPolygon.createPolygon).toHaveBeenCalledWith(["R", 0, 0, 6299.213, 4330.709, 0, 78.74]);
    expect(api.pcb_PrimitiveComponent.modify).toHaveBeenCalledWith("u1", { x: 1000, y: 100, rotation: 90, layer: 1 });
    expect(api.pcb_PrimitivePad.create).toHaveBeenCalledWith(
      12,
      "MH",
      157.48,
      157.48,
      0,
      ["ELLIPSE", 236.22, 236.22],
      "GND",
      ["ROUND", 125.984, 125.984],
      0,
      0,
      0,
      true
    );
  });
});

describe("SchematicEdits PCB outline/hole removal", () => {
  it("deletes only outline-layer polylines and MH pads", async () => {
    const api = mockApi();
    api.dmt_SelectControl.getCurrentDocumentInfo = vi.fn(async () => ({
      documentType: 3,
      uuid: "pcb1",
      parentProjectUuid: PROJECT,
      tabId: "tabp"
    }));
    api.pcb_PrimitivePolyline = {
      getAll: vi.fn(async () => [{ primitiveId: "o1", layer: 11 }]),
      delete: vi.fn(async () => true)
    };
    api.pcb_PrimitivePad = {
      getAll: vi.fn(async () => [
        { primitiveId: "h1", padNumber: "MH" },
        { primitiveId: "p1", padNumber: "1" }
      ]),
      delete: vi.fn(async () => true)
    };
    const edits = new SchematicEdits(() => api);
    const p = await edits.prepare({
      projectUuid: PROJECT,
      operations: [{ type: "removeBoardOutline" }, { type: "removeMountingHoles" }]
    });
    const r: any = await edits.apply({ editId: p.editId }, p.confirmation);
    expect(r.status).toBe("applied");
    expect(api.pcb_PrimitivePolyline.getAll).toHaveBeenCalledWith(undefined, 11);
    expect(api.pcb_PrimitivePolyline.delete).toHaveBeenCalledWith(["o1"]);
    expect(api.pcb_PrimitivePad.delete).toHaveBeenCalledWith(["h1"]);
  });
});

describe("SchematicEdits PCB routing primitives", () => {
  it("creates a pour, a track and a via in mil on the right layers", async () => {
    const api = mockApi();
    api.dmt_SelectControl.getCurrentDocumentInfo = vi.fn(async () => ({
      documentType: 3,
      uuid: "pcb1",
      parentProjectUuid: PROJECT,
      tabId: "tabp"
    }));
    api.pcb_MathPolygon = {
      createPolygon: vi.fn((src: unknown) => ({ src })),
      createComplexPolygon: vi.fn((src: unknown) => ({ complex: src }))
    };
    api.pcb_PrimitivePour = {
      create: vi.fn(async () => ({ primitiveId: "pour1" })),
      getAll: vi.fn(async () => []),
      delete: vi.fn(async () => true)
    };
    api.pcb_PrimitiveLine = { create: vi.fn(async () => ({ primitiveId: "l1" })) };
    api.pcb_PrimitiveVia = { create: vi.fn(async () => ({ primitiveId: "v1" })) };
    const edits = new SchematicEdits(() => api);
    const p = await edits.prepare({
      projectUuid: PROJECT,
      operations: [
        { type: "pour", net: "GND", layer: "inner1", points: [0, 0, 25.4, 0, 25.4, 25.4], name: "CDO_GND_L2" },
        { type: "track", net: "SNA_M0", layer: "top", points: [0, 0, 2.54, 0, 2.54, 2.54], width: 0.254 },
        { type: "via", net: "GND", x: 2.54, y: 2.54 }
      ]
    });
    const r: any = await edits.apply({ editId: p.editId }, p.confirmation);
    expect(r.status).toBe("applied");
    expect(api.pcb_MathPolygon.createPolygon).toHaveBeenCalledWith([0, 0, "L", 1000, 0, 1000, 1000]);
    expect(api.pcb_PrimitivePour.create).toHaveBeenCalledWith(
      "GND",
      15,
      expect.anything(),
      "solid",
      false,
      "CDO_GND_L2",
      1
    );
    expect(api.pcb_PrimitiveLine.create).toHaveBeenCalledTimes(2);
    expect(api.pcb_PrimitiveLine.create).toHaveBeenCalledWith("SNA_M0", 1, 0, 0, 100, 0, 10);
    expect(api.pcb_PrimitiveVia.create).toHaveBeenCalledWith("GND", 100, 100, 11.811, 23.622);
  });
});
