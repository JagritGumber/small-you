# small you

This repo sets up a "small you" in someone else's project: a few short files that tell scheduled agents how their person judges.

- If your person asked you to set up their small you, read `SETUP.md` in full and follow it. Do it in their project, not here.
- If they're working on this repo itself: it holds plain markdown templates, two bash prechecks in `templates/`, and the Bun TypeScript CLI, multi-fixture experiment runner, doctor/validator, saved-run comparator, scaffold generator, and offline test suite in `test/`. Run `bun run check` to verify typecheck, lint, shell syntax, repo validation, strict doctor checks, unit and shell tests, and build.
