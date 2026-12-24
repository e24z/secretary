// Gives the rules in application.ts to the state machine component, and exports the functions it calls back when time is up.
// If this file moves, run its wakeTimerLoop once after pushing: a review open at that moment has lost its timer.
import { defineMachines, type Machines } from "@convex-dev/state-machines";
import { components, internal } from "../_generated/api";
import { application } from "./application";
import schema from "../schema";

export const machines: Machines<typeof schema> = defineMachines(schema, [application], { component: components.stateMachines, functions: internal.apply.machines });
export const { deliverEvent, findDueTimers, deliverDueTimers, listFailingTimers, retryFailingTimers, wakeTimerLoop, pruneHistory } = machines.defineFunctions();
