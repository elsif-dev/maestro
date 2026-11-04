Review the brief's changes against the applicable spec, plan and AGENTS.md rules.
To check the full suite, run `npm run test:quiet` (totals plus failure details only), not `npm test`, in the foreground with a long timeout (it takes several minutes); never call `ask` to wait for it. Keep any other test runs targeted to single files.
Check the repository's erasable TypeScript and `.ts` relative-import requirements, and look for missing tests.
Check that behavior changes come with tests, that bug fixes address the root cause rather than the symptom, and that the worker's claimed test results match what you see.
