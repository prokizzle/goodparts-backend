// Deployed entrypoint. All logic (and its pure, unit-tested helpers) lives in
// handler.ts so the test module can import them without starting a server.
import { handler } from './handler.ts';

Deno.serve(handler);
