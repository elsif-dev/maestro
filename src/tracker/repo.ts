export function repoFromRemote(url: string): string | null {
  let path: string;
  const scp = url.includes("://") ? null : /^(?:[^@/:]+@)?([^/:]+):(.+)$/.exec(url);
  if (scp) {
    const host = scp[1];
    const remotePath = scp[2];
    if (!host || !remotePath || host.toLowerCase() !== "github.com") return null;
    path = remotePath;
  } else {
    try {
      const parsed = new URL(url);
      if (parsed.hostname.toLowerCase() !== "github.com") return null;
      path = parsed.pathname;
    } catch {
      return null;
    }
  }

  path = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  const parts = path.split("/");
  if (parts.length !== 2 || parts.some((part) => !part || part === "." || part === "..")) return null;
  return `${parts[0]}/${parts[1]}`;
}
