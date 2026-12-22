/*
 * Test setup, loaded before the tests with `node --import`.
 *
 * Node can run our TypeScript files directly (it strips the type annotations),
 * but unlike Next.js it insists on a file extension in imports: inside
 * src/lib, `import { x } from "./field-rules"` fails in plain Node. This hook
 * retries a relative import with ".ts" added, so the pure modules under
 * src/lib can import one another the normal way and still be loaded here.
 *
 * It deliberately does NOT teach Node the "@/..." alias. A file that needs
 * that alias pulls in the database or Next.js and isn't a unit-test target.
 */
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      const isRelative = specifier.startsWith("./") || specifier.startsWith("../");
      if (error?.code === "ERR_MODULE_NOT_FOUND" && isRelative && !specifier.endsWith(".ts")) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});
