// An application's life, as rules: its states, what may move it, and nothing else may. The
// state machine component (convex.config.ts) runs them, and moves an application out of review when its time is up. Callers check who is asking before they send an event:
// `applicant` events come from the applicant's agent or their review page, `run` events from a survey or fill that ended.
import { defineMachine } from "@convex-dev/state-machines";
import { v } from "convex/values";
import schema from "../schema";
import { randomToken } from "../shared/token";

export const REVIEW_MS = 10 * 60_000;

const submitted = { to: "applied", description: "The applicant says they applied, through Secretary or by themselves." } as const;
const gone = { to: "closed", description: "The job is gone." } as const;
const lookAgain = { to: "observing", description: "The form changed, or its listing reopened: read it again." } as const;
const known = { to: "answering", description: "Secretary has already read this form, so its questions are there at once." } as const;

export const application = defineMachine(schema, {
  name: "application",
  table: "applications",
  description: "One person's application to one job, from the link they send to the form they submit.",
  callers: { applicant: "Only the applicant can do that.", run: "Only a survey or a fill can do that." },
  events: {
    applicant: { TRACK: {}, FORM_KNOWN: {}, LOOK_AGAIN: {}, ANSWERS_COMPLETE: {}, ANSWERS_MISSING: {}, FILL: {}, KEEP_OPEN: { until: v.number() },
      SUBMITTED: {}, NOT_SUBMITTED: {} },
    run: { FORM_READ: {}, LISTING_CLOSED: {}, FILLED: {}, FILL_FAILED: {}, REVIEW_CLOSED: {} },
  },
  states: {
    start: { on: { TRACK: { to: "observing", description: "The applicant sends a job link." } } },
    observing: {
      description: "Secretary is reading the form. If it can't, research learns how, and the application waits here.",
      on: {
        FORM_KNOWN: known,
        FORM_READ: { to: "answering", description: "The form's questions are read." },
        LISTING_CLOSED: gone,
        SUBMITTED: submitted,
      },
    },
    answering: {
      description: "Some required questions have no answer yet.",
      on: {
        LOOK_AGAIN: lookAgain,
        ANSWERS_COMPLETE: { to: "ready", description: "Every required question has an answer." },
        LISTING_CLOSED: gone,
        SUBMITTED: submitted,
      },
    },
    ready: {
      description: "Everything is answered. Secretary fills the form when the applicant can review it.",
      on: {
        FORM_KNOWN: known, LOOK_AGAIN: lookAgain,
        ANSWERS_MISSING: { to: "answering", description: "An answer was taken away." },
        LISTING_CLOSED: gone,
        FILL: { to: "filling", description: "The applicant says they can review now." },
        SUBMITTED: submitted,
      },
    },
    filling: {
      description: "A browser is filling the form. Its answers can't change.",
      on: {
        FILLED: { to: "review", effect: "openReview", description: "The form is filled, and not submitted." },
        FILL_FAILED: { to: "ready", description: "The fill broke, and research looks into it; or it needed the model, whose account is at a limit." },
      },
    },
    review: {
      description: "The filled form is open for the applicant to check and submit.",
      timers: { TIME_UP: { at: "until", description: "Ten minutes passed, and two since the review page was last open." } },
      on: {
        KEEP_OPEN: { effect: "keepOpen", description: "The review page is still open." },
        TIME_UP: { to: "ready", description: "Nobody is reviewing any more." },
        REVIEW_CLOSED: { to: "ready", description: "The browser closed." },
        SUBMITTED: submitted,
      },
    },
    applied: {
      description: "The applicant submitted it.",
      on: { NOT_SUBMITTED: { to: "answering", description: "It was marked by mistake." } },
    },
    closed: {
      description: "The listing is closed.",
      on: { FORM_KNOWN: known, LOOK_AGAIN: lookAgain, SUBMITTED: submitted },
    },
  },
}, {
  callers: { applicant: () => true, run: () => true },
  effects: {
    openReview: async () => ({ kind: "review" as const, token: randomToken(), until: Date.now() + REVIEW_MS }),
    keepOpen: async (_ctx, { state, event }) => ({ ...state, until: Math.max(state.until, event.until) }),
  },
});
