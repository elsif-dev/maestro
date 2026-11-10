import { test } from "node:test";
import assert from "node:assert/strict";
import { bootId, parseDarwinBoottime, parseDarwinLstart, parseDarwinMounts, procStart, readMounts } from "../../src/runner/procs.ts";

test("darwin mount output becomes proc mounts format with escaped spaces", () => {
  assert.equal(parseDarwinMounts("/dev/disk3s1s1 on / (apfs, sealed, local, read-only)\n//user@server/share on /Volumes/my share (smbfs, nodev, nosuid)"),
    "/dev/disk3s1s1 / apfs ro 0 0\n//user@server/share /Volumes/my\\040share smbfs rw 0 0");
});

test("darwin boot and process start parsers return stable identifiers", () => {
  assert.equal(parseDarwinBoottime("{ sec = 1731230000, usec = 123456 } Sun Nov 10 09:13:20 2024"), "darwin-1731230000.123456");
  assert.equal(parseDarwinLstart("Sun Nov 10 09:13:20 2024"), String(Date.parse("Sun Nov 10 09:13:20 UTC 2024") / 1000));
  assert.equal(parseDarwinBoottime("n/a"), null);
  assert.equal(parseDarwinLstart(""), null);
});

test("darwin system probes use injected commands and fail closed", () => {
  const calls: string[] = [];
  const run = (file: string) => { calls.push(file); return file === "/sbin/mount" ? "/dev/disk1 on / (apfs, local)" : file === "/usr/sbin/sysctl" ? "{ sec = 1, usec = 2 }" : "Sun Nov 10 09:13:20 2024"; };
  assert.match(readMounts({ platform: "darwin", run }) ?? "", /apfs/);
  assert.equal(bootId({ platform: "darwin", run }), "darwin-1.2");
  assert.equal(procStart(42, { platform: "darwin", run }), String(Date.parse("Sun Nov 10 09:13:20 UTC 2024") / 1000));
  assert.equal(procStart(0, { platform: "darwin", run }), null);
  assert.deepEqual(calls, ["/sbin/mount", "/usr/sbin/sysctl", "/bin/ps"]);
  assert.equal(readMounts({ platform: "darwin", run: () => { throw new Error("failed"); } }), null);
  assert.equal(bootId({ platform: "darwin", run: () => { throw new Error("failed"); } }), null);
  assert.equal(procStart(42, { platform: "darwin", run: () => { throw new Error("gone"); } }), null);
});
