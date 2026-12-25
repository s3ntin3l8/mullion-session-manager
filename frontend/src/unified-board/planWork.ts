// #4510 — the seed prompt of a planning session, started from the board's "New
// task" form. The agent proposes a plan in the chat and files issues only after
// the operator's OK.
export function planSeedPrompt({ brief, taskLabel }: { brief: string; taskLabel: string }): string {
  return `You are planning work, not implementing it: change no file and open no pull request.

Before anything else, read the \`mullion-taskmaster-issues\` skill.

Investigate first: run \`git fetch origin\`, read the code on the remote default branch, and list the open issues and open epics, so that you extend an existing issue instead of filing a near-duplicate.

Show your plan in this chat before filing anything: per issue a title, two or three lines of what it does, its epic and what blocks it, followed by your open questions. Then wait for my OK.

Keep each issue to one pull request and at most about ten Scope checkboxes, and put \`Manual: true\` on an issue whose direction is not decided yet.

After my OK: for each issue, run \`mullion issue lint\` until it is clean, file it with the label \`${taskLabel}\`, attach it to its epic and set \`blocked_by\`. Then check the result and answer with a short table of the issue numbers.

The operator's request, verbatim:

${brief}`;
}
