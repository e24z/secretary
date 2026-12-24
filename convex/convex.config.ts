// The Convex components Secretary installs: ready-made parts that run inside our own deployment.
import { defineApp } from "convex/server";
import mcp from "@convex-dev/mcp/convex.config.js";
import stateMachines from "@convex-dev/state-machines/convex.config.js";

const app = defineApp();
app.use(stateMachines); // an application's life (apply/application.ts): its allowed moves, its history, its review deadline
app.use(mcp); // the sign-in of the owner's agents (apply/signin.ts): who asked, who was let in, hashes of their tokens
export default app;
