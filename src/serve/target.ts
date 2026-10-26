import { UsageError } from "../dispatch/launch.ts";

export function resolveTarget(
  arg: string | undefined,
  o: { services: Record<string, number>; assigned: Record<string, number> },
): URL {
  const { services, assigned } = o;

  if (arg !== undefined) {
    // Check if it's a URL (contains ://)
    if (arg.includes("://")) {
      let url: URL;
      try {
        url = new URL(arg);
      } catch {
        throw new UsageError(`invalid URL: ${arg}`);
      }

      // Must be http: scheme
      if (url.protocol !== "http:") {
        throw new UsageError(`target must be an http: URL, got ${url.protocol}`);
      }

      // Host must be localhost, 127.0.0.1, or [::1] (URL parser returns [::1] for [::1])
      const hostname = url.hostname.replace(/^\[(.*)\]$/, "$1");
      if (hostname !== "localhost" && hostname !== "127.0.0.1" && hostname !== "::1") {
        throw new UsageError(`target must be a localhost URL (got ${url.hostname})`);
      }

      return url;
    }

    // It's a service name
    const port = assigned[arg];
    if (port === undefined || !Object.hasOwn(services, arg)) {
      const configured = Object.keys(services).sort();
      throw new UsageError(`unknown service ${arg}; configured: ${configured.join(", ")}`);
    }

    return new URL(`http://127.0.0.1:${port}/`);
  }

  // No argument - use single service if exactly one
  const serviceNames = Object.keys(services);
  if (serviceNames.length === 0) {
    throw new UsageError("no services configured");
  }
  if (serviceNames.length > 1) {
    throw new UsageError(`specify a service (${serviceNames.sort().join(", ")}) or a URL`);
  }

  const port = assigned[serviceNames[0]!];
  if (port === undefined) {
    throw new UsageError(`service ${serviceNames[0]} has no assigned port`);
  }

  return new URL(`http://127.0.0.1:${port}/`);
}