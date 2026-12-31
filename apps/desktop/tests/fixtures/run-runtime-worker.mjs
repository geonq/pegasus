import { createJiti } from "jiti";

const workerPath = process.argv[2];
if (!workerPath) throw new Error("worker path required");
process.argv = [process.argv[0], workerPath, ...process.argv.slice(3)];
const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
await jiti.import(workerPath);
