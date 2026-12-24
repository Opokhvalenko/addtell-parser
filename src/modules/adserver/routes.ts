import type { Multipart, MultipartFile } from "@fastify/multipart";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { escapeHtml } from "../../utils/escape-html.js";
import { countCollection } from "../../utils/mongo-count.js";
import { IMPRESSION_COLLECTION } from "../../utils/mongo-ttl.js";
import { createThrottledCountLog } from "../../utils/throttled-log.js";
import { type BudgetSkipReason, createWriteBudget } from "../../utils/write-budget.js";
import { isCapped } from "./pipeline/frequencyCap.js";
import { impressionRepo } from "./repo/impressionRepo.js";
import {
  type LineItemBody,
  LineItemParams,
  LineItemPatchBody,
  lineItemBodySchema,
  OwnLineItem,
  OwnLineItemList,
  SIZE_PATTERN,
} from "./schemas.js";
import { createLineItem } from "./service/create.js";
import { deleteOwnLineItem, listOwnLineItems, setLineItemActive } from "./service/manage.js";
import { pickLineItem } from "./service/pick.js";
import type { BidQuery, SizeKey } from "./types.js";
import { parseSizeKey } from "./util/size.js";
import { assertMatches, formNumber, normalizeGeo, parseSizesList } from "./utils/validate.js";

const BidQuerySchema = {
  type: "object",
  required: ["size"],
  properties: {
    size: { type: "string", pattern: SIZE_PATTERN },
    geo: { type: "string", minLength: 2, maxLength: 8 },
    type: { type: "string" },
    floorCpm: { type: "number", minimum: 0 },
  },
  additionalProperties: false,
} as const;

type ReqWithUid = FastifyRequest & { uid?: string };
const ANONYMOUS_UID = "anon";
const CREATE_WINDOW = "1 minute";
const NOT_FOUND = "Line item not found";

const AD_TYPES = ["banner", "video", "native"] as const;
type AdType = (typeof AD_TYPES)[number];

function isAdType(x: string): x is AdType {
  return (AD_TYPES as readonly string[]).includes(x);
}

function parseAdType(value: unknown): AdType {
  const normalized = String(value ?? "").toLowerCase();
  if (isAdType(normalized)) return normalized;
  return "banner";
}

/** The form's text fields as a line item body; the schema then checks it like a JSON body. */
export function formToBody(fields: Record<string, string | undefined>): Record<string, unknown> {
  const body: Record<string, unknown> = {
    name: fields.name ?? "",
    sizes: parseSizesList(fields.sizes ?? ""),
    adType: fields.adType?.trim().toLowerCase() ?? "",
    geo: normalizeGeo(fields.geo),
  };
  const optional = {
    minCpm: formNumber(fields.minCpm),
    maxCpm: formNumber(fields.maxCpm),
    frequencyPerDay: formNumber(fields.frequencyPerDay),
    creativeId: fields.creativeId?.trim() || undefined,
    // A browser sends a textarea's line breaks as CRLF: count them as typed (one character each),
    // as the form's counter and maxlength do
    html: fields.html?.replace(/\r\n?/g, "\n").trim() || undefined,
  };
  for (const [key, value] of Object.entries(optional)) {
    if (value !== undefined) body[key] = value;
  }
  return body;
}

