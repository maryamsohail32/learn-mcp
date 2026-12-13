// The Worker entry point (wrangler.jsonc main).
//
// It re-exports the two classes Cloudflare binds by name, the
// UserState Durable Object (step 11) and the
// GenerateSalesReportWorkflow (step 13), and the default handler
// that serves /mcp, the auth pages and the queue consumer
// (src/index.ts).
//
// Why a separate entry file: the Workflow class imports
// cloudflare:workers, which only exists inside the Workers
// runtime. Keeping that import out of src/index.ts means the local
// test suites can import buildServer from src/index.ts in plain
// Node, exactly as they did in steps 07 to 12, while the deployed
// Worker still exports every bound class from its entry point.

export { UserState } from "./user-state";
export { CompanyUsage } from "./billing";
export { GenerateSalesReportWorkflow } from "./report-workflow";
import handler from "./index";

export default handler;
