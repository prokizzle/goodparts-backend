// Deployed entrypoint. All logic (and its pure, unit-tested helpers) lives in handler.ts and its
// siblings, so the test module can import them without starting a server.
import { createHandler, defaultDeps } from './handler.ts';

Deno.serve(createHandler(defaultDeps()));
