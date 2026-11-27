import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A loopback TCP port this test process keeps for the rest of the run, for a fixture that binds,
 * releases and binds the port again (a host that restarts, a registry replayed onto the same port).
 *
 * Do not use `listen(0)` for such a port: once released, an ephemeral port can go to any concurrent
 * `listen(0)` or outgoing connection before the test binds it again (#340). Ports come from this
 * run's slot of TEST_FIXTURE_PORT_RANGE (`MAESTRO_TEST_FIXTURE_PORTS`, set by test/global-setup.ts),
 * which is below the ephemeral range and private to this run. Test files in the run share `dir` (in
 * the run's temp directory), and an exclusive create of `<dir>/<port>` gives each port to one caller.
 * Reservations last until the run's temp directory is removed, so a port is never handed out twice.
 */
export async function reservePort(o: { range?: string; dir?: string } = {}): Promise<number> {
  const range = o.range ?? process.env.MAESTRO_TEST_FIXTURE_PORTS;
  if (!range) throw new Error("MAESTRO_TEST_FIXTURE_PORTS is unset; run tests with npm test or npm run test:file");
  const [lo, hi] = range.split("-").map(Number) as [number, number];
  const dir = o.dir ?? join(tmpdir(), "maestro-fixture-ports");
  mkdirSync(dir, { recursive: true });
  for (let port = lo; port <= hi; port++) {
    try { writeFileSync(join(dir, String(port)), String(process.pid), { flag: "wx" }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    // The port is ours now; skip it if something outside the run (a stray server) listens on it.
    if (await bindable(port)) return port;
  }
  throw new Error(`no free fixture port left in ${range}`);
}

function bindable(port: number): Promise<boolean> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => error.code === "EADDRINUSE" ? resolve(false) : reject(error));
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => server.close(() => resolve(true)));
  });
}
