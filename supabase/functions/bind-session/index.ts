// Deployed entrypoint. All logic lives in handler.ts and verify.ts, so the test module can import
// them without starting a server.
import { createHandler, defaultDeps } from './handler.ts';

Deno.serve(createHandler(defaultDeps()));
