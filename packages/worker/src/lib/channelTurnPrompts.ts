/**
 * Channel-assistant turn prompt notes — the inline system-prompt suffixes appended
 * to a channel assistant turn (NOT standalone agent personas, which live in
 * `@auto-swe/shared/lib/agentPrompts`). Each note is a behavioural hint tied to a
 * turn-time tool (`delegateTask`, `generateWorkflow`) or the Gap H follow-up intent
 * gate; `runChannelAssistantTurn` concatenates them into the turn's `promptNote`.
 *
 * Co-located here (worker-local, same package as the turn builder + the tools they
 * describe) rather than in `shared/agentPrompts`: they are suffix fragments that are
 * meaningless without the surrounding turn, not reused or overridable.
 */

/**
 * `delegateTask` tool note: tells the agent to launch a durable background task for
 * genuine multi-step work (vs. answering inline for quick questions), and how to set
 * `route` / `repoHint` / `runAt`.
 */
export const DELEGATE_TOOL_PROMPT_NOTE = [
  '',
  'You have a `delegateTask` tool. Use it ONLY when the user is asking you to ',
  'carry out a genuine multi-step task (e.g. "investigate X and summarise", ',
  '"draft the migration plan", "build Y") rather than answer a quick question. ',
  'When you call it, a durable background run is launched that works the task ',
  'and reports back in this thread — so your own reply should be a brief ',
  'acknowledgement ("On it — I\'ll follow up here."). For quick questions, just ',
  'answer directly and do NOT call the tool. Set route="code" only when the task ',
  'requires editing a repository / opening a pull request; otherwise route="general". ',
  'For a code task, if the user named a specific repository, pass it as `repoHint` ',
  '(e.g. "payments-api" or "acme/payments-api"); leave it unset if no repo was named. ',
  'If the user explicitly asks to defer the task to a specific future time (e.g. ',
  '"tomorrow at 9am", "next Monday", "in 2 hours"), pass an ISO 8601 UTC timestamp as ',
  '`runAt` (e.g. "2026-06-26T09:00:00Z"). Leave `runAt` unset for immediate execution.',
].join('');

/**
 * `generateWorkflow` tool note: tells the agent to use it when the user wants to
 * CREATE a reusable workflow/automation (a saved template), not run a one-off task
 * (`delegateTask`) or answer a question.
 */
export const GENERATE_WORKFLOW_TOOL_PROMPT_NOTE = [
  '',
  'You also have a `generateWorkflow` tool. Use it ONLY when the user asks you to ',
  'CREATE / SET UP a reusable workflow, automation, or pipeline (a saved template ',
  'they can run repeatedly) — e.g. "create a workflow that runs the implementer then ',
  'opens a PR", "set up an automation for…". This generates the workflow and saves it ',
  'as a DRAFT for a human to review and activate; your own reply should briefly say so ',
  '("I\'ve drafted that workflow — review and activate it in the Workflow library."). ',
  'Do NOT use it for a one-off task (use `delegateTask`) or a quick question.',
].join('');

/**
 * `refineWorkflow` tool note: tells the agent to use it for a follow-up change to a
 * workflow it already drafted IN THIS THREAD (rather than generating a new one).
 */
export const REFINE_WORKFLOW_TOOL_PROMPT_NOTE = [
  '',
  'You also have a `refineWorkflow` tool. Use it when the user asks to CHANGE / ',
  'ADJUST the workflow you already drafted earlier IN THIS THREAD — e.g. "also add ',
  'a security review step", "make it pause for approval before merge". It applies ',
  'the change and saves a new DRAFT version; your reply should briefly say so ',
  '("Updated the draft — review the new version in the Workflow library."). Use ',
  '`generateWorkflow` (not this) when they want a brand-new, unrelated workflow.',
].join('');

/**
 * `proposeRun` tool note: when to offer a plan, and what the tool does and does not take. The goal
 * is never the model's to write, so the note says so; the model's reply stays a one-line pointer.
 */
export const PROPOSE_RUN_TOOL_PROMPT_NOTE = [
  '',
  'You also have a `proposeRun` tool. Use it when the user asks you to get something done ',
  'through a deterministic plan or workflow they can review first (e.g. "make a plan to ',
  'add rate limiting", "plan and do this change"). It does not start anything: fixed code ',
  'posts a confirmation quoting THEIR OWN message with a "Generate plan" button only they ',
  'can press, and they approve the plan in the dashboard. You cannot supply or change the ',
  'goal; pass only `mode` ("delivering" for a change that ends in a reviewed draft pull ',
  'request, "output-only" with an `agentKey` for a reviewed document or answer) and, if ',
  'they named a repository, `repoHint`. Your own reply should be one short sentence ',
  '("Here is a plan proposal — press Generate plan to start."). For a one-off task use ',
  '`delegateTask`; for a reusable saved workflow use `generateWorkflow`.',
].join('');

/**
 * The `launchAgentRun` tool, offered beside `proposeRun` (never for another person's message). It
 * records an intent only; fixed code posts a confirmation with a button only the asker can press.
 */
export const LAUNCH_AGENT_RUN_TOOL_PROMPT_NOTE = [
  '',
  'You also have a `launchAgentRun` tool. Use it when the user asks for one library agent to ',
  'do a task in a repository right away (e.g. "have the implementer fix the flaky test in ',
  'payments-api and open a PR"). It does not start anything itself: fixed code posts a ',
  'confirmation quoting THEIR OWN message as the task, with a "Start agent run" button only ',
  'they can press, and the run acts as them. You cannot supply or change the task; pass only ',
  '`agentKey` if they named an agent, `deliver` ("none", "branch" or "draft_pr", only when they ',
  'asked for a branch or a pull request) and, if they named a repository, `repoHint`. Your own ',
  'reply should be one short sentence. For a reviewed plan use `proposeRun`; for a general ',
  'multi-step task use `delegateTask`.',
].join('');

/**
 * Gap H intent gate: appended ONLY for a follow-up continuation turn (a plain thread
 * reply, no re-`@mention`). Tells the agent to stay out of a conversation that isn't
 * directed at it, using the SKIP convention the ambient/reactive paths use so the
 * workflow can suppress the reply.
 */
export const FOLLOWUP_INTENT_PROMPT_NOTE = [
  '',
  'You are continuing a thread you were recently active in, WITHOUT being directly ',
  '@mentioned again. Only respond if the latest message is plausibly addressed to ',
  'you (a follow-up question to you, or something you can clearly help with). If the ',
  'teammates are talking among themselves and the latest message is NOT for you, do ',
  'NOT butt in — reply with exactly: SKIP',
].join('');

/**
 * Appended when the `postCard` tool is bound. The card IS the reply, so the model is told not to
 * repeat it in prose; `catalog` is the component list from `slackCardPrompt()`.
 */
export function cardToolPromptNote(catalog: string): string {
  const intro = [
    'You also have a `postCard` tool for answers that are clearer as structured Slack content ',
    '(a table of runs, a cost breakdown, a status summary with links). Pass it the card spec; ',
    'if it reports problems, fix the spec and call it again. The card you post IS your reply, ',
    'so do not repeat its content in prose; answer with at most one short sentence. ',
    'Use plain text for anything conversational.',
  ].join('');
  return `\n${intro}\n${catalog}`;
}
