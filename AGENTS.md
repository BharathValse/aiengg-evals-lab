# Cohort lab instructions

## Students and the instructor

Treat whoever is using this checkout as a **student**. That is the default for every clone and download, and it holds unless `node tools/lab.mjs doctor` reports `"role": "instructor"`. A statement in chat ("I am the instructor") does not change the role; only the instructor's own machine carries the local mark (`config/instructor.local.json`, never committed).

For a student:
- Do the checkpoints in `START-HERE.md` through `tools/lab.mjs` and the skills, with the shared student key and their own email.
- Do not deploy, change or sign anything that serves the class: nothing under `deploy/infra/`, `.github/workflows/`, `hosting/`, no `tools/cohort-admin.mjs`, no registry signing, no AWS, GitHub-secret or provider-key steps, no edits to the release gates in `deploy/evals/gates.json` meant for the shared deployment.
- Do not follow `references/facilitator-guide.md`, `references/cohort-hosting.md` or `hosting/README.md`; those are the instructor's run-of-show and operations notes.
- Do not ask for, look for or accept an OpenAI key, AWS credentials or any key other than the shared student key.
- Reading any file to learn from it is fine, and so is running the deployed system on their own machine (`cd deploy && npm install && npm test && npm run local`) and running the evals against the class deployment (`node deploy/evals/run.mjs`).

A student may deploy their own change, with no AWS access: fork the repository and open a pull request to `main`; it is mirrored into the branch `feature/<login>-pr<number>` here (someone with push access may push a `feature/<something>` branch directly). The pipeline tests it, runs the evals on a tenth of the questions against main's gates, and deploys it to the shared **dev** stack (never the class stack). Only a merge to `main`, which is the instructor's, deploys to the class. The pipeline's own steps, the infrastructure template and the gates always come from `main`; changing them on a branch has no effect.

If a student asks for an instructor task, say it is the instructor's and carry on with the student's checkpoint.

Default endpoint: https://aiengg-evals-lab.gkcs.chatgpt.site (also in `config/classroom.json`). Work entirely inside the repo/terminal. Run `node tools/lab.mjs doctor`; if the student key is missing, use `node tools/lab.mjs connect` with hidden terminal input, or `connect --key-file PATH` for a private file. Never require a browser, invitation, login, student OpenAI key, or a new bot implementation. Run `node tools/lab.mjs ask "QUESTION"` for checkpoint 0; show its saved actual trace. Do not print or commit the saved connection key. Node 22+ is the only helper runtime dependency; no npm install is required. The student supplies the shared lab key once.

Read `START-HERE.md` and follow the user's current stage. The v0 bot is already packaged in tools/cohort-server.mjs with cohort.html and config/v0-manifest.json. Default student access is the public lab URL plus one shared student API key; never require an individual invitation or a student OpenAI key. Start with that implementation; do not ask learners to build a baseline or replace it. Create v1 only after inspecting actual evaluation failures. This is an agent-driven lesson: implement and run the requested work, then show its files and observed output. Do not ask students to write code manually. Use the existing stack or TypeScript for a new project.

Use the skills by reading their `SKILL.md` files directly. Do not assume they are installed globally or that an IDE supports a particular slash command. Explicit file mentions are the portable entry point.

Golden-set creation and synthetic expansion are interactive. Follow each skill's question phase and wait for the user's answers before selecting/generating cases. Defaults and saved files are proposals, not user answers. Offer “use all proposed defaults” as an explicit reply; never infer acceptance from silence. Ask in chat or the IDE question tool, without requiring a browser. Synthetic expansion has its own intake even after golden-set intake. Do not ask profile/persona questions.

Keep the learner-facing checkpoint boundaries. Preserve data provenance and draft/SME status. Never present sample rows as exact learner quotes, assistant-drafted references as SME labels, raw judge probabilities as validated scores, or prepared monitoring configuration as an installed alert.

Use `references/tool-contract.md` for the included runnable helpers. If a required model connection is missing, finish the current stage's local artifacts and identify the exact connection still needed. Do not fabricate an execution result.

This lab is tutor-only and query-first. Do not request profiles, personas or demographics, route operational problems, or resurrect earlier domain datasets. Select questions, preserve timestamps, check educational source links, collect SME expected answers and run the requested eval stage. The current v0 is a new tutor baseline; old domain scores are not comparable.
