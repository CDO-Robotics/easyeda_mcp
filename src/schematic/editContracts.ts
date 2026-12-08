import * as z from "zod/v4";

// Schematic coordinates are EasyEDA Pro editor units (10 mil).
const Coord = z.number().finite().min(-1_000_000).max(1_000_000);
const Rotation = z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]);
const NetName = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9_+\-./#]+$/, "Net names: letters, digits and _+-./#");
const Ref = z.string().trim().min(1).max(64);
const Lcsc = z.string().regex(/^C\d+$/i);
const Mm = z.number().finite().min(-2000).max(2000);
const PropValue = z.union([z.string().max(500), z.number().finite(), z.boolean()]);

const ComponentProperties = z.strictObject({
  designator: z.string().max(64).optional(),
  name: z.string().max(200).optional(),
  manufacturer: z.string().max(200).optional(),
  manufacturerId: z.string().max(200).optional(),
  supplier: z.string().max(200).optional(),
  supplierId: z.string().max(200).optional(),
  x: Coord.optional(),
  y: Coord.optional(),
  rotation: Rotation.optional(),
  mirror: z.boolean().optional(),
  otherProperty: z.record(z.string().max(100), PropValue).optional()
});

export const SchematicOperationSchema = z.discriminatedUnion("type", [
  z
    .strictObject({
      type: z.literal("placeComponent"),
      ref: Ref.describe("Local name for this part, usable by later operations in the same edit"),
      lcsc: Lcsc.optional(),
      device: z.strictObject({ libraryUuid: z.string().min(1), uuid: z.string().min(1) }).optional(),
      x: Coord,
      y: Coord,
      rotation: Rotation.optional(),
      mirror: z.boolean().optional(),
      subPart: z.string().max(64).optional(),
      designator: z.string().max(64).optional()
    })
    .refine((op) => Boolean(op.lcsc) !== Boolean(op.device), "Give exactly one of lcsc or device"),
  z.strictObject({
    type: z.literal("wire"),
    points: z
      .array(Coord)
      .min(4)
      .max(200)
      .refine((p) => p.length % 2 === 0, "points are x,y pairs"),
    net: NetName.optional()
  }),
  z.strictObject({ type: z.literal("netLabel"), x: Coord, y: Coord, net: NetName }),
  z.strictObject({
    type: z.literal("netFlag"),
    kind: z.enum(["Power", "Ground", "AnalogGround", "ProtectGround"]),
    net: NetName,
    x: Coord,
    y: Coord,
    rotation: Rotation.optional()
  }),
  z.strictObject({
    type: z.literal("netPort"),
    direction: z.enum(["IN", "OUT", "BI"]),
    net: NetName,
    x: Coord,
    y: Coord,
    rotation: Rotation.optional()
  }),
  z.strictObject({
    type: z.literal("pinLabel"),
    component: Ref.describe("A ref placed earlier in this edit, or an existing designator such as U1"),
    pin: z.string().trim().min(1).max(32).describe("Pin number, or pin name if no number matches"),
    net: NetName,
    length: z.number().finite().min(5).max(200).default(20).describe("Stub length in editor units (10 mil)"),
    marker: z
      .enum(["port", "label", "none"])
      .default("port")
      .describe(
        "Visible name at the stub end: 'port' = BI net port (works on 3.2), 'label' = net label (createNetLabel hangs on EasyEDA Pro 3.2.209), 'none' = named wire only"
      )
  }),
  z.strictObject({ type: z.literal("modifyComponent"), component: Ref, properties: ComponentProperties }),
  z.strictObject({
    type: z.literal("replaceComponent"),
    component: Ref.describe("Existing designator to swap, e.g. R205"),
    lcsc: Lcsc.describe(
      "New library device; placed at the same x/y/rotation/mirror with the same designator, then the old part is deleted"
    )
  }),
  z.strictObject({
    type: z.literal("deleteCreated"),
    primitiveIds: z
      .array(z.string().min(1))
      .min(1)
      .max(500)
      .describe("Only primitives created by earlier schematic edits in this extension session")
  }),
  z.strictObject({
    type: z.literal("removePinStub"),
    component: Ref.describe("Existing designator, e.g. U601"),
    pin: z.string().trim().min(1).max(32).describe("Pin number, or pin name if no number matches"),
    expectNet: NetName.describe("Net the stub must carry; refused otherwise")
  }),
  z.strictObject({ type: z.literal("createPage"), name: z.string().trim().min(1).max(100) }),
  // ---- PCB operations (active document must be a PCB). Coordinates in millimetres, converted to mil for the API. ----
  z.strictObject({
    type: z.literal("setCopperLayers"),
    count: z.union([z.literal(2), z.literal(4), z.literal(6), z.literal(8)])
  }),
  z
    .strictObject({
      type: z.literal("boardOutline"),
      x: Mm,
      y: Mm,
      width: z.number().finite().positive().max(1000),
      height: z.number().finite().positive().max(1000),
      cornerRadius: z.number().finite().min(0).max(50).default(0)
    })
    .describe("Rectangle on the board-outline layer; x/y is one corner, as given to the EasyEDA polygon 'R' form"),
  z
    .strictObject({
      type: z.literal("pour"),
      net: NetName,
      layer: z.enum(["top", "bottom", "inner1", "inner2", "inner3", "inner4"]),
      points: z
        .array(Mm)
        .min(6)
        .max(400)
        .refine((p) => p.length % 2 === 0, "points are x,y pairs"),
      name: z.string().trim().min(1).max(60),
      priority: z.number().int().min(1).max(100).default(1),
      fill: z.enum(["solid", "grid45", "grid"]).default("solid")
    })
    .describe("Copper pour polygon (mm) on a copper layer for one net"),
  z
    .strictObject({
      type: z.literal("region"),
      layer: z.enum(["top", "bottom", "inner1", "inner2", "inner3", "inner4", "multi"]),
      points: z
        .array(Mm)
        .min(6)
        .max(400)
        .refine((p) => p.length % 2 === 0, "points are x,y pairs"),
      name: z.string().trim().min(1).max(60),
      rules: z
        .array(z.enum(["noComponents", "noWires", "noFills", "noPours", "noInnerElectrical", "followRegionRule"]))
        .min(1)
    })
    .describe("Region polygon (mm): keepout (noWires etc.) or a named rule region (followRegionRule)"),
  z
    .strictObject({ type: z.literal("removeRegions"), namePrefix: z.string().trim().min(3).max(60) })
    .describe("Deletes regions whose name starts with namePrefix"),
  z
    .strictObject({ type: z.literal("removePours"), namePrefix: z.string().trim().min(3).max(60) })
    .describe("Deletes pours whose name starts with namePrefix"),
  z
    .strictObject({
      type: z.literal("movePours"),
      fromLayer: z.enum(["top", "bottom", "inner1", "inner2", "inner3", "inner4"]),
      toLayer: z.enum(["top", "bottom", "inner1", "inner2", "inner3", "inner4"]),
      namePrefix: z.string().trim().max(60).optional()
    })
    .describe(
      "Moves every pour on fromLayer (optionally only names starting with namePrefix) to toLayer; the result lists all pours (name, net, layer) before the move"
    ),
  z
    .strictObject({
      type: z.literal("track"),
      net: NetName,
      layer: z.enum(["top", "bottom", "inner1", "inner2", "inner3", "inner4"]),
      points: z
        .array(Mm)
        .min(4)
        .max(400)
        .refine((p) => p.length % 2 === 0, "points are x,y pairs"),
      width: z.number().finite().min(0.1).max(10)
    })
    .describe("Track segments (mm) between consecutive points"),
  z.strictObject({
    type: z.literal("via"),
    net: NetName,
    x: Mm,
    y: Mm,
    drill: z.number().finite().min(0.2).max(3).default(0.3),
    diameter: z.number().finite().min(0.4).max(5).default(0.6)
  }),
  z
    .strictObject({ type: z.literal("removeNetCopper"), net: NetName, confirmNet: NetName })
    .describe("Deletes all tracks and vias of one net (pads and pours untouched)"),
  z
    .strictObject({ type: z.literal("removeBoardOutline") })
    .describe("Deletes every polyline on the board-outline layer"),
  z.strictObject({ type: z.literal("removeMountingHoles") }).describe("Deletes free (non-footprint) pads numbered MH"),
  z.strictObject({
    type: z.literal("moveComponent"),
    component: Ref.describe("Existing PCB designator, e.g. U601"),
    x: Mm,
    y: Mm,
    rotation: z.number().finite().min(-360).max(360).optional(),
    side: z.enum(["top", "bottom"]).optional()
  }),
  z.strictObject({
    type: z.literal("mountingHole"),
    x: Mm,
    y: Mm,
    holeDiameter: z.number().finite().positive().max(10),
    padDiameter: z.number().finite().positive().max(15),
    net: NetName.optional(),
    plated: z.boolean().default(true)
  }),
  z
    .strictObject({ type: z.literal("rebuildPours"), namePrefix: z.string().trim().max(60).optional() })
    .describe(
      "Background job: rebuilds the copper fill of every pour (or those whose name starts with namePrefix); poll the edit result"
    ),
  z
    .strictObject({
      type: z.literal("autoRoute"),
      layers: z
        .array(z.enum(["top", "bottom", "inner1", "inner2", "inner3", "inner4"]))
        .min(1)
        .max(6),
      ignoreNets: z.array(NetName).max(600).default([]),
      routingNets: z.array(NetName).max(600).optional(),
      existing: z.enum(["keep", "remove"]).default("keep"),
      optimization: z.enum(["completion", "faster"]).default("completion"),
      corner: z.enum(["45", "90"]).default("45")
    })
    .describe("Background job: EasyEDA auto router on the given layers; poll the edit result for routed/failed nets"),
  z
    .strictObject({ type: z.literal("runDrc"), maxItems: z.number().int().min(0).max(5000).default(1500) })
    .describe("Background job: full PCB DRC; the result holds the error count and up to maxItems raw error records"),
  z.strictObject({ type: z.literal("saveDocument"), confirmSave: z.literal("SAVE") }).describe("Saves the active PCB"),
  z
    .strictObject({
      type: z.literal("removeTracks"),
      net: NetName,
      layer: z.enum(["top", "bottom", "inner1", "inner2", "inner3", "inner4"]),
      segments: z.array(z.array(Mm).length(4)).min(1).max(200),
      tolerance: z.number().finite().min(0.001).max(0.2).default(0.02)
    })
    .describe(
      "Deletes the track segments of one net on one layer whose end points match [x1,y1,x2,y2] (mm, either direction)"
    ),
  z
    .strictObject({ type: z.literal("removeArcs"), net: NetName, confirmNet: NetName })
    .describe("Deletes every arc of one net"),
  z
    .strictObject({
      type: z.literal("removeVias"),
      net: NetName,
      points: z.array(z.array(Mm).length(2)).min(1).max(300),
      tolerance: z.number().finite().min(0.001).max(0.2).default(0.02)
    })
    .describe("Deletes one via of the net at each [x,y] (mm); nothing is deleted if any point has no via"),
  z
    .strictObject({
      type: z.literal("maskFill"),
      side: z.enum(["top", "bottom"]),
      points: z
        .array(Mm)
        .min(6)
        .max(400)
        .refine((p) => p.length % 2 === 0, "points are x,y pairs"),
      layerId: z.number().int().min(1).max(100).optional()
    })
    .describe(
      "Solder-mask opening: a fill polygon (mm) on the top or bottom solder-mask layer (exposed copper where it overlaps copper)"
    ),
  z
    .strictObject({
      type: z.literal("removeMaskFills"),
      side: z.enum(["top", "bottom"]),
      layerId: z.number().int().min(1).max(100).optional()
    })
    .describe("Deletes every fill on the top or bottom solder-mask layer"),
  z
    .strictObject({
      type: z.literal("silkText"),
      side: z.enum(["top", "bottom"]).default("top"),
      text: z.string().min(1).max(120),
      x: Mm,
      y: Mm,
      size: z.number().finite().min(0.5).max(10).default(1.2),
      lineWidth: z.number().finite().min(0.1).max(1).default(0.15),
      rotation: z.number().finite().min(-360).max(360).default(0),
      align: z.enum(["center", "left", "right"]).default("center"),
      mirror: z.boolean().optional(),
      reverse: z.boolean().optional()
    })
    .describe(
      "Silkscreen text (mm; size = text height, align is the anchor at x,y, vertically centred). EasyEDA mirrors bottom-layer text itself; mirror/reverse pass straight to pcb_PrimitiveString.create (default false)"
    ),
  z
    .strictObject({
      type: z.literal("removeSilkText"),
      side: z.enum(["top", "bottom"]).default("top"),
      texts: z.array(z.string().min(1).max(120)).min(1).max(300)
    })
    .describe(
      "Deletes free silkscreen strings on that side whose text exactly matches one of texts (component designators untouched)"
    )
]);

export const PCB_OPERATION_TYPES = [
  "setCopperLayers",
  "boardOutline",
  "removeBoardOutline",
  "removeMountingHoles",
  "moveComponent",
  "mountingHole",
  "pour",
  "removePours",
  "movePours",
  "region",
  "removeRegions",
  "track",
  "via",
  "removeNetCopper",
  "rebuildPours",
  "autoRoute",
  "runDrc",
  "saveDocument",
  "removeTracks",
  "removeArcs",
  "removeVias",
  "maskFill",
  "removeMaskFills",
  "silkText",
  "removeSilkText"
] as const;
export const mmToMil = (mm: number): number => Math.round((mm / 0.0254) * 1000) / 1000;

export const SchematicEditInputSchema = {
  projectUuid: z
    .string()
    .min(8)
    .describe(
      "Must equal the active document's project UUID (easyeda_get_context). Writes are refused for any other project."
    ),
  operations: z.array(SchematicOperationSchema).min(1).max(300)
};

export const SchematicEditQuerySchema = z.strictObject({ editId: z.string().uuid() });
export type SchematicOperation = z.infer<typeof SchematicOperationSchema>;
export const schematicConfirmation = (editId: string): string => `CONFIRM editSchematic ${editId}`;
