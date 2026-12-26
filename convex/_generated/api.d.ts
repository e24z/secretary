/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as apply_applicant from "../apply/applicant.js";
import type * as apply_application from "../apply/application.js";
import type * as apply_connect from "../apply/connect.js";
import type * as apply_documents from "../apply/documents.js";
import type * as apply_events from "../apply/events.js";
import type * as apply_machines from "../apply/machines.js";
import type * as apply_mcp from "../apply/mcp.js";
import type * as apply_pdf from "../apply/pdf.js";
import type * as apply_projects from "../apply/projects.js";
import type * as apply_signin from "../apply/signin.js";
import type * as apply_tools from "../apply/tools.js";
import type * as apply_webhook from "../apply/webhook.js";
import type * as crons from "../crons.js";
import type * as http from "../http.js";
import type * as improve_evaluations from "../improve/evaluations.js";
import type * as improve_incidents from "../improve/incidents.js";
import type * as improve_issues from "../improve/issues.js";
import type * as improve_keep from "../improve/keep.js";
import type * as improve_lab from "../improve/lab.js";
import type * as improve_research from "../improve/research.js";
import type * as improve_researcher from "../improve/researcher.js";
import type * as improve_testdata from "../improve/testdata.js";
import type * as improve_testfill from "../improve/testfill.js";
import type * as shared_boxes from "../shared/boxes.js";
import type * as shared_chatgpt from "../shared/chatgpt.js";
import type * as shared_codex from "../shared/codex.js";
import type * as shared_costs from "../shared/costs.js";
import type * as shared_forms from "../shared/forms.js";
import type * as shared_functions from "../shared/functions.js";
import type * as shared_lib from "../shared/lib.js";
import type * as shared_limit from "../shared/limit.js";
import type * as shared_packet from "../shared/packet.js";
import type * as shared_page from "../shared/page.js";
import type * as shared_prices from "../shared/prices.js";
import type * as shared_quota from "../shared/quota.js";
import type * as shared_reach from "../shared/reach.js";
import type * as shared_repo from "../shared/repo.js";
import type * as shared_runs from "../shared/runs.js";
import type * as shared_setup from "../shared/setup.js";
import type * as shared_token from "../shared/token.js";
import type * as shared_types from "../shared/types.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  "apply/applicant": typeof apply_applicant;
  "apply/application": typeof apply_application;
  "apply/connect": typeof apply_connect;
  "apply/documents": typeof apply_documents;
  "apply/events": typeof apply_events;
  "apply/machines": typeof apply_machines;
  "apply/mcp": typeof apply_mcp;
  "apply/pdf": typeof apply_pdf;
  "apply/projects": typeof apply_projects;
  "apply/signin": typeof apply_signin;
  "apply/tools": typeof apply_tools;
  "apply/webhook": typeof apply_webhook;
  crons: typeof crons;
  http: typeof http;
  "improve/evaluations": typeof improve_evaluations;
  "improve/incidents": typeof improve_incidents;
  "improve/issues": typeof improve_issues;
  "improve/keep": typeof improve_keep;
  "improve/lab": typeof improve_lab;
  "improve/research": typeof improve_research;
  "improve/researcher": typeof improve_researcher;
  "improve/testdata": typeof improve_testdata;
  "improve/testfill": typeof improve_testfill;
  "shared/boxes": typeof shared_boxes;
  "shared/chatgpt": typeof shared_chatgpt;
  "shared/codex": typeof shared_codex;
  "shared/costs": typeof shared_costs;
  "shared/forms": typeof shared_forms;
  "shared/functions": typeof shared_functions;
  "shared/lib": typeof shared_lib;
  "shared/limit": typeof shared_limit;
  "shared/packet": typeof shared_packet;
  "shared/page": typeof shared_page;
  "shared/prices": typeof shared_prices;
  "shared/quota": typeof shared_quota;
  "shared/reach": typeof shared_reach;
  "shared/repo": typeof shared_repo;
  "shared/runs": typeof shared_runs;
  "shared/setup": typeof shared_setup;
  "shared/token": typeof shared_token;
  "shared/types": typeof shared_types;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  stateMachines: import("@convex-dev/state-machines/_generated/component.js").ComponentApi<"stateMachines">;
  mcp: import("@convex-dev/mcp/_generated/component.js").ComponentApi<"mcp">;
};
