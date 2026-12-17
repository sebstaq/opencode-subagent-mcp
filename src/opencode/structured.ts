import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";

/**
 * The answer's JSON: the whole text, else a fenced block or a JSON value that ends it (models
 * often put a line of prose before the JSON they were told to end with).
 */
function parseJsonAnswer(text: string): unknown {
  const candidates = [text];
  const fence = /```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(text)?.[1];
  if (fence) candidates.push(fence);
  const start = Math.max(text.lastIndexOf("\n{"), text.lastIndexOf("\n["));
  if (start !== -1) candidates.push(text.slice(start + 1));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

/** V2 lacks the V1 format parameter. Request JSON and fail instead of returning invalid data. */
export function structuredReply(schema: Record<string, unknown>) {
  const validate = new AjvJsonSchemaValidator().getValidator<unknown>(schema as JsonSchemaType);
  return (text: string): unknown => {
    const value = parseJsonAnswer(text.trim());
    if (value === undefined) throw new Error("OpenCode 2 returned invalid JSON for output_schema");
    const result = validate(value);
    if (!result.valid)
      throw new Error(`OpenCode 2 output did not match output_schema: ${result.errorMessage}`);
    return result.data;
  };
}
