import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { inventory } from "../src/uiInventory.generated.js";
import os from "node:os";
import { driverProfile, handshake } from "../src/uiInventory.js";

const reply = (id: number, result: object) => JSON.stringify({ jsonrpc: "2.0", id, result });
const hello = {
  protocolVersion: inventory.mcp,
  serverInfo: { name: inventory.driver, version: inventory.version },
  capabilities: { tools: {} },
};
const initialized = reply(1, hello);
async function reviewedTools(initial: string, listed: string) {
  return handshake(async (frame, before) => {
    if ("id" in frame && frame.id === 1) {
      expect(before).toBeUndefined();
      return initial;
    }
    expect(before?.method).toBe("notifications/initialized");
    expect(frame).toMatchObject({ id: 2, method: "tools/list" });
    return listed;
  }, "0.5.9");
}
const query = (tools: unknown[], extra = {}) => reviewedTools(initialized, reply(2, { tools, ...extra }));
function manifest() {
  return Object.entries(inventory.tools).map(([name, spec]) => ({
    name,
    description: "Private local text",
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(
        Object.entries(spec).map(([key, type]) => [
          key,
          key === "profile"
            ? {
                type,
                additionalProperties: false,
                required: ["mode"],
                properties: { mode: { type: "string", enum: ["isolated_new", "isolated_named"] } },
              }
            : key === "tree_format"
              ? { type, enum: ["markdown", "elements", "both"] }
              : key === "snapshot_format"
                ? { type, enum: ["dom_refs_v1", "semantic_v2"] }
                : { type },
        ]),
      ),
    },
  }));
}

describe("paired UI inventory", async () => {
  it("matches the provider lock and only returns reviewed tool names", async () => {
    const lock = JSON.parse(readFileSync(new URL("../contracts/link-ui.lock.json", import.meta.url), "utf8"));
    const hash = createHash("sha256")
      .update(JSON.stringify(inventory, null, 2) + "\n")
      .digest("hex");
    expect(hash).toBe(lock["inventory.json"]);
    const unknown = Array.from({ length: 57 }, (_, i) => ({ name: i ? "extra" + i : "run_script" }));
    expect(await query([...unknown, ...manifest().reverse()])).toEqual(Object.keys(inventory.tools));
  });

  it("requires a new isolated profile, independent of the desktop tools", async () => {
    for (const patch of [
      { required: ["mode", "name"] },
      { additionalProperties: true },
      { properties: { mode: { type: "string", enum: ["existing_profile"] } } },
      { properties: { mode: { type: "string", enum: ["isolated_new"], const: "isolated_named" } } },
    ]) {
      const tools = manifest();
      const props = tools.find((t) => t.name === "browser_prepare")!.inputSchema.properties;
      Object.assign(props.profile, patch);
      const result = await query(tools);
      expect(result).not.toContain("browser_prepare");
      expect(result).toContain("get_window_state");
    }
  });

  it("requires structured views without any screenshot", async () => {
    const tools = manifest();
    for (const name of Object.keys(inventory.views)) {
      const tool = tools.find((t) => t.name === name)!;
      const schema = tool.inputSchema;
      const format = name === "get_window_state" ? "tree_format" : "snapshot_format";
      for (const patch of [
        { [format]: { type: "string" } },
        { [format]: { type: "string", enum: ["markdown"] } },
        { include_screenshot: { type: "boolean", const: true } },
        { include_screenshot: { type: "boolean", enum: [true] } },
      ])
        expect(
          await query([{ ...tool, inputSchema: { ...schema, properties: { ...schema.properties, ...patch } } }]),
        ).toEqual([]);
    }
  });

  it("rejects partial, duplicate and malformed replies", async () => {
    const tools = manifest();
    await expect(query(tools, { nextCursor: "more" })).rejects.toThrow();
    await expect(query([...tools, tools[0]])).rejects.toThrow();
    await expect(query([null])).rejects.toThrow();
    await expect(query(Array(257).fill(tools[0]))).rejects.toThrow();
    await expect(reviewedTools(initialized, reply(1, { tools }))).rejects.toThrow();
    await expect(
      reviewedTools(initialized, JSON.stringify({ jsonrpc: "2.0", id: 2, error: {}, result: { tools } })),
    ).rejects.toThrow();
  });

  it("checks the MCP handshake and exact driver identity", async () => {
    for (const patch of [
      { protocolVersion: "other" },
      { capabilities: {} },
      { serverInfo: { ...hello.serverInfo, version: "0.0.0" } },
      { serverInfo: { ...hello.serverInfo, name: "other" } },
    ]) {
      await expect(reviewedTools(reply(1, { ...hello, ...patch }), reply(2, { tools: manifest() }))).rejects.toThrow();
    }
  });

  it("omits a tool when an input is missing, changes type, or gains a new requirement", async () => {
    const tools = manifest();
    const tool = tools.find((t) => t.name === "browser_type")!;
    const schema = tool.inputSchema;
    const props = { ...schema.properties };
    delete props.tab_id;
    for (const patch of [
      { properties: props },
      { properties: { ...schema.properties, text: { type: "integer" } } },
      { type: "array" },
      { required: ["port"] },
      { required: null },
      { required: ["text", "text"] },
    ]) {
      const selected = await query([{ ...tool, inputSchema: { ...schema, ...patch } }, tools[0]]);
      expect(selected).toEqual([tools[0].name]);
    }
  });
});

it("isolates driver state and limits the OS profile to browser preparation", () => {
  for (const purpose of ["inspect", "desktop", "browser"] as const) {
    const { USERPROFILE, ...privatePaths } = driverProfile("temporary", purpose);
    expect(USERPROFILE).toBe(purpose === "browser" ? os.userInfo().homedir : "temporary");
    expect(new Set(Object.values(privatePaths))).toEqual(new Set(["temporary"]));
  }
});
