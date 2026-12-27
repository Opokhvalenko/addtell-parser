/** Worker threads alive in this process now, from the diagnostic report. */
export function workerThreads(): number {
  const report: unknown = process.report.getReport();
  if (typeof report === "object" && report !== null && "workers" in report) {
    const { workers } = report;
    if (Array.isArray(workers)) return workers.length;
  }
  throw new Error("The diagnostic report lists no workers");
}
