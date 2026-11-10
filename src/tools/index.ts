import type { McpServer } from "@modelcontextprotocol/server";
import { registerAddFeedEntry } from "./addFeedEntry.js";
import { registerCreateTicket } from "./createTicket.js";
import { registerDraftAcademicTicket } from "./draftAcademicTicket.js";
import { registerGetTicket } from "./getTicket.js";
import { registerListTicketOptions } from "./listTicketOptions.js";
import { registerPortalTools } from "./portalTools.js";
import { registerSearchTickets } from "./searchTickets.js";
import type { ToolDeps } from "./shared.js";

export type { ToolDeps } from "./shared.js";

/** Registers the tool set for the configured mode. Tool names are the same in both modes. */
export function registerTools(server: McpServer, deps: ToolDeps): void {
  if (deps.mode === "portal") {
    registerPortalTools(server, deps);
  } else {
    registerSearchTickets(server, deps);
    registerCreateTicket(server, deps);
    registerGetTicket(server, deps);
    registerAddFeedEntry(server, deps);
    registerListTicketOptions(server, deps);
  }
  registerDraftAcademicTicket(server, deps);
}
