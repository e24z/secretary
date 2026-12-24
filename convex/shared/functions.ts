// What every function here is built with. Its mutations cannot write an application's state directly: only the
// machine's events (apply/application.ts) move it. Import from here, never from _generated/server.
import type { CustomCtx } from "convex-helpers/server/customFunctions";
import { machines } from "../apply/machines";

export const { mutation, internalMutation, internalQuery } = machines;
export { action, httpAction, internalAction, query, type ActionCtx, type QueryCtx } from "../_generated/server";
export type MutationCtx = CustomCtx<typeof mutation>;
