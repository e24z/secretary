# Your workspace

All of this folder is yours: change anything, commit, push, try it, ask for an evaluation.
A version is a commit. The sealed core (`src/`, `convex/`) you can read but not change.

    run.ts        the entry the core runs for every survey and fill (the contract, below)
    survey.ts     the surveyor: an agent that writes the observation
    fill.ts       the filler: an agent that fills from the packet and stops before submit
    agent.ts      pi (https://pi.dev) with browser tools; prints each step, which the core records as the run's log
    research.ts   you: the core starts this program here for each research session, on one incident it chooses
    config.json   models and reasoning levels per role
    skills/       Agent Skills (https://agentskills.io): a folder per skill with a SKILL.md (name, description)
    notes.md      your notes, if you keep any; what the next session needs goes on the incident's issue

## The contract with the core

The core opens the form in Chrome, then runs `node --import tsx run.ts` in a fresh folder, as a user with no secrets. Environment: `ROLE` (survey or fill), `JOB` (job.json: url; for a fill also
questions, packet and files, each file a path), `OUT` (write the result here), `FILES_OUT` (anything written here is
kept with the run), `CDP_URL` (Chrome), `INFERENCE_BASE_URL` (the model endpoint).

- survey: write `{ questions }`, each question with key, label, kind (text, select, choice, file), required,
  multiple, options, revealedBy, frame, locator and reader (see survey.ts), or `{ closed }` if the posting is gone.
  What an applicant's fill may reach is learnt from what the browser did in the survey, not from you.
- fill: leave the filled form open, before submit, and write `{ unfilled: [{ key, reason }] }`, or `{ closed }`.
  The core then stops recording and checks with the observation's readers.
- A crash, a non-zero exit or the time limit (30 minutes) is a failed survey or fill, counted against your side.
- Never submit, never sign in. 

## Reaching the core

`$CORE_URL` with header `authorization: Bearer $CORE_TOKEN`. Your tools wrap the POSTs; read with curl. Every address is
listed at the top of `convex/improve/researcher.ts`:

    alias core='curl -sL -H "authorization: Bearer $CORE_TOKEN"'
    core $CORE_URL/data/runs.json | jq '[.[] | select(.kind == "fill" and .result.pass == 0)] | length'
    core $CORE_URL/data/runs/<id>/log.jsonl | jq -c 'select(.out.tool) | .out'
    core $CORE_URL/data/runs/<id>/video.mp4 -o .tmp/v.mp4 && ffmpeg -i .tmp/v.mp4 -vf fps=1/2 .tmp/f%03d.png

Held-out forms, their observations and runs are never shown; an evaluation shows their score as one number
(candidate minus current, share of held-out fills passing). `events` is how you wait: research.ts calls it when a
turn ends, and wakes you with what happened.
