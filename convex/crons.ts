// What time alone sets off; everything else happens when something changes.
import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
crons.interval("runs with no result", { minutes: 1 }, internal.shared.runs.expire);
crons.interval("queued runs", { minutes: 1 }, internal.shared.runs.launch);
crons.interval("the base branch and the incidents' issues", { minutes: 1 }, internal.improve.issues.sync);
crons.interval("sessions and rested incidents", { minutes: 1 }, internal.improve.research.tidy);
crons.daily("new listings to practise on", { hourUTC: 8, minuteUTC: 0 }, internal.improve.discovery.discover);
export default crons;
