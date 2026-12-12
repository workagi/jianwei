import { createStructuredLogger } from "@/lib/structured-log";
import { getLeaseWorkerId } from "./lease-manager";

export const workerLog = createStructuredLogger({ service: "worker", workerId: getLeaseWorkerId() });
