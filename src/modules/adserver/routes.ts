import type { Multipart, MultipartFile } from "@fastify/multipart";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { errorResponses, noContent } from "../../utils/api-docs.js";
import { countCollection } from "../../utils/mongo-count.js";
import { IMPRESSION_COLLECTION } from "../../utils/mongo-ttl.js";
import { createThrottledCountLog } from "../../utils/throttled-log.js";
import { type BudgetSkipReason, createWriteBudget } from "../../utils/write-budget.js";
import { isCapped } from "./pipeline/frequencyCap.js";
import { bidPipeline } from "./pipeline/index.js";
import { impressionRepo } from "./repo/impressionRepo.js";
import {
  BidResponse,
  CreatedLineItem,
  GEO_CODE_PATTERN,
  type LineItemBody,
  LineItemParams,
  LineItemPatchBody,
  lineItemBodySchema,
  OwnLineItem,
  OwnLineItemList,
  SIZE_PATTERN,
} from "./schemas.js";
import { getAdMarkup, getCreativeSize, resolveCpm } from "./service/bid-response.js";
import { createLineItem } from "./service/create.js";
import { deleteOwnLineItem, listOwnLineItems, setLineItemActive } from "./service/manage.js";
import { pickLineItem } from "./service/pick.js";
import type { BidQuery, SizeKey } from "./types.js";
import {
  assertMatches,
  badRequest,
  formNumber,
  normalizeGeo,
  parseSizesList,
} from "./utils/validate.js";

const BidQuerySchema = {
  type: "object",
  required: ["size"],
  properties: {
    size: { type: "string", pattern: SIZE_PATTERN },
    geo: { type: "string", pattern: GEO_CODE_PATTERN },
    // Checked by parseAdType: Ajv has no case-insensitive enum
    type: { type: "string", description: "banner, video or native, any case; banner if missing" },
    floorCpm: { type: "number", minimum: 0 },
  },
  additionalProperties: false,
} as const;

type ReqWithUid = FastifyRequest & { uid?: string };
const ANONYMOUS_UID = "anon";
const CREATE_WINDOW = "1 minute";
const NOT_FOUND = "Line item not found";
const TAGS = ["adserver"];

const AD_TYPES = ["banner", "video", "native"] as const;
type AdType = (typeof AD_TYPES)[number];

function isAdType(x: string): x is AdType {
  return (AD_TYPES as readonly string[]).includes(x);
}

/** A missing type means banner; any other value must name a type, in any case. */
function parseAdType(value: string | undefined): AdType {
  if (value === undefined) return "banner";
  const normalized = value.toLowerCase();
  if (isAdType(normalized)) return normalized;
  throw badRequest(`type must be one of: ${AD_TYPES.join(", ")}`);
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
  const pipeline = bidPipeline(app);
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
      schema: {
        tags: TAGS,
        summary: "The best line item for an ad slot (publisher pages)",
        querystring: BidQuerySchema,
        response: {
          200: BidResponse,
          204: noContent("No line item for this slot"),
          ...errorResponses(400, 429),
        },
      },
      // Called anonymously by publisher pages
      config: { public: true, rateLimit: { max: 120 } },
    },
    async (req, reply) => {
      // The schema requires `size`; the rest is optional
      const query = req.query as Partial<BidQuery> & Pick<BidQuery, "size">;
      // Before any lookup or write: an unknown type is the caller's mistake
      const type = parseAdType(query.type);
      // Only the server-signed cookie: an id from the query would let a client spend
      // (or reset) someone else's frequency cap
      const uid = (req as ReqWithUid).uid ?? ANONYMOUS_UID;
      // Optional on this public route: a signed-in owner also gets their own line items.
      // An expired or missing session is simply a guest
      const viewerId = await viewerIdOf(req);

      const lineItem = await pickLineItem(app, pipeline, {
        size: query.size.toLowerCase() as SizeKey,
        geo: getGeo(query.geo),
        type,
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
    {
      schema: {
        tags: TAGS,
        summary: "The signed-in user's line items",
        response: { 200: OwnLineItemList, ...errorResponses(401, 429) },
      },
    },
    async (req) => ({ items: await listOwnLineItems(app, ownerOf(req)) }),
  );

  app.patch<{ Params: LineItemParams; Body: LineItemPatchBody }>(
    "/adserver/line-items/:id",
    {
      schema: {
        tags: TAGS,
        summary: "Pause or resume an own line item",
        params: LineItemParams,
        body: LineItemPatchBody,
        response: { 200: OwnLineItem, ...errorResponses(400, 401, 404, 429) },
      },
    },
    async (req) => {
      const item = await setLineItemActive(app, ownerOf(req), req.params.id, req.body.active);
      // Same answer for "does not exist" and "belongs to someone else"
      if (!item) throw app.httpErrors.notFound(NOT_FOUND);
      return item;
    },
  );

  app.delete<{ Params: LineItemParams }>(
    "/adserver/line-items/:id",
    {
      schema: {
        tags: TAGS,
        summary: "Delete an own line item",
        params: LineItemParams,
        response: { 204: noContent("Deleted"), ...errorResponses(400, 401, 404, 429) },
      },
    },
    async (req, reply) => {
      if (!(await deleteOwnLineItem(app, ownerOf(req), req.params.id))) {
        throw app.httpErrors.notFound(NOT_FOUND);
      }
      return reply.code(204).send();
    },
  );

  app.post<{ Body: LineItemBody }>(
    "/adserver/line-items",
    {
      schema: {
        tags: TAGS,
        summary: "Create a line item with an HTML creative or an existing creativeId",
        body: lineItemBody,
        response: { 201: CreatedLineItem, ...errorResponses(400, 401, 404, 409, 429) },
      },
      config: { rateLimit: createLimit },
    },
    async (req, reply) => {
      const { id } = await createLineItem(app, ownerOf(req), req.body);
      return reply.code(201).send({ id });
    },
  );

  // Form submit from the "Create ad" page (multipart: optional image file)
  app.post(
    "/ads/lineitems",
    {
      schema: {
        tags: TAGS,
        summary: "Create a line item from the «Create ad» form (multipart, optional image)",
        response: { 201: CreatedLineItem, ...errorResponses(400, 401, 404, 409, 413, 429) },
      },
      config: { rateLimit: createLimit },
    },
    async (req, reply) => {
      if (!req.isMultipart()) throw app.httpErrors.badRequest("multipart/form-data required");

      const fields: Record<string, string | undefined> = {};
      let image: Buffer | null = null;
      const isFile = (part: Multipart | MultipartFile): part is MultipartFile =>
        part.type === "file";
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
    },
  );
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

export default routes;
