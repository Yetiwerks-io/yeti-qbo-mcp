// MCP Server setup and handler registration

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { getEnabledToolDefinitions, executeTool } from "./tools/index.js";

// Create MCP server
export const server = new Server(
  {
    name: "quickbooks-mcp",
    version: "1.0.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// Define available tools. Evaluated per request, not at module load: src/index.ts
// loads .env after this module's imports have run, and the write-safety flags
// may come from there.
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: getEnabledToolDefinitions(),
  };
});

// Handle tool calls
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  return executeTool(name, args as Record<string, unknown>);
});
