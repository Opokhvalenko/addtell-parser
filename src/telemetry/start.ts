/**
 * Starts telemetry as a side effect of being imported. `src/index.ts` imports it first, before
 * the app, as OpenTelemetry asks: an instrumentation is safe only for modules loaded after it.
 * (Today http and pino are also patched when loaded earlier, since they are patched in place on
 * a later require; a new instrumentation need not be.) Does nothing without OTEL_*.
 */
import { initializeTelemetry } from "./minimal.js";

initializeTelemetry();
