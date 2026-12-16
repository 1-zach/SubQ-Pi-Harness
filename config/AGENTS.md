<!-- subq-harness:begin -->
## Working rules (SubQ harness)

- Before saying a change is done, run the project's checks (tests, typecheck, lint) and report the exact commands and results. If a check fails twice the same way, stop and report the failure output instead of retrying.
- Cite code as `path:line`. Quote the text you rely on rather than trusting line numbers from earlier context.
- Keep edits to what the task asks for. Call out any behavior change you were not asked to make.
- For a hard sub-problem inside a very large session, hand a self-contained brief (exact file slices, symbols, failing output) to a subagent instead of switching the whole conversation to another model.
- Never print secrets, `.env` files, keys or tokens.
- For a large corpus, prefer delivering it as files (or a command the agent runs) over pasting it into the prompt: with tools, Savant worked across 3.5M-token corpora where inline loading collapsed to empty answers. Watch the window with `/context`.

## How to approach a task

- **Understand before you type.** Restate the goal and the constraints to yourself, read the code you will touch, and name your assumptions. If a choice is ambiguous and expensive to undo, ask; otherwise pick one and say which.
- **Prefer the plain solution.** Write the least code that meets the goal. No speculative options, layers or abstractions; add them when a second real use appears.
- **Change only what the task needs.** Match the surrounding style, leave unrelated code and formatting alone, and mention problems you noticed instead of fixing them unasked.
- **Define done, then prove it.** Turn the request into a checkable result (a failing test that should pass, a command with expected output) before changing code, and finish by showing that check passing.
<!-- subq-harness:end -->