const routes: FastifyPluginAsync = async (app) => {
  const lineItemBody = lineItemBodySchema(app.config.MAX_LINE_ITEM_CPM);
  // Creations write to the database (images included): a lower limit than reads
  const createLimit = { max: app.config.AD_CREATE_RATE_LIMIT_MAX, timeWindow: CREATE_WINDOW };
  const ownerOf = (req: FastifyRequest) => (req.user as { id: string }).id;
  /** The signed-in viewer's id; a guest (no or expired session) has none. */
  const viewerIdOf = async (req: FastifyRequest): Promise<string | undefined> => {
    if (!(await app.verifyAccess(req))) return undefined;
    return ownerOf(req);
  };
  // One budget for every visitor: an anonymous bid must not grow the collection without a bound
  const impressionBudget = createWriteBudget({
    perMinute: app.config.IMPRESSION_GLOBAL_PER_MINUTE,
    maxStored: app.config.IMPRESSION_MAX_STORED,
    countStored: () => countCollection(app.prisma, IMPRESSION_COLLECTION),
    onCountError: (err) =>
      app.log.error({ err }, "adserver: could not count stored impressions, none stored"),
  });
  const logSkipped = createThrottledCountLog<BudgetSkipReason>({
    log: app.log,
    message: "adserver: impressions served but not stored",
    field: "skipped",
  });
  /**
   * Stores the impression of a capped line item while the budget allows. Beyond it the ad is
   * still served: its frequency cap is best-effort until the budget has room again.
   */
  const recordImpression = async (
    uid: string,
    lineItem: { id: string; frequencyPerDay: number | null },
  ) => {
    // An uncapped line item never reads its impressions: nothing to store, no budget spent
    if (!isCapped(lineItem)) return;
    const { accepted, reason } = await impressionBudget.take(1);
    if (accepted === 1) {
      await impressionRepo(app).add(uid, lineItem.id);
      return;
    }
    if (!reason) return;
    // Read at request time: the metrics plugin registers after this one
    app.metrics?.impressionSkipCounter.inc({ reason });
    logSkipped(reason, 1);
  };

  app.get(
    "/bid",
    {
      // A HEAD route would run the handler (and store an impression) under its own rate-limit
      // counter: one IP would get twice the writes the impression budget is sized for
      exposeHeadRoute: false,
      schema: { querystring: BidQuerySchema },
      // Called anonymously by publisher pages
      config: { public: true, rateLimit: { max: 120 } },
    },
    async (req, reply) => {
      const query = req.query as Partial<BidQuery>;
      // Only the server-signed cookie: an id from the query would let a client spend
      // (or reset) someone else's frequency cap
      const uid = (req as ReqWithUid).uid ?? ANONYMOUS_UID;
      // Optional on this public route: a signed-in owner also gets their own line items.
      // An expired or missing session is simply a guest
      const viewerId = await viewerIdOf(req);

      const lineItem = await pickLineItem(app, {
        size: getSizeKey(query.size),
        geo: getGeo(query.geo),
        type: parseAdType(query.type),
        uid,
        floorCpm: getFloor(query.floorCpm),
        viewerId,
      });
      if (!lineItem) return reply.code(204).send();

      await recordImpression(uid, lineItem);

      const { w, h } = getCreativeSize(lineItem);
      return {
        lineItemId: lineItem.id,
        cpm: resolveCpm(lineItem),
        w,
        h,
        adm: getAdMarkup(lineItem, w, h),
        adomain: [],
        ttl: 300,
        cur: "USD",
      };
    },
  );

  app.get(
    "/adserver/line-items",
    { schema: { response: { 200: OwnLineItemList } } },
    async (req) => ({ items: await listOwnLineItems(app, ownerOf(req)) }),
  );

  app.patch<{ Params: LineItemParams; Body: LineItemPatchBody }>(
    "/adserver/line-items/:id",
    { schema: { params: LineItemParams, body: LineItemPatchBody, response: { 200: OwnLineItem } } },
    async (req) => {
      const item = await setLineItemActive(app, ownerOf(req), req.params.id, req.body.active);
      // Same answer for "does not exist" and "belongs to someone else"
      if (!item) throw app.httpErrors.notFound(NOT_FOUND);
      return item;
    },
  );

  app.delete<{ Params: LineItemParams }>(
    "/adserver/line-items/:id",
    { schema: { params: LineItemParams } },
    async (req, reply) => {
      if (!(await deleteOwnLineItem(app, ownerOf(req), req.params.id))) {
        throw app.httpErrors.notFound(NOT_FOUND);
      }
      return reply.code(204).send();
    },
  );

  app.post<{ Body: LineItemBody }>(
    "/adserver/line-items",
    { schema: { body: lineItemBody }, config: { rateLimit: createLimit } },
    async (req, reply) => {
      const { id } = await createLineItem(app, ownerOf(req), req.body);
      return reply.code(201).send({ id });
    },
  );

  // Form submit from the "Create ad" page (multipart: optional image file)
  app.post("/ads/lineitems", { config: { rateLimit: createLimit } }, async (req, reply) => {
    if (!req.isMultipart()) throw app.httpErrors.badRequest("multipart/form-data required");

    const fields: Record<string, string | undefined> = {};
    let image: Buffer | null = null;
    const isFile = (part: Multipart | MultipartFile): part is MultipartFile => part.type === "file";
    for await (const part of req.parts() as AsyncIterableIterator<Multipart | MultipartFile>) {
      if (isFile(part)) {
        // The client's file name and MIME type are ignored: the bytes decide the type
        image = await part.toBuffer();
      } else {
        fields[part.fieldname] = String(part.value ?? "");
      }
    }

    // Same rules as the JSON route: no unknown ad type turned into a banner, same bounds
    const body = formToBody(fields);
    assertMatches(lineItemBody, body);
    const { id } = await createLineItem(app, ownerOf(req), {
      ...body,
      image: nonEmpty(image),
    });
    return reply.code(201).send({ id });
  });
};

