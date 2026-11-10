/**
 * The subset of TeamDynamix Web API types this server uses.
 * Field names checked against the TDWebApi OpenAPI document
 * (https://solutions.teamdynamix.com/TDWebApi/swagger/v1/openapi.json, November 2026).
 * Your tenant may run a different TDX release; see README "Verify against your tenant".
 */

/** TeamDynamix.Api.Statuses.StatusClass */
export enum StatusClass {
  None = 0,
  New = 1,
  InProcess = 2,
  Completed = 3,
  Cancelled = 4,
  OnHold = 5,
  Requested = 6
}

export const STATUS_CLASS_NAMES: Record<number, string> = {
  0: "None",
  1: "New",
  2: "In Process",
  3: "Completed",
  4: "Cancelled",
  5: "On Hold",
  6: "Requested"
};

/** Status classes that mean "still open" (used to find duplicates). */
export const OPEN_STATUS_CLASSES = [StatusClass.New, StatusClass.InProcess, StatusClass.OnHold, StatusClass.Requested];

/** TeamDynamix.Api.Tickets.Ticket (read shape; most fields are read-only). */
export interface TdxTicket {
  ID: number;
  AppID?: number;
  Title: string;
  Description?: string | null;
  IsRichHtml?: boolean;
  TypeID?: number;
  TypeName?: string;
  TypeCategoryName?: string;
  ClassificationName?: string;
  FormID?: number;
  FormName?: string;
  AccountID?: number;
  AccountName?: string;
  SourceID?: number;
  SourceName?: string;
  StatusID?: number;
  StatusName?: string;
  StatusClass?: number;
  PriorityID?: number;
  PriorityName?: string;
  ImpactName?: string;
  UrgencyName?: string;
  RequestorUid?: string | null;
  RequestorName?: string;
  RequestorEmail?: string;
  ResponsibleUid?: string | null;
  ResponsibleFullName?: string;
  ResponsibleEmail?: string;
  ResponsibleGroupID?: number;
  ResponsibleGroupName?: string;
  ServiceName?: string;
  LocationName?: string;
  LocationRoomName?: string;
  CreatedDate?: string;
  CreatedFullName?: string;
  ModifiedDate?: string;
  RespondByDate?: string | null;
  ResolveByDate?: string | null;
  DaysOld?: number;
  Uri?: string;
  /** Absolute URL of the ticket in the TDNext web interface (newer TDX releases). */
  WebUiUrl?: string;
}

/** Body for POST /api/{appId}/tickets (fields we set). */
export interface TdxTicketCreate {
  TypeID: number;
  Title: string;
  Description: string;
  IsRichHtml: boolean;
  RequestorUid?: string;
  RequestorEmail?: string;
  AccountID?: number;
  PriorityID?: number;
  SourceID?: number;
  FormID?: number;
  StatusID?: number;
}

/** TeamDynamix.Api.Tickets.TicketSearch (fields we set). */
export interface TdxTicketSearch {
  SearchText?: string;
  MaxResults: number;
  StatusIDs?: number[];
  StatusClassIDs?: number[];
  RequestorEmailSearch?: string;
}

/** TeamDynamix.Api.Tickets.TicketFeedEntry */
export interface TdxTicketFeedEntry {
  Comments: string;
  IsPrivate: boolean;
  IsRichHtml: boolean;
  NewStatusID?: number;
  Notify?: string[];
  IsCommunication?: boolean;
}

/** TeamDynamix.Api.Feed.ItemUpdate */
export interface TdxItemUpdate {
  ID: number;
  CreatedUid?: string;
  CreatedFullName?: string;
  CreatedDate?: string;
  Body?: string | null;
  IsPrivate?: boolean;
  UpdateType?: number | string;
  RepliesCount?: number;
  Uri?: string;
}

/** TeamDynamix.Api.Users.User (fields returned by /api/people/lookup). */
export interface TdxUser {
  UID: string;
  FullName?: string;
  PrimaryEmail?: string | null;
  AlertEmail?: string | null;
  AlternateEmail?: string | null;
  AuthenticationUserName?: string | null;
  UserName?: string | null;
  IsActive?: boolean;
}

/** Shared shape of the lookup lists (types, forms, statuses, priorities, sources). */
export interface TdxOption {
  ID: number;
  Name: string;
  Description?: string | null;
  IsActive?: boolean;
  IsDefault?: boolean;
  IsDefaultForApp?: boolean;
  CategoryName?: string | null;
  StatusClass?: number;
  Order?: number;
}
