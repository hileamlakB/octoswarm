import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { freeDiskBytes, parseDfAvailableKb } from "../src/catalog/catalog.js";

describe("free disk space", () => {
  it("reads the available column of df -Pk on macOS and Linux", () => {
    const macos = "Filesystem     1024-blocks      Used Available Capacity  Mounted on\n/dev/disk3s5     971350180 827943612  87319600    91%    /System/Volumes/Data\n";
    const linux = "Filesystem             1024-blocks      Used Available Capacity Mounted on\n/run/host_mark/private   971350180 885572444  85777736      92% /hosttmp\n";
    const spaced = "Filesystem 1024-blocks Used Available Capacity Mounted on\nmap auto_home 0 0 0 100% /System/Volumes/Data/home\n";
    expect(parseDfAvailableKb(macos)).toBe(87_319_600);
    expect(parseDfAvailableKb(linux)).toBe(85_777_736);
    expect(parseDfAvailableKb(spaced)).toBe(0);
    expect(parseDfAvailableKb("df: /missing: No such file or directory\n")).toBeUndefined();
  });

  it("matches df for the temp directory", () => {
    const kb = parseDfAvailableKb(execFileSync("df", ["-Pk", tmpdir()], { encoding: "utf8" }));
    const bytes = freeDiskBytes(tmpdir());
    expect(bytes).toBeDefined();
    expect(Math.abs((bytes ?? 0) - (kb ?? 0) * 1024)).toBeLessThan(1e9);
  });
});
