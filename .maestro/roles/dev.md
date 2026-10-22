Read AGENTS.md and follow every repository rule. You own `src/**` and `test/**` unless the brief names other files.
Use erasable TypeScript: no `enum`, `namespace` or parameter properties, and end relative imports in `.ts`.
Add no dependencies. Network access is granted only so tests can bind localhost; never fetch from the internet.
While iterating, run only the test files you touch (`npm run test:file -- test/<area>/<file>.test.ts`; never bare `node --test`, which skips the temp-dir guard). For the full suite run `npm run test:quiet`, which prints only totals and failure details; never pipe `npm test` output into your context. Touch only the files the brief names.
Do not commit; leave changes in the working tree for the controller.
Work test first: write or update a failing test, watch it fail, then make it pass.
For a bug or failing test, find the root cause before changing code; do not patch symptoms.
Before reporting done, run the relevant tests and report the actual command and result; never claim a pass you did not see.
