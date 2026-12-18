import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { inventory } from "../src/uiInventory.generated.js";
import { reviewedTools } from "../src/uiInventory.js";

const reply = (id: number, result: object) => JSON.stringify({ jsonrpc: "2.0", id, result });
const hello = {
  protocolVersion: inventory.mcp,
  serverInfo: { name: inventory.driver, version: inventory.version },
  capabilities: { tools: {} },
};
const initialized = reply(1, hello);
const query = (tools: unknown[], extra = {}) => reviewedTools(initialized, reply(2, { tools, ...extra }));
function manifest() {
  return Object.entries(inventory.tools).map(([name, spec]) => ({
    name,
    description: "Private local text",
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(Object.entries(spec).map(([key, type]) => [key, key === "tree_format" ? {type, enum:["markdown","elements","both"]} : key === "snapshot_format" ? {type,enum:["dom_refs_v1","semantic_v2"]} : {type}])),
    },
  }));
}

describe("paired UI inventory", () => {
  it("matches the provider lock and only returns reviewed tool names", () => {
    const lock = JSON.parse(readFileSync(new URL("../contracts/link-ui.lock.json", import.meta.url), "utf8"));
    const hash = createHash("sha256").update(JSON.stringify(inventory, null, 2) + "\n").digest("hex");
    expect(hash).toBe(lock["inventory.json"]);
    const unknown = Array.from({ length: 57 }, (_, i) => ({ name: i ? "extra" + i : "run_script" }));
    expect(query([...unknown, ...manifest().reverse()])).toEqual(Object.keys(inventory.tools));
  });

  it("requires structured views without any screenshot", () => {
    const tools = manifest();
    for (const name of Object.keys(inventory.views)) {
      const tool=tools.find(t=>t.name===name)!;
      const schema=tool.inputSchema;
      const format=name==="get_window_state"?"tree_format":"snapshot_format";
      for (const patch of [
        {[format]: { type:"string" }},
        {[format]: { type:"string",enum:["markdown"] }},
        {include_screenshot:{ type:"boolean",const:true }},
        {include_screenshot:{ type:"boolean",enum:[true] }},
      ]) expect(query([{...tool,inputSchema:{...schema,properties:{...schema.properties,...patch}}}])).toEqual([]);
    }
  });

  it("rejects partial, duplicate and malformed replies", () => {
    const tools = manifest();
    expect(() => query(tools, { nextCursor: "more" })).toThrow();
    expect(() => query([...tools, tools[0]])).toThrow();
    expect(() => query([null])).toThrow();
    expect(() => query(Array(257).fill(tools[0]))).toThrow();
    expect(() => reviewedTools(initialized, reply(1, { tools }))).toThrow();
    expect(() => reviewedTools(initialized, JSON.stringify({ jsonrpc: "2.0", id: 2, error: {}, result: { tools } }))).toThrow();
  });

  it("checks the MCP handshake and exact driver identity", () => {
    for (const patch of [
      { protocolVersion: "other" }, { capabilities: {} },
      { serverInfo: { ...hello.serverInfo, version: "0.0.0" } },
      { serverInfo: { ...hello.serverInfo, name: "other" } },
    ]) {
      expect(() => reviewedTools(reply(1, { ...hello, ...patch }), reply(2, { tools: manifest() }))).toThrow();
    }
  });

  it("omits a tool when an input is missing, changes type, or gains a new requirement", () => {
    const tools = manifest();
    const tool = tools.find(t => t.name === "browser_type")!;
    const schema = tool.inputSchema;
    const props = { ...schema.properties };
    delete props.tab_id;
    for (const patch of [
      { properties: props }, { properties: { ...schema.properties, text: { type: "integer" } } },
      { type: "array" }, { required: ["port"] }, { required: null }, { required: ["text", "text"] },
    ]) {
      const selected = query([{ ...tool, inputSchema: { ...schema, ...patch } }, tools[0]]);
      expect(selected).toEqual([tools[0].name]);
    }
  });
});
