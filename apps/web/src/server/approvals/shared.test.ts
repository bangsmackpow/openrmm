import { describe, expect, it } from "vitest";
import {
  APPROVAL_ACTION_LABELS,
  approvalNumber,
  approvalText,
  grantExpiryIso,
  isGrantAction,
  parseApprovalJson,
  resolveApprovalScriptBody,
  APPROVAL_GRANT_TTL_MS,
} from "./shared";

describe("approval request helpers", () => {
  it("parses malformed JSON to an empty payload and reads typed fields", () => {
    expect(parseApprovalJson("not json")).toEqual({});
    expect(parseApprovalJson(null)).toEqual({});
    const payload = parseApprovalJson('{"scriptName":"Inventory","timeoutSeconds":120}');
    expect(approvalText(payload, "scriptName")).toBe("Inventory");
    expect(approvalText(payload, "missing")).toBe("");
    expect(approvalNumber(payload, "timeoutSeconds")).toBe(120);
    expect(approvalNumber(payload, "missing")).toBeNull();
    expect(approvalNumber(parseApprovalJson('{"timeoutSeconds":"120"}'), "timeoutSeconds")).toBeNull();
  });

  it("distinguishes grant-based actions from execute-on-approve actions", () => {
    expect(isGrantAction("remote_session")).toBe(true);
    expect(isGrantAction("terminal_session")).toBe(true);
    expect(isGrantAction("file_transfer")).toBe(true);
    expect(isGrantAction("script_run")).toBe(false);
    expect(isGrantAction("software_uninstall")).toBe(false);
    expect(APPROVAL_ACTION_LABELS.script_run).toBe("Script execution");
    expect(APPROVAL_ACTION_LABELS.file_transfer).toBe("Endpoint file transfer");
  });

  it("issues a bounded future grant expiry", () => {
    const now = Date.parse("2026-12-19T00:00:00.000Z");
    const expiry = Date.parse(grantExpiryIso(now));
    expect(expiry - now).toBe(APPROVAL_GRANT_TTL_MS);
    expect(expiry).toBeGreaterThan(now);
  });

  it("reveals script approval content only to authorized viewers", async () => {
    const row = {
      action: "script_run",
      payload_json: JSON.stringify({ scriptName: "Inventory", scriptSealed: "Get-ComputerInfo" }),
    };
    const env = {} as Env;
    await expect(resolveApprovalScriptBody(env, row, true)).resolves.toBe("Get-ComputerInfo");
    await expect(resolveApprovalScriptBody(env, row, false)).resolves.toBeNull();
    await expect(
      resolveApprovalScriptBody(
        env,
        { action: "software_uninstall", payload_json: row.payload_json },
        true,
      ),
    ).resolves.toBeNull();
    await expect(
      resolveApprovalScriptBody(
        env,
        { action: "script_run", payload_json: JSON.stringify({ scriptName: "Empty" }) },
        true,
      ),
    ).resolves.toBeNull();
  });
});
