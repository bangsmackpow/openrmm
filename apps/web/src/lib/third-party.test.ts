import { describe, expect, it } from "vitest";
import {
  describeFixedVersionForSpec,
  isVersionAffectedBySpec,
  normalizeNvdSeverity,
  parseAffectedSpec,
  resolveInventoryThirdPartyProduct,
} from "./third-party";
import {
  extractAffectedSpec,
  nvdDescription,
  nvdReferenceUrls,
  nvdSeverity,
  nvdTitle,
  parseCpe23,
  type NvdConfiguration,
  type NvdCveItem,
} from "./nvd";

describe("third-party inventory product resolution", () => {
  it("maps supported apps to advisory products", () => {
    expect(
      resolveInventoryThirdPartyProduct({
        displayName: "Google Chrome",
        displayVersion: "120.0.6099.109",
        publisher: "Google LLC",
      })?.product.key,
    ).toBe("app:chrome");
    expect(
      resolveInventoryThirdPartyProduct({
        displayName: "PowerShell 7-x64",
        displayVersion: "7.4.6.0",
        publisher: "Microsoft Corporation",
      })?.product.key,
    ).toBe("app:powershell7");
    expect(
      resolveInventoryThirdPartyProduct({
        displayName: "Mozilla Firefox (x64 en-US)",
        displayVersion: "128.5.0",
        publisher: "Mozilla",
        catalogManaged: true,
      })?.product.key,
    ).toBe("app:firefox-esr");
    expect(
      resolveInventoryThirdPartyProduct({
        displayName: "Mozilla Firefox",
        displayVersion: "133.0",
        publisher: "Mozilla",
      })?.product.key,
    ).toBe("app:firefox");
  });

  it("returns null for unsupported apps and missing versions", () => {
    expect(resolveInventoryThirdPartyProduct({ displayName: "7-Zip", displayVersion: "24.08" })).toBeNull();
    expect(resolveInventoryThirdPartyProduct({ displayName: "Google Chrome", displayVersion: "" })).toBeNull();
  });
});

describe("third-party version range matching", () => {
  const spec = {
    ranges: [
      {
        startIncluding: "120.0.6099.0",
        endExcluding: "120.0.6099.224",
      },
      {
        startExcluding: "121.0.0.0",
        endIncluding: "121.0.6167.85",
      },
    ],
    exactVersions: ["119.0.6045.200"],
    anyVersion: false,
  };

  it("matches inclusive/exclusive ranges and exact versions", () => {
    expect(isVersionAffectedBySpec("120.0.6099.100", spec)).toBe(true);
    expect(isVersionAffectedBySpec("120.0.6099.224", spec)).toBe(false);
    expect(isVersionAffectedBySpec("121.0.0.0", spec)).toBe(false);
    expect(isVersionAffectedBySpec("121.0.6167.85", spec)).toBe(true);
    expect(isVersionAffectedBySpec("121.0.6167.86", spec)).toBe(false);
    expect(isVersionAffectedBySpec("119.0.6045.200", spec)).toBe(true);
    expect(isVersionAffectedBySpec("119.0.6045.200.0", spec)).toBe(true);
  });

  it("supports anyVersion specs and safely parses malformed JSON", () => {
    expect(isVersionAffectedBySpec("1.2.3", { ranges: [], exactVersions: [], anyVersion: true })).toBe(true);
    expect(parseAffectedSpec("not json")).toEqual({ ranges: [], exactVersions: [], anyVersion: false });
  });

  it("describes fixed versions from upper bounds", () => {
    expect(describeFixedVersionForSpec(spec)).toBe("120.0.6099.224");
    expect(
      describeFixedVersionForSpec({
        ranges: [{ endIncluding: "1.2.3" }],
        exactVersions: [],
      }),
    ).toBe("> 1.2.3");
    expect(describeFixedVersionForSpec({ ranges: [], exactVersions: ["1.0.0"] })).toBeNull();
  });

  it("normalizes NVD severity labels to the console taxonomy", () => {
    expect(normalizeNvdSeverity("CRITICAL")).toBe("Critical");
    expect(normalizeNvdSeverity("HIGH")).toBe("Important");
    expect(normalizeNvdSeverity("MEDIUM")).toBe("Moderate");
    expect(normalizeNvdSeverity("LOW")).toBe("Low");
    expect(normalizeNvdSeverity("")).toBeNull();
  });
});