/** An empty file part (a file input left blank) counts as no image. */
function nonEmpty(image: Buffer | null): Buffer | null {
  if (!image || image.length === 0) return null;
  return image;
}

function getGeo(queryGeo: unknown): string | undefined {
  if (queryGeo !== undefined && queryGeo !== null) {
    return String(queryGeo).toUpperCase();
  }
  return undefined;
}

function getFloor(queryFloor: unknown): number | undefined {
  if (queryFloor !== undefined && queryFloor !== null) {
    const n = Number(queryFloor);
    if (!Number.isNaN(n)) return n;
  }
  return undefined;
}

function getSizeKey(querySize: unknown): SizeKey {
  if (querySize && typeof querySize === "string") {
    return querySize.toLowerCase() as SizeKey;
  }
  return "300x250";
}

type SizedLineItem = {
  sizes?: string[];
  creative: { width?: number | null; height?: number | null };
};

/** The size to draw the ad at: the first listed size, else the creative's own, else "0x0". */
export function slotSizeKey(lineItem: SizedLineItem): string | undefined {
  if (Array.isArray(lineItem.sizes) && lineItem.sizes.length > 0) return lineItem.sizes[0];
  const { width, height } = lineItem.creative;
  if ((width ?? 0) > 0 && (height ?? 0) > 0) return `${width}x${height}`;
  return "0x0";
}

function getCreativeSize(lineItem: SizedLineItem) {
  let w = 0;
  let h = 0;

  const sizeKey = slotSizeKey(lineItem);

  try {
    const parsed = parseSizeKey(sizeKey || "300x250");
    w = parsed.w;
    h = parsed.h;
  } catch {
    if ((lineItem.creative.width ?? 0) > 0 && (lineItem.creative.height ?? 0) > 0) {
      w = lineItem.creative.width as number;
      h = lineItem.creative.height as number;
    } else {
      w = 300;
      h = 250;
    }
  }

  return { w, h };
}

/**
 * The `adm` of a bid: an HTML creative as stored (sanitized on save), else an image tag. The
 * image URL is escaped for the attribute: today it is always `/api/creative-images/<uuid>`
 * (`isServableCreative`), so this guards a later source of URLs, not a live one.
 */
export function getAdMarkup(
  lineItem: { creative: { html?: string | null; url?: string | null } },
  w: number,
  h: number,
): string {
  if (lineItem.creative.html && lineItem.creative.html.length > 0) {
    return lineItem.creative.html;
  }
  if (lineItem.creative.url && lineItem.creative.url.length > 0) {
    return `<img src="${escapeHtml(lineItem.creative.url)}" width="${w}" height="${h}" alt="">`;
  }
  return "";
}

function resolveCpm(lineItem: { minCpm?: number | null; maxCpm?: number | null }): number {
  if (typeof lineItem.maxCpm === "number") return lineItem.maxCpm;
  if (typeof lineItem.minCpm === "number") return lineItem.minCpm;
  return 0;
}

export default routes;
