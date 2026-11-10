import type { McpServer } from "@modelcontextprotocol/server";
import { registerAddFeedEntry } from "./addFeedEntry.js";
import { registerCreateTicket } from "./createTicket.js";
import { registerDraftAcademicTicket } from "./draftAcademicTicket.js";
import { registerGetTicket } from "./getTicket.js";
import { registerListTicketOptions } from "./listTicketOptions.js";
import { registerSearchTickets } from "./searchTickets.js";
import type { ToolDeps } from "./shared.js";

export type { ToolDeps } from "./shared.js";

export function registerTools(server: McpServer, deps: ToolDeps): void {
  registerSearchTickets(server, deps);
  registerCreateTicket(server, deps);
  registerGetTicket(server, deps);
  registerAddFeedEntry(server, deps);
  registerDraftAcademicTicket(server, deps);
  registerListTicketOptions(server, deps);
}
