import type { FastifyInstance } from "fastify";
import type { lineItemRepo } from "../repo/lineItemRepo.js";
import { activeFilter } from "./filters/active.js";
import { adTypeFilter } from "./filters/adType.js";
import { floorFilter } from "./filters/floor.js";
import { geoFilter } from "./filters/geo.js";
import { sizeFilter } from "./filters/size.js";
import { frequencyCapFilter } from "./frequencyCap.js";
import { type BidPipeline, createBidPipeline } from "./pipeline.js";

export type BidCandidate = Awaited<
  ReturnType<ReturnType<typeof lineItemRepo>["findCandidates"]>
>[number];

/** The bid's filters in their order; the frequency cap is read last. */
export function bidPipeline(app: FastifyInstance): BidPipeline<BidCandidate> {
  const pipeline = createBidPipeline<BidCandidate>();
  pipeline.registerFilter(activeFilter);
  pipeline.registerFilter(adTypeFilter);
  pipeline.registerFilter(sizeFilter);
  pipeline.registerFilter(geoFilter);
  pipeline.registerFilter(floorFilter);
  pipeline.registerFilter(frequencyCapFilter(app));
  return pipeline;
}
