import {
  ASK_HUMAN_INPUT_SCHEMA,
  ASK_HUMAN_STATUS_INPUT_SCHEMA,
  ASK_HUMAN_STATUS_TOOL_DESCRIPTION,
  ASK_HUMAN_STATUS_TOOL_NAME,
  ASK_HUMAN_TOOL_DESCRIPTION,
  ASK_HUMAN_TOOL_NAME,
  type AskHumanCallResult,
  type AskHumanResumption,
  type AskHumanUnknownRequest,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";

export const ASK_HUMAN_MCP_TOOLS = [
  {
    name: ASK_HUMAN_TOOL_NAME,
    description: ASK_HUMAN_TOOL_DESCRIPTION,
    inputSchema: {
      ...ASK_HUMAN_INPUT_SCHEMA,
      required: [...ASK_HUMAN_INPUT_SCHEMA.required],
      properties: {
        ...ASK_HUMAN_INPUT_SCHEMA.properties,
        kind: {
          ...ASK_HUMAN_INPUT_SCHEMA.properties.kind,
          enum: [...ASK_HUMAN_INPUT_SCHEMA.properties.kind.enum],
        },
      },
    },
  },
  {
    name: ASK_HUMAN_STATUS_TOOL_NAME,
    description: ASK_HUMAN_STATUS_TOOL_DESCRIPTION,
    inputSchema: {
      ...ASK_HUMAN_STATUS_INPUT_SCHEMA,
      required: [...ASK_HUMAN_STATUS_INPUT_SCHEMA.required],
    },
  },
] satisfies readonly Tool[];

function resultRecord(result: AskHumanCallResult | AskHumanUnknownRequest): CatalogJsonObject {
  if (result.status === "answered") {
    const { answer } = result;
    return {
      ...result,
      answer: { ...answer, material: answer.material.map((item) => ({ ...item })) },
    };
  }
  if (result.status === "refused")
    return { ...result, issues: result.issues.map((issue) => ({ ...issue })) };
  return { ...result };
}

export function askHumanResultRecord(
  result: AskHumanCallResult | AskHumanUnknownRequest | AskHumanResumption,
): CatalogJsonObject {
  return "status" in result
    ? resultRecord(result)
    : { resumed: result.resumed, result: resultRecord(result.result) };
}
import type { Tool } from "@modelcontextprotocol/server";