describe("NVD CPE and CVE parsing", () => {
  it("parses CPE 2.3 strings", () => {
    expect(parseCpe23("cpe:2.3:a:google:chrome:120.0.6099.109:*:*:*:*:*:*:*")).toEqual({
      part: "a",
      vendor: "google",
      product: "chrome",
      version: "120.0.6099.109",
      update: "*",
    });
    expect(parseCpe23("not-a-cpe")).toBeNull();
  });

  it("extracts affected ranges for one product from nested configurations", () => {
    const configurations: NvdConfiguration[] = [
      {
        operator: "OR",
        nodes: [
          {
            operator: "OR",
            cpeMatch: [
              {
                vulnerable: true,
                criteria: "cpe:2.3:a:google:chrome:119.0.0.1:*:*:*:*:*:*:*",
              },
              {
                vulnerable: true,
                criteria: "cpe:2.3:a:google:chrome:*:*:*:*:*:*:*:*",
                versionStartIncluding: "120.0.0.0",
                versionEndExcluding: "120.0.1.0",
              },
              {
                vulnerable: true,
                criteria: "cpe:2.3:a:mozilla:firefox:120.0:*:*:*:*:*:*:*",
              },
              {
                vulnerable: false,
                criteria: "cpe:2.3:a:google:chrome:130.0.0.0:*:*:*:*:*:*:*",
              },
            ],
          },
        ],
      },
    ];
    const spec = extractAffectedSpec(configurations, "google", "chrome");
    expect(spec).toEqual({
      ranges: [{ startIncluding: "120.0.0.0", endExcluding: "120.0.1.0" }],
      exactVersions: ["119.0.0.1"],
      anyVersion: false,
    });
    expect(extractAffectedSpec(configurations, "google", "chromium")).toBeNull();
  });

  it("ignores unversioned wildcard CPE matches instead of flagging every version", () => {
    const spec = extractAffectedSpec(
      [
        {
          nodes: [
            {
              cpeMatch: [
                { vulnerable: true, criteria: "cpe:2.3:a:google:chrome:*:*:*:*:*:*:*:*" },
                { vulnerable: true, criteria: "cpe:2.3:a:google:chrome:-:*:*:*:*:*:*:*" },
              ],
            },
          ],
        },
      ],
      "google",
      "chrome",
    );
    expect(spec).toBeNull();
  });

  it("extracts descriptions, title, severity, and reference URLs from an NVD item", () => {
    const item: NvdCveItem = {
      id: "CVE-2026-12345",
      published: "2026-01-02T03:04:05.000",
      descriptions: [{ lang: "en", value: "Type confusion in Example App allows remote code execution. More detail." }],
      metrics: {
        cvssMetricV31: [{ cvssData: { baseScore: 8.8, baseSeverity: "HIGH" } }],
      },
      references: [
        { url: "https://example.test/advisory" },
        { url: "javascript:alert(1)" },
        { url: "https://example.test/advisory" },
      ],
    };
    expect(nvdDescription(item)).toBe("Type confusion in Example App allows remote code execution. More detail.");
    expect(nvdTitle(item)).toBe("Type confusion in Example App allows remote code execution.");
    expect(nvdSeverity(item)).toEqual({ severity: "Important", baseScore: 8.8 });
    expect(nvdReferenceUrls(item)).toEqual(["https://example.test/advisory"]);
  });
});
