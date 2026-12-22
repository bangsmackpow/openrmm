import { describe, expect, it } from "vitest";
import {
  classifyOs,
  describeSmartRules,
  deviceMatchesPredefined,
  deviceMatchesSmartRules,
  parseSmartRules,
  type GroupDevice,
} from "./groups";

const base: GroupDevice = {
  id: "dev_1",
  name: "Front Desk",
  hostname: "FD-01",
  os: "windows",
  osVersion: "10.0.22631.1",
  arch: "amd64",
  agentVersion: "0.11.0",
  siteId: "site_1",
  siteName: "Main Office",
  osCaption: null,
};

describe("classifyOs", () => {
  it("classifies client Windows by build with Server build overrides", () => {
    expect(classifyOs(base)).toBe("windows-11");
    expect(classifyOs({ ...base, osVersion: "10.0.19045.1" })).toBe("windows-10");
    expect(classifyOs({ ...base, osVersion: "6.1.7601" })).toBe("windows-7");
    expect(classifyOs({ ...base, osVersion: "10.0.14393.0" })).toBe("windows-server-2016");
    expect(classifyOs({ ...base, osVersion: "10.0.17763.0" })).toBe("windows-server-2019");
    expect(classifyOs({ ...base, osVersion: "10.0.20348.0" })).toBe("windows-server-2022");
  });

  it("uses patch-scan captions to distinguish Server 2025 from Windows 11 build 26100", () => {
    expect(classifyOs({ ...base, osVersion: "10.0.26100.1" })).toBe("windows-11");
    expect(classifyOs({ ...base, osVersion: "10.0.26100.1", osCaption: "Windows Server 2025 Standard" })).toBe(
      "windows-server-2025",
    );
    expect(classifyOs({ ...base, osVersion: "10.0.26100.1", osCaption: "Windows 11 Pro" })).toBe("windows-11");
    expect(classifyOs({ ...base, os: "linux", osVersion: "6.8" })).toBe("linux");
  });
});

describe("predefined and smart group matching", () => {
  it("matches predefined groups", () => {
    expect(deviceMatchesPredefined(base, "windows")).toBe(true);
    expect(deviceMatchesPredefined(base, "windows-11")).toBe(true);
    expect(deviceMatchesPredefined(base, "windows-10")).toBe(false);
    expect(deviceMatchesPredefined({ ...base, os: "linux", osVersion: "24.04" }, "linux")).toBe(true);
    expect(deviceMatchesPredefined({ ...base, os: "linux", osVersion: "24.04" }, "windows")).toBe(false);
    expect(deviceMatchesPredefined({ ...base, os: "darwin", osVersion: "darwin" }, "darwin")).toBe(true);
  });

  it("evaluates all/any smart rules with equals/contains/starts_with", () => {
    const rules = parseSmartRules(
      JSON.stringify({
        match: "all",
        rules: [
          { field: "osName", op: "equals", value: "windows-11" },
          { field: "hostname", op: "starts_with", value: "fd-" },
          { field: "siteId", op: "equals", value: "SITE_1" },
        ],
      }),
    );
    expect(rules).not.toBeNull();
    expect(deviceMatchesSmartRules(base, rules)).toBe(true);
    expect(deviceMatchesSmartRules({ ...base, hostname: "LAPTOP-1" }, rules)).toBe(false);
    expect(deviceMatchesSmartRules(base, { match: "any", rules: [{ field: "name", op: "contains", value: "desk" }] })).toBe(true);
    expect(describeSmartRules(rules)).toContain("Windows 11");
  });

  it("rejects malformed stored rules", () => {
    expect(parseSmartRules("not json")).toBeNull();
    expect(parseSmartRules(JSON.stringify({ match: "all", rules: [] }))).toBeNull();
    expect(parseSmartRules(JSON.stringify({ match: "all", rules: [{ field: "bad", op: "equals", value: "x" }] }))).toBeNull();
  });
});
