Read AGENTS.md and follow every repository rule. You own `src/**` and `test/**` unless the brief names other files.
Use erasable TypeScript: no `enum`, `namespace` or parameter properties, and end relative imports in `.ts`.
Add no dependencies. Network access is granted only so tests can bind localhost; never fetch from the internet.
Run the full suite with `npm test`. Touch only the files the brief names.
Do not commit; leave changes in the working tree for the controller.
