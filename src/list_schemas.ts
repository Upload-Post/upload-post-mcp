/**
 * The JSON Schemas of `tools/list`, as this server has always written them.
 *
 * Zod 4 describes the same arguments in other words: it leaves out
 * `additionalProperties: false`, spells the safe-integer range out on every
 * integer, and adds `propertyNames` to every map. None of it says more to a
 * model, it makes a long listing longer, and hosts that review each tool take a
 * changed schema for a changed tool.
 */
type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
const isEmpty = (value: unknown): boolean => isObject(value) && Object.keys(value).length === 0;

/** Keywords whose value is a map of names to schemas: the names are not keywords. */
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions"]);
/** Keywords whose value is data, not a schema. */
const DATA = new Set(["default", "const", "enum", "examples", "required"]);

export function compactSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(compactSchema);
  if (!isObject(schema)) return schema;
  const out: Json = {};
  const isMap = "propertyNames" in schema;
  for (const [key, value] of Object.entries(schema)) {
    if (key === "$schema") continue;
    if (key === "propertyNames" && isObject(value) && value.type === "string" && Object.keys(value).length === 1) continue;
    if (key === "maximum" && value === Number.MAX_SAFE_INTEGER) continue;
    if (key === "minimum" && value === Number.MIN_SAFE_INTEGER) continue;
    if (key === "additionalProperties" && !isMap && isEmpty(value)) out[key] = true;
    else if (DATA.has(key)) out[key] = value;
    else if (SCHEMA_MAPS.has(key) && isObject(value)) {
      out[key] = Object.fromEntries(Object.entries(value).map(([name, s]) => [name, compactSchema(s)]));
    } else out[key] = compactSchema(value);
  }
  if (out.type === "object" && isObject(out.properties) && !isEmpty(out.properties) && !("additionalProperties" in out)) out.additionalProperties = false;
  return out;
}

/** A `tools/list` result with every schema compacted. */
export function compactToolSchemas<T>(result: T): T {
  const tools = (result as { tools?: unknown } | null)?.tools;
  if (!Array.isArray(tools)) return result;
  return {
    ...result,
    tools: tools.map((tool: Json) => ({
      ...tool,
      ...(tool.inputSchema ? { inputSchema: compactSchema(tool.inputSchema) } : {}),
      ...(tool.outputSchema ? { outputSchema: compactSchema(tool.outputSchema) } : {}),
    })),
  };
}
