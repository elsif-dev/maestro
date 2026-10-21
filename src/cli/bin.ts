async function mainBootstrap(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv[0] === "_inbox-pending") {
    // Short-circuit for fast inbox nudge
    const { runInboxPending } = await import("../inbox/nudge-cli.ts");
    const stdin = process.stdin;
    const chunks: Buffer[] = [];
    for await (const chunk of stdin) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    const stdinText = Buffer.concat(chunks).toString("utf8");
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    const io = {
      stdin: (async function* () {
        yield stdinText;
      })(),
      stdout: process.stdout,
      env,
      cwd: process.cwd(),
    };
    return runInboxPending(argv.slice(1), io);
  }

  // Otherwise run main.ts's bootstrap the same way
  const { main } = await import("./main.ts");
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  const io = {
    stdout: process.stdout,
    stderr: process.stderr,
    env,
    cwd: process.cwd(),
    stdin: process.stdin,
  };
  return main(argv, io);
}

mainBootstrap().then((code) => {
  process.exitCode = code;
}).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});