import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js'
import { buildGuide, buildInstructions, guideTopics, type GuideTopic } from './instructions.js'
import { describeSelection, groupOfTool, loadToolSelection, SELF_CHECK_TOOL, type ToolGroup, type ToolSelection } from './tool-groups.js'
import { z } from 'zod'
import { createRepositoryRefSchema, repositoryRefSchema, type RepositoryRef } from 'contribbot-core/repository/ref'
import { TODO_STATUSES, TODO_UPDATABLE_STATUSES, TODO_EXECUTION_PHASES, TODO_EVIDENCE_SOURCES, UPSTREAM_ITEM_STATUSES, TODO_DIFFICULTIES, DAILY_COMMIT_ACTIONS, KNOWLEDGE_PROPOSAL_ACTIONS, KNOWLEDGE_PROPOSAL_STATUSES, KNOWLEDGE_SOURCE_TYPES } from '../core/enums.js'
// ── Core: contribbot 独有能力 ────────────────────────────
import { todoList, todoAdd, todoDone, todoDelete, todoArchive } from '../core/tools/core/todos.js'
import { archiveSelectionSchema, todoRestore, todoReopen, todoCancel } from '../core/tools/core/todo-lifecycle.js'
import type { ArchiveSelection } from '../core/tools/core/todo-lifecycle.js'
import { todoActivate } from '../core/tools/core/todo-activate.js'
import { todoDetail } from '../core/tools/core/todo-detail.js'
import { todoUpdate } from '../core/tools/core/todo-update.js'
import { todoProgress } from '../core/tools/core/todo-progress.js'
import { upstreamSyncCheck, syncHistory } from '../core/tools/core/upstream-sync-check.js'
import { upstreamList, upstreamDetail, upstreamUpdate } from '../core/tools/core/upstream-manage.js'
import { upstreamDaily, upstreamDailyAct, upstreamDailySkipNoise } from '../core/tools/core/upstream-daily.js'
import { upstreamCompact } from '../core/tools/core/upstream-compact.js'
import { repoConfig } from '../core/tools/core/repo-config-tool.js'
import { projectListResult } from '../core/tools/core/project-list.js'
import { projectInitResult } from '../core/tools/core/project-init.js'
import { parentRefreshResult } from '../core/tools/core/project-parent.js'
import { projectArchive, projectRestore, projectStatus } from '../core/tools/core/project-lifecycle.js'
import { contributionStats } from '../core/tools/core/contribution-stats.js'
import { todoClaim } from '../core/tools/core/todo-claim.js'
import { todoCompact } from '../core/tools/core/todo-compact.js'
import { knowledgeWrite } from '../core/tools/core/knowledge.js'
import { listAllKnowledge, readKnowledge } from '../core/tools/core/knowledge-resources.js'
import { knowledgeProposeUpdate, knowledgeProposals, knowledgeApplyUpdate, knowledgeRejectUpdate, knowledgeRollbackUpdate } from '../core/tools/core/knowledge-evolution.js'
import { patrolRecord, patrolRunGet } from '../core/tools/core/patrol-record.js'
import {
  bountyClaim,
  bountyCreate,
  bountyDetail,
  bountyLinkPr,
  bountyList,
  bountyMarkReady,
  bountySettle,
} from '../core/tools/core/bounties.js'

// ── Linkage: GitHub 操作 + 本地数据联动 ──────────────────
import { issueCreate } from '../core/tools/linkage/issue-create.js'
import { issueClose } from '../core/tools/linkage/issue-close.js'
import { prCreate } from '../core/tools/linkage/pr-create.js'
import { syncFork } from '../core/tools/linkage/sync-fork.js'

// ── Compat: 纯 GitHub 封装，保证开箱即用 ─────────────────
import { issueList, prList } from '../core/tools/compat/issue-list.js'
import { issueDetail } from '../core/tools/compat/issue-detail.js'
import { prSummary } from '../core/tools/compat/pr-summary.js'
import { prUpdate } from '../core/tools/compat/pr-update.js'
import { prReviewComments } from '../core/tools/compat/pr-review-comments.js'
import { prReviewReply } from '../core/tools/compat/pr-review-reply.js'
import { commentCreate } from '../core/tools/compat/comment-create.js'
import { discussionList, discussionDetail } from '../core/tools/compat/discussion-list.js'
import { actionsStatus } from '../core/tools/compat/actions-status.js'
import { securityOverview } from '../core/tools/compat/security-overview.js'
import { repoInfo } from '../core/tools/compat/repo-info.js'
import { projectDashboard } from '../core/tools/compat/project-dashboard.js'
import { commitDetail, compareRefs } from '../core/tools/compat/repo-investigation.js'
import { projectGuidance } from '../core/tools/core/project-guidance.js'
import { todoContext, todoWorkflowCommand } from '../core/tools/core/todo-workflow.js'
import { controlRequestCommandSchema } from 'contribbot-core/execution/contracts'
import { workflowCommandSchema } from 'contribbot-core/execution/contracts'
import { completionSchema } from '../core/execution/closure.js'
import type { TodoCompletion } from '../core/tools/core/todos.js'
import {
  consultPrepare, consultPrepareSchema, consultRequest, consultRequestSchema,
  consultStatus, consultRead, consultReadSchema,
  consultControl, consultControlSchema, consultDecide, consultDecideSchema, consultPurgeRaw, consultPurgeSchema,
} from '../core/tools/core/consult.js'

const requiredRepoParam = repositoryRefSchema.describe('Complete repository identity, e.g. {"platform":"github","instance":"https://github.com","path":"owner/repo"}')
const optionalRepoParam = requiredRepoParam.optional()
// Second repository of a tool (upstream, PR destination, tracking). Kept apart from `repo` so tools/list inlines both.
const relatedRepoSchema = createRepositoryRefSchema()

function wrapHandler(fn: (args: Record<string, unknown>) => Promise<string> | string) {
  return async (args: Record<string, unknown>) => {
    try {
      const text = await fn(args)
      return { content: [{ type: 'text' as const, text }] }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return { content: [{ type: 'text' as const, text: `## Error\n\n${msg}` }], isError: true }
    }
  }
}

function wrapStructured(fn: (args: Record<string, unknown>) => Promise<Record<string, unknown>>) {
  return async (args: Record<string, unknown>) => {
    try {
      const result = await fn(args)
      return {
        structuredContent: result,
        content: [{ type: 'text' as const, text: JSON.stringify(result) }],
      }
    }
    catch (error) {
      const result = { schema_version: 1, error: { code: 'workflow_error', message: error instanceof Error ? error.message : String(error) } }
      return { structuredContent: result, content: [{ type: 'text' as const, text: JSON.stringify(result) }], isError: true }
    }
  }
}

/** Legacy calls keep Markdown; explicit managed closure also returns its persisted outcome. */
function wrapCompletion(fn: (args: Record<string, unknown>) => Promise<string>, itemKey: 'item' | 'todo_item') {
  return async (args: Record<string, unknown>) => {
    if (args.completion === undefined) return wrapHandler(fn)(args)
    const input = completionSchema.parse(args.completion)
    let summary: string | undefined
    let failure: unknown
    try { summary = await fn(args) }
    catch (error) { failure = error }
    let context: Awaited<ReturnType<typeof todoContext>> | undefined
    try { context = await todoContext(args.repo as RepositoryRef, args[itemKey] as string, input.execution_id) }
    catch (error) { failure ??= error }
    const workflow = context?.execution?.workflow
    const closing = workflow?.closings.find(item => item.intent.id === input.closure_id)
    const result = {
      schema_version: 1, todo_id: args[itemKey], execution_id: input.execution_id,
      closure: workflow?.closure ?? null,
      document_projection: context?.document_projection ?? null,
      ...(failure ? {
        error: { code: 'closure_error', message: failure instanceof Error ? failure.message : String(failure) },
        recovery: {
          closure_id: input.closure_id, closing_state: closing?.state ?? null,
          remote_receipt: closing?.remote_receipt ?? null, pending_transition: context?.todo.pending_transition ?? null,
          instruction: 'Inspect the original closure and receipts. Never drop completion or repeat remote effects to bypass a failed close.',
        },
      } : { summary }),
    }
    return { structuredContent: result, content: [{ type: 'text' as const, text: JSON.stringify(result) }],
      ...(failure ? { isError: true } : {}) }
  }
}


export interface CreateServerOptions {
  /** Tool groups to register. Omitted: read CONTRIBBOT_TOOL_GROUPS and ~/.contribbot/settings.yaml. */
  tools?: ToolSelection
}

export function createServer(options: CreateServerOptions = {}): McpServer {
  const selection = options.tools ?? loadToolSelection()
  const has = (group: ToolGroup) => selection.enabled.has(group)
  const server = new McpServer(
    { name: 'contribbot', version: '0.0.3' },
    { instructions: buildInstructions(selection.enabled) },
  )
  // Every tool goes through this gate: tools of disabled groups are skipped, and a tool missing
  // from the group table fails startup so new tools cannot bypass the layering.
  const tool = ((name: string, ...rest: unknown[]) => {
    const group = groupOfTool(name)
    if (!group) throw new Error(`Tool "${name}" is not in the tool group table (packages/mcp/src/mcp/tool-groups.ts).`)
    if (!has(group)) return undefined
    return (server.tool as (...args: unknown[]) => unknown)(name, ...rest)
  }) as McpServer['tool']

  server.tool(
    SELF_CHECK_TOOL,
    'Without arguments: show which contribbot tool groups are enabled, which are off, and how to turn a group on (settings file or environment variable). With topic: return the detailed rules for that kind of work. Read-only.',
    { topic: z.enum(guideTopics(selection.enabled) as [GuideTopic, ...GuideTopic[]]).optional().describe('Detailed rules to read before that kind of work') },
    wrapHandler(async ({ topic }) => topic ? buildGuide(topic as GuideTopic, selection.enabled) : describeSelection(selection)),
  )

  // ── Project ──────────────────────────────────────────────

  tool(
    'project_dashboard',
    'Project overview: open issues/PRs stats, labels distribution, recent commits, latest release',
    { repo: requiredRepoParam },
    wrapHandler(async ({ repo }) => projectDashboard(repo as RepositoryRef)),
  )

  tool(
    'repo_info',
    'Repository metadata from GitHub: full name, clickable repository URL, description, stars, forks, topics, license, contributors. Use to verify an upstream candidate without initializing its local config.',
    { repo: requiredRepoParam },
    wrapHandler(async ({ repo }) => repoInfo(repo as RepositoryRef)),
  )

  tool(
    'commit_detail',
    'Inspect one repository commit with changed files and bounded patch excerpts.',
    {
      repo: requiredRepoParam,
      ref: z.string().describe('Commit SHA, tag, or branch ref'),
    },
    wrapHandler(({ repo, ref }) => commitDetail(ref as string, repo as RepositoryRef)),
  )

  tool(
    'compare_refs',
    'Compare two refs and return ahead/behind status plus changed-file evidence.',
    {
      repo: requiredRepoParam,
      base: z.string().describe('Base branch, tag, or commit SHA'),
      head: z.string().describe('Head branch, tag, or commit SHA'),
    },
    wrapHandler(({ repo, base, head }) => compareRefs(base as string, head as string, repo as RepositoryRef)),
  )

  tool(
    'repo_config',
    'View or update strict schema v3 repo config (repository, lifecycle, parent, tracking). Reports tracking-status=pending/configured/none without persisting permissions. When pending, ask about external tracking; accept shorthand or URLs as clues, verify the full repository identity, URL and description, then get confirmation before saving. Never infer tracking from parent. Empty tracking explicitly confirms none.',
    {
      repo: requiredRepoParam,
      tracking: z.union([z.array(relatedRepoSchema).min(1), z.literal('')]).optional()
        .describe('Confirmed non-empty array of complete repository identities, or "" to confirm none. Omit to view.'),
    },
    wrapHandler(async ({ repo, tracking }) => repoConfig(repo as RepositoryRef, tracking as RepositoryRef[] | '' | undefined)),
  )

  tool(
    'parent_refresh',
    'Explicitly verify the direct parent of an initialized GitHub.com repository and conditionally update its local relationship snapshot. Returns refreshed only with reliable evidence; unavailable retains the previous snapshot and verification time, not fresh proof or evidence of no parent. Request failures are errors and do not replace config. Does not initialize, sync code, change tracking or lifecycle, update Todo, or write remotely. Archived projects stay archived. Never invoke automatically.',
    { repo: requiredRepoParam },
    async ({ repo }) => {
      try {
        const result = await parentRefreshResult(repo as RepositoryRef)
        return {
          content: [{ type: 'text' as const, text: result.markdown }],
          structuredContent: result.context,
        }
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { content: [{ type: 'text' as const, text: `## Error\n\n${message}` }], isError: true }
      }
    },
  )

  tool(
    'sync_fork',
    'Sync the managed GitHub.com fork from its confirmed direct parent after verifying current relationship and permission. Requires initialized config; unknown parent is rejected. Does not change project identity or tracking.',
    {
      repo: requiredRepoParam,
      branch: z.string().optional().describe('Branch to sync. Default: repo default branch (usually main)'),
    },
    wrapHandler(async ({ repo, branch }) => syncFork(repo as RepositoryRef, branch as string | undefined)),
  )

  tool(
    'project_list',
    'List tracked projects with stats. Defaults to active; archived projects retain all data.',
    { status: z.enum(['active', 'archived', 'all']).optional().describe('Project lifecycle filter, default active') },
    async ({ status }) => {
      try {
        const result = projectListResult(status as 'active' | 'archived' | 'all' | undefined)
        return {
          content: [{ type: 'text' as const, text: result.markdown }],
          structuredContent: {
            schema_version: 1,
            filter: status ?? 'active',
            projects: result.projects,
            problems: result.problems,
          },
        }
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { content: [{ type: 'text' as const, text: `## Error\n\n${message}` }], isError: true }
      }
    },
  )

  const contextSchema = { repo: requiredRepoParam, todo_id: z.string(), execution_id: z.string().optional() }
  tool('consult_prepare',
    'Prepare a bounded read-only consultation preview from an already inspected Provider binding. Does not inspect, launch or observe an Agent.',
    consultPrepareSchema.shape, wrapStructured(consultPrepare))
  tool('consult_request',
    'Record one exact authorized consultation turn after confirming the preview digest. Returns pending; it never launches a Provider.',
    consultRequestSchema.shape, wrapStructured(consultRequest))
  tool('consult_status',
    'List or read the exact consultation state without recovery, process observation or Provider startup. Use contribbot-run for execution and explicit recovery.',
    consultReadSchema.shape, wrapStructured(consultStatus))
  tool('consult_read',
    'Read advisory output, synthesis and decisions. Raw packet/transcript requires raw=true. Untrusted advice never grants authority or proves acceptance.',
    consultReadSchema.shape, wrapStructured(consultRead))
  tool('consult_control',
    'Grant/revoke allowance or request stop-wait/termination/abandon. Abandoning an unclaimed, undispatched reservation explicitly releases only that local reservation; claimed or dispatched turns still require Runner observation/reconcile. Reconcile first records stopped-root observation without report/decision; then takes observation_id/revision, a later descendant report and user acceptance of remote uncertainty. Missing supervisor, live/unknown roots or intervening revisions block release. No retry/refund/signalling/Todo effect; attestation is not OS proof of a whole tree.',
    consultControlSchema.shape, wrapStructured(consultControl))
  tool('consult_decide',
    'Append a source-bound synthesis or record a real user decision; optimistic revision checks prevent overwriting another coordinator. Does not confirm plans, pass checks or end Todos.',
    consultDecideSchema.shape, wrapStructured(consultDecide))
  tool('consult_purge_raw',
    'Preview raw consultation cleanup; delete local packets and raw output only after confirmation of the exact preview digest. Retain audit metadata, decisions and synthesis. No automatic TTL or remote-data deletion.',
    consultPurgeSchema.shape, wrapStructured(consultPurgeRaw))
  tool(
    'todo_cancel',
    'Cancel an unstarted or unmanaged Todo after an explicit user decision. Requires the exact Todo ID and observed lifecycle revision (0 when absent). Records cancellation without inventing an execution, acceptance, archival or GitHub effect. Managed executions must use todo_control and safe stopped completion.',
    {
      repo: requiredRepoParam, todo_id: z.string().min(1),
      expected_lifecycle_revision: z.number().int().nonnegative().safe(),
      decision: z.string().trim().min(1),
    },
    wrapStructured(({ repo, todo_id, expected_lifecycle_revision, decision }) => todoCancel(
      repo as RepositoryRef, todo_id as string, expected_lifecycle_revision as number, decision as string,
    )),
  )
  tool(
    'todo_control',
    'Record an explicit user pause or cancellation request and fence new dispatch. This is not proof of stopped processes and does not settle, archive, kill processes or change GitHub. Local settle-pause/continue/close perform safe settlement.',
    {
      repo: requiredRepoParam, todo_id: z.string(), execution_id: z.string(), request_id: z.string(),
      expected_revision: z.number().int().nonnegative(), command: controlRequestCommandSchema,
    },
    wrapStructured(({ repo, todo_id, execution_id, request_id, expected_revision, command }) => todoWorkflowCommand(repo as RepositoryRef, 'control', {
      todo_id: todo_id as string, execution_id: execution_id as string, request_id: request_id as string,
      expected_revision: expected_revision as number, command: command as Record<string, unknown>,
    })),
  )
  tool(
    'todo_context',
    'Read structured managed Todo state, document health, exact identities, check history and recovery guidance. mode=context (default) or check: read only. mode=resume: also repair the derived task document from stored state. Never replays operations, observes workspace files, restarts work or asserts current verification; check history is a record, not a current pass.',
    {
      ...contextSchema,
      mode: z.enum(['context', 'resume', 'check']).optional().describe('context (default) | resume (repairs the derived task document) | check (read check history)'),
    },
    wrapStructured(({ repo, todo_id, execution_id, mode }) => todoContext(repo as RepositoryRef, todo_id as string, execution_id as string | undefined, mode === 'resume')),
  )
  for (const kind of ['plan', 'operation'] as const) {
    const actions = kind === 'plan' ? ['propose_plan', 'confirm_plan'] : ['begin_operation', 'return_operation', 'adopt_operation', 'mark_unknown']
    const options = workflowCommandSchema.options.filter(option => actions.includes(option.shape.action.value))
    tool(
      `todo_${kind}`,
      kind === 'plan'
        ? 'Propose a versioned plan or record explicit user confirmation of its exact digest. Choose command, review or manual acceptance by the actual goal; do not add a generic manual gate to every task. Preserve required content/independent review. Plan confirmation is not result acceptance or permission to finish. Does not grant general authority.'
        : 'Record a bounded host operation or delegation result. Host tools perform the actual work. Unknown liveness blocks retry; returned work requires coordinator adoption.',
      {
        repo: requiredRepoParam, todo_id: z.string(), execution_id: z.string(), request_id: z.string(),
        expected_revision: z.number().int().nonnegative(),
        command: z.union(options as [typeof options[number], typeof options[number], ...typeof options]),
      },
      wrapStructured(({ repo, todo_id, execution_id, request_id, expected_revision, command }) => todoWorkflowCommand(repo as RepositoryRef, kind, {
        todo_id: todo_id as string, execution_id: execution_id as string, request_id: request_id as string,
        expected_revision: expected_revision as number, command: command as Record<string, unknown>,
      })),
    )
  }

  tool(
    'project_lifecycle',
    'Local project lifecycle. status: read the canonical lifecycle as JSON (patrol preflight); does not initialize. archive: archive the local project without deleting data or archiving the GitHub repository. restore: return an archived project to active maintenance without starting a patrol.',
    {
      repo: requiredRepoParam,
      action: z.enum(['status', 'archive', 'restore']).describe('status (read-only) | archive | restore'),
    },
    wrapHandler(({ repo, action }) => {
      if (action === 'archive') return projectArchive(repo as RepositoryRef)
      if (action === 'restore') return projectRestore(repo as RepositoryRef)
      return projectStatus(repo as RepositoryRef)
    }),
  )

  tool(
    'project_init',
    'Read or create config for an explicitly identified repository without binding an MCP session, running patrols or publishing remotely. Reports tracking-status=pending/configured/none; pending requires the host AI to ask about tracking sources, not infer from fork parent. Accept names or URLs as clues, verify candidates with repo_info, proactively show the full identity, clickable URL and description, then ask for confirmation before repo_config. No answer or failed lookup stays pending.',
    { repo: requiredRepoParam },
    async ({ repo }) => {
      try {
        const result = await projectInitResult(repo as RepositoryRef)
        return {
          content: [{ type: 'text' as const, text: result.markdown }],
          structuredContent: result.context,
        }
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { content: [{ type: 'text' as const, text: message }], isError: true }
      }
    },
  )

  tool(
    'patrol_run_get',
    'Load one previously recorded patrol Run, including snapshot, analysis, trace, Run state, and Action states.',
    {
      repo: requiredRepoParam,
      run_id: z.string().describe('Recorded patrol Run ID'),
    },
    wrapHandler(({ repo, run_id }) => patrolRunGet(repo as RepositoryRef, run_id as string)),
  )

  tool(
    'project_guidance',
    'Read an allowlisted set of repository guidance documents plus local contribbot knowledge for task planning.',
    { repo: requiredRepoParam },
    wrapHandler(({ repo }) => projectGuidance(repo as RepositoryRef)),
  )

  tool(
    'patrol_record',
    'Persist one patrol report with its observation snapshot, structured analysis, and audit trace.',
    {
      repo: requiredRepoParam,
      run_id: z.string().describe('Stable patrol run id, e.g. "20260711-120000-abc123"'),
      report: z.string().describe('Rendered markdown patrol report'),
      snapshot_json: z.string().describe('JSON object containing the observations used for analysis'),
      analysis_json: z.string().describe('JSON object containing the structured patrol analysis'),
      trace_json: z.string().describe('JSON array containing the ordered patrol execution trace'),
      run_json: z.string().optional().describe('JSON object containing the Patrol Run state'),
      actions_json: z.string().optional().describe('JSON array containing action execution states'),
    },
    wrapHandler(({ repo, run_id, report, snapshot_json, analysis_json, trace_json, run_json, actions_json }) => patrolRecord({
      repo: repo as RepositoryRef,
      run_id: run_id as string,
      report: report as string,
      snapshot_json: snapshot_json as string,
      analysis_json: analysis_json as string,
      trace_json: trace_json as string,
      run_json: run_json as string | undefined,
      actions_json: actions_json as string | undefined,
    })),
  )

  // ── Todos ──────────────────────────────────────────────

  tool(
    'todo_list',
    'List personal todos in the explicit repository project at ~/.contribbot/projects/v1/<repository-digest>/todos.yaml. Validates schema-v3 config; does not initialize or redirect storage to the parent.',
    {
      repo: requiredRepoParam,
      status: z.enum(TODO_STATUSES).optional().describe('Filter by status'),
    },
    wrapHandler(({ repo, status }) => todoList(repo as RepositoryRef, status as string | undefined)),
  )

  tool(
    'todo_add',
    'Add a personal todo. Optionally reference an issue to auto-detect type from labels.',
    {
      text: z.string().describe('Todo title, e.g. "研究 Cascader showSearch + loadData 共存方案"'),
      ref: z.string().optional().describe('标识：issue 编号（如 #259）或自定义名称（如 playground）'),
      repo: requiredRepoParam,
      request_id: z.string().optional().describe('Idempotency key chosen by the host for this one creation request and reused on retry (e.g. after a lost reply). Same key + same text/ref returns the original Todo; same key + different input is rejected without writing; a Todo deleted since is not recreated. Never derive it from the title.'),
    },
    wrapHandler(async ({ text, ref, repo, request_id }) => todoAdd(text as string, ref as string | undefined, repo as RepositoryRef, request_id as string | undefined)),
  )

  tool(
    'todo_done',
    'End a Todo without archiving. Managed execution requires an explicit completion intent and exact stable Todo ID; rechecks actual candidate/evidence and preserves verified, with_gaps, or stopped. Once the reviewed results exist and other closure conditions are satisfied, the same user statement may support acceptance of the objects actually observed and a whole-task completion decision; record only supported manual criteria, recheck all gates, then close without a duplicate confirmation. This never invents future evidence or enables conditional auto-completion. Archival is a separate explicit decision.',
    {
      item: z.string().describe('Exact stable Todo ID for managed completion; legacy calls also support display index, ref or title'),
      repo: requiredRepoParam,
      completion: completionSchema.optional().describe('Explicit managed closure intent after user approval. The MCP must run on the bound workspace machine; otherwise use the local helper.'),
    },
    wrapCompletion(({ item, repo, completion }) => todoDone(item as string, repo as RepositoryRef, completion as TodoCompletion | undefined), 'item'),
  )

  tool(
    'todo_archive',
    'Preview ended Todos by default; archive only explicitly selected stable IDs and exact preview snapshots. Never closes executions.',
    {
      repo: requiredRepoParam,
      selections: z.array(archiveSelectionSchema).max(1000).optional().describe('Only user-selected preview entries; omit for read-only preview, [] means no changes'),
      prepare: z.boolean().optional().describe('Explicitly assign missing stable IDs to eligible legacy terminal items and return a fresh preview; cannot be combined with selections'),
    },
    wrapHandler(({ repo, selections, prepare }) => todoArchive(repo as RepositoryRef, selections as ArchiveSelection[] | undefined, prepare as boolean | undefined)),
  )

  tool(
    'todo_maintain',
    'Low-frequency Todo maintenance. restore: return an exact archived Todo to the normal list, keeping its outcome; does not reopen or start. reopen: reopen an ended Todo as backlog with its identity and history; does not start. delete: delete a Todo permanently; one with execution history needs force=true after explicit confirmation. compact: compact the Todo archive by before or keep; removing execution history needs force=true after explicit confirmation; pass neither to see stats.',
    {
      repo: requiredRepoParam,
      action: z.enum(['restore', 'reopen', 'delete', 'compact']).describe('restore | reopen | delete | compact'),
      item: z.string().optional().describe('restore/reopen: exact stable Todo ID. delete: global display index, exact ref (#123 or custom-ref), exact title, or title substring. Not used by compact.'),
      force: z.boolean().optional().describe('delete/compact: required when execution history would be removed; use only after explicit confirmation'),
      before: z.string().optional().describe('compact: remove entries archived before this date (YYYY-MM-DD). Mutually exclusive with keep.'),
      keep: z.number().optional().describe('compact: keep only the latest N entries. Mutually exclusive with before.'),
    },
    wrapHandler(async ({ repo, action, item, force, before, keep }) => {
      const misplaced = action === 'compact'
        ? (item !== undefined ? ['item'] : [])
        : [['before', before], ['keep', keep], ...(action === 'delete' ? [] : [['force', force]])].filter(([, value]) => value !== undefined).map(([name]) => name as string)
      if (misplaced.length) throw new Error(`todo_maintain action=${action} does not take: ${misplaced.join(', ')}.`)
      if (action === 'compact') {
        return todoCompact(before as string | undefined, keep as number | undefined, repo as RepositoryRef, force as boolean | undefined)
      }
      if (typeof item !== 'string' || !item) throw new Error(`todo_maintain action=${action} requires item.`)
      if (action === 'restore') return todoRestore(item, repo as RepositoryRef)
      if (action === 'reopen') return todoReopen(item, repo as RepositoryRef)
      return todoDelete(item, repo as RepositoryRef, force as boolean | undefined)
    }),
  )

  tool(
    'todo_activate',
    'Activate or resume a todo: fetch issue details, assess difficulty, and create an execution. Passing an archived Todo stable id restores the same aggregate and preserves execution history.',
    {
      item: z.string().describe('Todo global display index, exact ref (#123 or custom-ref), exact title, or title substring'),
      branch: z.string().optional().describe('Branch name suggested by LLM based on repo conventions. If omitted, uses default: prefix/number-slug'),
      repo: requiredRepoParam,
    },
    wrapHandler(async ({ item, branch, repo }) => todoActivate(item as string, branch as string | undefined, repo as RepositoryRef)),
  )

  tool(
    'todo_detail',
    'View Todo identity, lifecycle, execution history, and independent read-only progress for linked PRs. PR observations are not acceptance evidence; existing review feedback is refreshed.',
    {
      item: z.string().describe('Todo global display index, exact ref (#123 or custom-ref), exact title, or title substring'),
      repo: requiredRepoParam,
    },
    wrapHandler(async ({ item, repo }) => todoDetail(item as string, repo as RepositoryRef)),
  )

  tool(
    'todo_update',
    'Update an open todo status, append a PR association without changing its lifecycle, link a branch, or add notes. Use todo_done to complete without archiving; use todo_maintain(action=reopen) for ended tasks.',
    {
      item: z.string().describe('Todo global display index, exact ref (#123 or custom-ref), exact title, or title substring'),
      status: z.enum(TODO_UPDATABLE_STATUSES).optional().describe('New non-terminal status. Use todo_done for completion, todo_cancel for unmanaged cancellation, or todo_control for managed pause/cancellation.'),
      pr: z.number().int().positive().safe().optional().describe('PR in this managed repo, not a foreign target; preserves earlier associations and Todo status'),
      branch: z.string().optional().describe('Branch name to associate with the todo'),
      note: z.string().optional().describe('Note to append to implementation record'),
      repo: requiredRepoParam,
    },
    wrapHandler(({ item, status, pr, branch, note, repo }) =>
      todoUpdate(item as string, { status: status as string | undefined, pr: pr as number | undefined, branch: branch as string | undefined, note: note as string | undefined }, repo as RepositoryRef),
    ),
  )

  tool(
    'todo_progress',
    'Update the current Todo execution recovery cursor: phase, next step, blocker, and append-only evidence. Use todo_activate first.',
    {
      item: z.string().describe('Todo global display index, exact ref (#123 or custom-ref), exact title, or title substring'),
      phase: z.enum(TODO_EXECUTION_PHASES).optional().describe('Current execution phase'),
      next: z.string().optional().describe('Concrete next action required to resume work'),
      blocked_on: z.string().nullable().optional().describe('Current blocker, or null to clear it'),
      evidence: z.array(z.object({
        source: z.enum(TODO_EVIDENCE_SOURCES),
        locator: z.string(),
        observed_at: z.string(),
        digest: z.string(),
        revision: z.string().optional(),
        note: z.string().optional(),
      })).optional().describe('Evidence to append to the current execution'),
      repo: requiredRepoParam,
    },
    wrapHandler(({ item, phase, next, blocked_on, evidence, repo }) =>
      todoProgress(item as string, {
        phase: phase as typeof TODO_EXECUTION_PHASES[number] | undefined,
        next: next as string | undefined,
        ...((blocked_on !== undefined) ? { blocked_on: blocked_on as string | null } : {}),
        evidence: evidence as Parameters<typeof todoProgress>[1]['evidence'],
      }, repo as RepositoryRef),
    ),
  )

  tool(
    'todo_claim',
    'Claim items from an issue: post a comment on GitHub and record locally. Use after todo_activate when LLM identifies claimable work in the issue body (subtasks, table rows, scope areas, or the whole issue).',
    {
      item: z.string().describe('Todo global display index, exact ref (#123 or custom-ref), exact title, or title substring'),
      items: z.array(z.string()).describe('Work items to claim, identified by LLM from issue body'),
      repo: requiredRepoParam,
    },
    wrapHandler(async ({ item, items, repo }) =>
      todoClaim(item as string, items as string[], repo as RepositoryRef),
    ),
  )

  // ── Bounties ──────────────────────────────────────────────

  tool(
    'bounty_create',
    'Create an optional bounty for a GitHub issue or contribbot todo. Records payout rail metadata; does not custody funds.',
    {
      repo: requiredRepoParam,
      title: z.string().describe('Bounty title'),
      amount: z.string().describe('Bounty amount as a decimal string, e.g. "25"'),
      rail: z.enum(['arc-usdc', 'github-sponsors', 'manual']).describe('Preferred payout rail'),
      ref: z.string().optional().describe('Issue ref or custom todo ref, e.g. "#123" or "agora-bounty"'),
      currency: z.string().optional().describe('Currency label (default: USDC)'),
      creator: z.string().optional().describe('Creator GitHub username or label'),
    },
    wrapHandler(async ({ repo, title, amount, rail, ref, currency, creator }) =>
      bountyCreate(
        {
          title: title as string,
          amount: amount as string,
          rail: rail as 'arc-usdc' | 'github-sponsors' | 'manual',
          ref: ref as string | undefined,
          currency: currency as string | undefined,
          creator: creator as string | undefined,
        },
        repo as RepositoryRef,
      ),
    ),
  )

  tool(
    'bounty_list',
    'List optional contribution bounties for a repository.',
    {
      repo: requiredRepoParam,
      status: z.enum(['open', 'claimed', 'ready', 'settled', 'cancelled']).optional().describe('Filter by bounty status'),
    },
    wrapHandler(async ({ repo, status }) => bountyList(repo as RepositoryRef, status as string | undefined)),
  )

  tool(
    'bounty_detail',
    'Show one bounty with claim, PR, and settlement status.',
    {
      repo: requiredRepoParam,
      id: z.string().describe('Bounty id or ref, e.g. "bounty-1" or "#123"'),
    },
    wrapHandler(async ({ repo, id }) => bountyDetail(id as string, repo as RepositoryRef)),
  )

  tool(
    'bounty_claim',
    'Claim a bounty and record claimant payout details. Returns markdown that can be posted to GitHub.',
    {
      repo: requiredRepoParam,
      id: z.string().describe('Bounty id or ref, e.g. "bounty-1" or "#123"'),
      claimant: z.string().describe('Claimant GitHub username or label'),
      claimant_wallet: z.string().optional().describe('Wallet address for rails such as arc-usdc'),
      claim_note: z.string().optional().describe('Claim note or scope statement'),
    },
    wrapHandler(async ({ repo, id, claimant, claimant_wallet, claim_note }) =>
      bountyClaim(
        id as string,
        {
          claimant: claimant as string,
          claimant_wallet: claimant_wallet as string | undefined,
          claim_note: claim_note as string | undefined,
        },
        repo as RepositoryRef,
      ),
    ),
  )

  tool(
    'bounty_link_pr',
    'Link a bounty to a GitHub pull request.',
    {
      repo: requiredRepoParam,
      id: z.string().describe('Bounty id or ref, e.g. "bounty-1" or "#123"'),
      pr: z.number().describe('Pull request number'),
    },
    wrapHandler(async ({ repo, id, pr }) => bountyLinkPr(id as string, pr as number, repo as RepositoryRef)),
  )

  tool(
    'bounty_mark_ready',
    'Mark a claimed bounty ready for settlement after maintainer review.',
    {
      repo: requiredRepoParam,
      id: z.string().describe('Bounty id or ref, e.g. "bounty-1" or "#123"'),
    },
    wrapHandler(async ({ repo, id }) => bountyMarkReady(id as string, repo as RepositoryRef)),
  )

  tool(
    'bounty_settle',
    'Record bounty settlement through Arc USDC, GitHub Sponsors, or manual payout. For Arc USDC MVP, records transaction/instruction metadata.',
    {
      repo: requiredRepoParam,
      id: z.string().describe('Bounty id or ref, e.g. "bounty-1" or "#123"'),
      rail: z.enum(['arc-usdc', 'github-sponsors', 'manual']).describe('Settlement rail'),
      tx: z.string().optional().describe('Transaction hash or external payment reference'),
      note: z.string().optional().describe('Settlement note'),
    },
    wrapHandler(async ({ repo, id, rail, tx, note }) =>
      bountySettle(
        id as string,
        {
          rail: rail as 'arc-usdc' | 'github-sponsors' | 'manual',
          tx: tx as string | undefined,
          note: note as string | undefined,
        },
        repo as RepositoryRef,
      ),
    ),
  )

  // ── Issues & PRs ─────────────────────────────────────────

  tool(
    'issue_list',
    'Search issues by state, labels, or keywords',
    {
      repo: requiredRepoParam,
      state: z.enum(['open', 'closed']).optional().describe('Filter: open | closed (default: open)'),
      labels: z.string().optional().describe('Comma-separated labels, e.g. "bug,sync"'),
      query: z.string().optional().describe('Additional search keywords'),
    },
    wrapHandler(async ({ repo, state, labels, query }) =>
      issueList(repo as RepositoryRef, state as string | undefined, labels as string | undefined, query as string | undefined),
    ),
  )

  tool(
    'pr_list',
    'Search pull requests by state or keywords',
    {
      repo: requiredRepoParam,
      state: z.enum(['open', 'closed', 'merged']).optional().describe('Filter: open | closed | merged (default: open)'),
      query: z.string().optional().describe('Additional search keywords'),
    },
    wrapHandler(async ({ repo, state, query }) =>
      prList(repo as RepositoryRef, state as string | undefined, query as string | undefined),
    ),
  )

  tool(
    'issue_detail',
    'Issue details: title, labels, linked PRs, upstream references, comments summary',
    {
      issue_number: z.number().describe('GitHub issue number'),
      repo: requiredRepoParam,
    },
    wrapHandler(async ({ issue_number, repo }) => issueDetail(issue_number as number, repo as RepositoryRef)),
  )

  tool(
    'pr_summary',
    'PR summary: author, status, changed files grouped by component, CI checks, reviews',
    {
      pr_number: z.number().describe('GitHub PR number'),
      repo: requiredRepoParam,
    },
    wrapHandler(async ({ pr_number, repo }) => prSummary(pr_number as number, repo as RepositoryRef)),
  )

  tool(
    'comment_create',
    'Create a comment on an issue or PR',
    {
      issue_number: z.number().describe('Issue or PR number'),
      body: z.string().describe('Comment body (markdown)'),
      repo: requiredRepoParam,
    },
    wrapHandler(async ({ issue_number, body, repo }) =>
      commentCreate(issue_number as number, body as string, repo as RepositoryRef),
    ),
  )

  tool(
    'issue_close',
    'Close a GitHub issue after explicit user authorization, optionally complete its linked Todo. Managed completion requires exact Todo/execution IDs and preflight before GitHub effects. Omitting todo_item means remote-only, never an automatic fallback after failure.',
    {
      issue_number: z.number().describe('Issue number to close'),
      comment: z.string().optional().describe('Closing comment'),
      todo_item: z.string().optional().describe('Todo global display index, exact ref, or title match to mark as done'),
      repo: requiredRepoParam,
      completion: completionSchema.optional().describe('Managed linked closure intent. Requires todo_item to be the exact stable Todo ID; missing/invalid linkage fails before GitHub calls.'),
    },
    wrapCompletion(async ({ issue_number, comment, todo_item, repo, completion }) =>
      issueClose(issue_number as number, comment as string | undefined, todo_item as string | undefined, repo as RepositoryRef, completion as TodoCompletion | undefined),
    'todo_item'),
  )

  tool(
    'issue_create',
    'Create a GitHub issue, optionally link to upstream commit and auto-create todo',
    {
      title: z.string().describe('Issue title'),
      body: z.string().optional().describe('Issue body (markdown)'),
      labels: z.string().optional().describe('Comma-separated labels, e.g. "bug,sync"'),
      upstream_sha: z.string().optional().describe('Upstream daily commit SHA to link'),
      upstream_repo: relatedRepoSchema.optional().describe('Complete upstream repository identity: platform, instance, and path'),
      auto_todo: z.boolean().optional().describe('Auto-create a todo for this issue (default: true)'),
      repo: requiredRepoParam,
    },
    wrapHandler(async ({ title, body, labels, upstream_sha, upstream_repo, auto_todo, repo }) =>
      issueCreate(
        title as string, body as string | undefined, labels as string | undefined,
        upstream_sha as string | undefined, upstream_repo as RepositoryRef | undefined,
        auto_todo as boolean | undefined, repo as RepositoryRef,
      ),
    ),
  )

  tool(
    'pr_update',
    'Update a pull request (title, body, state, draft)',
    {
      pr_number: z.number().describe('PR number'),
      title: z.string().optional().describe('New title'),
      body: z.string().optional().describe('New body'),
      state: z.enum(['open', 'closed']).optional().describe('New state'),
      draft: z.boolean().optional().describe('Draft status'),
      repo: requiredRepoParam,
    },
    wrapHandler(async ({ pr_number, title, body, state, draft, repo }) =>
      prUpdate(pr_number as number, { title, body, state, draft } as Record<string, unknown>, repo as RepositoryRef),
    ),
  )

  tool(
    'pr_create',
    'Create a pull request and optionally link a Todo in the managed repo. An explicit target_repo may be uninitialized.',
    {
      title: z.string().describe('PR title'),
      head: z.string().optional().describe('Source branch. For a different target_repo, explicit owner:branch is required; otherwise the linked Todo branch may be used.'),
      base: z.string().optional().describe('Target branch. Required for a different target_repo; otherwise defaults to main.'),
      body: z.string().optional().describe('PR description (markdown)'),
      draft: z.boolean().optional().describe('Create as draft PR (default: false)'),
      todo_item: z.string().optional().describe('Todo stable ID, global display index, exact ref, or title match to link; preserves lifecycle and earlier PR associations'),
      repo: requiredRepoParam,
      target_repo: relatedRepoSchema.optional().describe('Complete PR destination identity; defaults to the managed repo and need not be initialized.'),
    },
    wrapHandler(async ({ title, head, base, body, draft, todo_item, repo, target_repo }) =>
      prCreate(
        title as string, head as string, base as string | undefined,
        body as string | undefined, draft as boolean | undefined,
        todo_item as string | undefined, repo as RepositoryRef, target_repo as RepositoryRef | undefined,
      ),
    ),
  )

  tool(
    'pr_review_comments',
    'List all review comments on a PR with comment IDs, diff context, and content',
    {
      pr_number: z.number().describe('PR number'),
      repo: requiredRepoParam,
    },
    wrapHandler(async ({ pr_number, repo }) => prReviewComments(pr_number as number, repo as RepositoryRef)),
  )

  tool(
    'pr_review_reply',
    'Reply to a specific review comment on a PR',
    {
      pr_number: z.number().describe('PR number'),
      comment_id: z.number().describe('Review comment ID (from pr_review_comments)'),
      body: z.string().describe('Reply content (markdown)'),
      repo: requiredRepoParam,
    },
    wrapHandler(async ({ pr_number, comment_id, body, repo }) =>
      prReviewReply(pr_number as number, comment_id as number, body as string, repo as RepositoryRef),
    ),
  )

  // ── Discussions ───────────────────────────────────────────

  tool(
    'discussion_list',
    'List GitHub Discussions, optionally filtered by category',
    {
      repo: requiredRepoParam,
      category: z.string().optional().describe('Filter by category name, e.g. "Q&A"'),
    },
    wrapHandler(async ({ repo, category }) => discussionList(repo as RepositoryRef, category as string | undefined)),
  )

  tool(
    'discussion_detail',
    'Discussion details with all comments',
    {
      discussion_number: z.number().describe('Discussion number'),
      repo: requiredRepoParam,
    },
    wrapHandler(async ({ discussion_number, repo }) => discussionDetail(discussion_number as number, repo as RepositoryRef)),
  )

  // ── Actions ───────────────────────────────────────────────

  tool(
    'actions_status',
    'GitHub Actions status, optionally scoped to a branch or an exact PR head SHA.',
    {
      repo: requiredRepoParam,
      branch: z.string().optional().describe('Filter by branch name'),
      pr_number: z.number().int().positive().optional().describe('Resolve this PR and inspect runs/checks for its head SHA'),
    },
    wrapHandler(async ({ repo, branch, pr_number }) => actionsStatus(repo as RepositoryRef, branch as string | undefined, pr_number as number | undefined)),
  )

  // ── Security ──────────────────────────────────────────────

  tool(
    'security_overview',
    'Security alerts: Dependabot vulnerabilities, code scanning alerts',
    { repo: requiredRepoParam },
    wrapHandler(async ({ repo }) => securityOverview(repo as RepositoryRef)),
  )

  // ── Sync & Dependencies ───────────────────────────────────

  tool(
    'upstream_sync_check',
    'Compare upstream release changelog (fork source or external upstream) with target repo sync status. Groups by feat/fix. history=true instead lists the saved, verified source/version/target-branch release reports (legacy sync/*.md files are preserved but not read).',
    {
      version: z.string().optional().describe('Release version, e.g. "5.24.0". Omit to check the latest release.'),
      upstream_repo: relatedRepoSchema.optional().describe('Complete upstream repository identity: platform, instance, and path. Required unless history=true.'),
      repo: requiredRepoParam,
      target_branch: z.string().optional().describe('Branch in target repo to check sync status against, e.g. "feature/dev". Omit to search all branches.'),
      save: z.boolean().optional().describe('Save a source/version/target-branch identified report under the target project sync/releases/v1 directory. Legacy sync/*.md reports are not imported.'),
      history: z.boolean().optional().describe('List saved reports for repo instead of checking; takes no other parameters'),
    },
    wrapHandler(async ({ version, upstream_repo, repo, target_branch, save, history }) => {
      if (history) {
        const extra = Object.entries({ version, upstream_repo, target_branch, save }).filter(([, value]) => value !== undefined).map(([name]) => name)
        if (extra.length) throw new Error(`upstream_sync_check history=true does not take: ${extra.join(', ')}.`)
        return syncHistory(repo as RepositoryRef)
      }
      if (!upstream_repo) throw new Error('upstream_sync_check requires upstream_repo unless history=true.')
      return upstreamSyncCheck(
        version as string | undefined, upstream_repo as RepositoryRef,
        repo as RepositoryRef, (save as boolean | undefined) ?? false,
        target_branch as string | undefined,
      )
    }),
  )

  tool(
    'upstream_list',
    'Upstream sync status. Without version: overview of versions and the daily commits summary, optionally filtered by upstream_repo. With version (and upstream_repo): that version\'s sync details or implementation record.',
    {
      repo: requiredRepoParam,
      upstream_repo: relatedRepoSchema.optional().describe('Complete upstream repository identity: filter for the overview, required with version'),
      version: z.string().optional().describe('Release version for details, e.g. "6.3.1"'),
    },
    wrapHandler(async ({ repo, upstream_repo, version }) => {
      if (version === undefined) return upstreamList(repo as RepositoryRef, upstream_repo as RepositoryRef | undefined)
      if (!upstream_repo) throw new Error('upstream_list with version requires upstream_repo.')
      return upstreamDetail(upstream_repo as RepositoryRef, version as string, repo as RepositoryRef)
    }),
  )

  tool(
    'upstream_update',
    'Update upstream sync item: status, PR, difficulty',
    {
      upstream_repo: relatedRepoSchema.describe('Complete upstream repository identity: platform, instance, and path'),
      version: z.string().describe('Release version'),
      item_index: z.number().describe('Item index (1-based)'),
      status: z.enum(UPSTREAM_ITEM_STATUSES).optional().describe('New status'),
      pr: z.number().optional().describe('PR number'),
      difficulty: z.enum(TODO_DIFFICULTIES).optional().describe('Difficulty'),
      repo: requiredRepoParam,
    },
    wrapHandler(({ upstream_repo, version, item_index, status, pr, difficulty, repo }) =>
      upstreamUpdate(
        upstream_repo as RepositoryRef, version as string, item_index as number,
        { status: status as string | undefined, pr: pr as number | undefined, difficulty: difficulty as string | undefined },
        repo as RepositoryRef,
      ),
    ),
  )

  tool(
    'upstream_daily',
    'Fetch commits from upstream repo (fork source or external upstream) since last tracked version. First run: shows releases to pick baseline.',
    {
      upstream_repo: relatedRepoSchema.describe('Complete upstream repository identity: platform, instance, and path'),
      since_tag: z.string().optional().describe('Baseline version tag for first-time init, e.g. "5.20.0"'),
      repo: requiredRepoParam,
    },
    wrapHandler(async ({ upstream_repo, since_tag, repo }) =>
      upstreamDaily(upstream_repo as RepositoryRef, repo as RepositoryRef, since_tag as string | undefined),
    ),
  )

  tool(
    'upstream_daily_act',
    'Mark a daily commit with an action: skip, todo, issue, pr, or synced',
    {
      upstream_repo: relatedRepoSchema.describe('Complete upstream repository identity: platform, instance, and path'),
      sha: z.string().describe('Commit SHA (or prefix)'),
      action: z.enum(DAILY_COMMIT_ACTIONS).describe('Action'),
      ref: z.string().optional().describe('Related issue/PR reference, e.g. "#42"'),
      repo: requiredRepoParam,
    },
    wrapHandler(({ upstream_repo, sha, action, ref, repo }) =>
      upstreamDailyAct(upstream_repo as RepositoryRef, sha as string, action as string, ref as string | undefined, repo as RepositoryRef),
    ),
  )

  tool(
    'upstream_daily_skip_noise',
    'Batch skip all noise commits (CI, deps, build, etc.)',
    {
      upstream_repo: relatedRepoSchema.describe('Complete upstream repository identity: platform, instance, and path'),
      repo: requiredRepoParam,
    },
    wrapHandler(({ upstream_repo, repo }) => upstreamDailySkipNoise(upstream_repo as RepositoryRef, repo as RepositoryRef)),
  )

  tool(
    'upstream_compact',
    'Compact upstream daily commits: remove old processed entries by date or keep count. Pass no params to see stats.',
    {
      upstream_repo: relatedRepoSchema.describe('Complete upstream repository identity: platform, instance, and path'),
      before: z.string().optional().describe('Remove processed commits before this date (YYYY-MM-DD). Mutually exclusive with keep.'),
      keep: z.number().optional().describe('Keep only the latest N processed commits. Mutually exclusive with before.'),
      repo: requiredRepoParam,
    },
    wrapHandler(async ({ upstream_repo, before, keep, repo }) =>
      upstreamCompact(upstream_repo as RepositoryRef, before as string | undefined, keep as number | undefined, repo as RepositoryRef),
    ),
  )

  tool(
    'contribution_stats',
    'Personal contribution stats: PRs created, issues opened, reviews given',
    {
      days: z.number().optional().describe('Stats period in days (default: 7)'),
      author: z.string().optional().describe('GitHub username (default: current user)'),
      repo: optionalRepoParam.describe('Complete target repository identity; omit for all tracked projects'),
    },
    wrapHandler(async ({ days, author, repo }) =>
      contributionStats(days as number | undefined, author as string | undefined, repo as RepositoryRef | undefined),
    ),
  )

  // ── Knowledge (Resource + Tool) ─────────────────────────

  server.resource(
    'knowledge',
    new ResourceTemplate('knowledge://project/{digest}/{knowledgeName}', {
      list: async () => ({
        resources: listAllKnowledge().map(k => ({
          uri: `knowledge://project/${k.digest}/${k.name}`,
          name: `${k.repo} / ${k.name}`,
          description: k.description,
          mimeType: 'text/markdown',
        })),
      }),
    }),
    {
      title: 'Knowledge',
      description: 'Project knowledge stored in ~/.contribbot/projects/v1/<digest>/knowledge/',
      mimeType: 'text/markdown',
    },
    async (uri, { digest, knowledgeName }) => {
      try {
        const content = readKnowledge(digest as string, knowledgeName as string)
        return {
          contents: [{
            uri: uri.href,
            mimeType: 'text/markdown',
            text: content ?? `Knowledge "${knowledgeName}" not found in project ${digest}.`,
          }],
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        return {
          contents: [{
            uri: uri.href,
            mimeType: 'text/plain',
            text: `Error reading knowledge: ${msg}`,
          }],
        }
      }
    },
  )

  tool(
    'knowledge_write',
    'Create or update project knowledge in the requested schema v3 project knowledge directory',
    {
      name: z.string().describe('Knowledge directory name, e.g. "upstream-sync"'),
      content: z.string().describe('Full README.md content including frontmatter'),
      repo: requiredRepoParam,
    },
    wrapHandler(({ name, content, repo }) => knowledgeWrite(name as string, content as string, repo as RepositoryRef)),
  )

  tool(
    'knowledge_propose_update',
    'Propose a reviewable update to project knowledge (does NOT write the canonical entry). Use after reasoning over task context to suggest durable knowledge; the maintainer applies it later.',
    {
      target: z.string().describe('Knowledge entry name to create/update, e.g. "ci-conventions"'),
      action: z.enum(KNOWLEDGE_PROPOSAL_ACTIONS).describe('create (new entry) | append (add to existing) | revise (replace existing with full new content)'),
      source_type: z.enum(KNOWLEDGE_SOURCE_TYPES).describe('Where this learning came from'),
      title: z.string().describe('Short proposal title'),
      rationale: z.string().describe('Why this belongs in durable project knowledge'),
      proposed_content: z.string().describe('Proposed markdown content (for revise, the FULL revised entry)'),
      source_ref: z.string().optional().describe('Source id, e.g. issue/PR number or todo ref'),
      repo: requiredRepoParam,
    },
    wrapHandler(({ target, action, source_type, title, rationale, proposed_content, source_ref, repo }) =>
      knowledgeProposeUpdate({
        repo: repo as RepositoryRef,
        target: target as string,
        action: action as string,
        source_type: source_type as string,
        title: title as string,
        rationale: rationale as string,
        proposed_content: proposed_content as string,
        source_ref: source_ref as string | undefined,
      }),
    ),
  )

  tool(
    'knowledge_proposals',
    'List knowledge proposals (pending/applied/rejected/rolled_back) for review. Use to get a proposal ID before applying, rejecting, or auditing a rollback.',
    {
      repo: requiredRepoParam,
      status: z.enum(KNOWLEDGE_PROPOSAL_STATUSES).optional().describe('Filter by status'),
    },
    wrapHandler(({ repo, status }) => knowledgeProposals(repo as RepositoryRef, status as string | undefined)),
  )

  tool(
    'knowledge_apply_update',
    'Apply an approved knowledge proposal into the canonical knowledge entry, with a provenance footer and audit trail.',
    {
      proposal_id: z.string().describe('Proposal ID, e.g. "kp-1"'),
      repo: requiredRepoParam,
    },
    wrapHandler(({ proposal_id, repo }) => knowledgeApplyUpdate(repo as RepositoryRef, proposal_id as string)),
  )

  tool(
    'knowledge_reject_update',
    'Reject a pending knowledge proposal. Canonical knowledge is not modified.',
    {
      proposal_id: z.string().describe('Proposal ID, e.g. "kp-1"'),
      reason: z.string().optional().describe('Optional reason for rejection'),
      repo: requiredRepoParam,
    },
    wrapHandler(({ proposal_id, reason, repo }) => knowledgeRejectUpdate(repo as RepositoryRef, proposal_id as string, reason as string | undefined)),
  )

  tool(
    'knowledge_rollback_update',
    'Rollback an applied knowledge proposal using the pre-apply snapshot recorded during apply.',
    {
      proposal_id: z.string().describe('Applied proposal ID, e.g. "kp-1"'),
      repo: requiredRepoParam,
    },
    wrapHandler(({ proposal_id, repo }) => knowledgeRollbackUpdate(repo as RepositoryRef, proposal_id as string)),
  )

  // ── MCP Prompts (enhanced versions of Skills, using MCP tools) ──
  // A prompt is registered only when every group it needs is on. Steps that use the github group
  // fall back to the host's own GitHub capability when that group is off.
  const viaGitHub = (tools: string, fallback: string) => has('github') ? tools : `${fallback} with the host's own GitHub capability (for example \`gh\`)`

  if (has('project') && has('upstream') && has('delivery')) server.registerPrompt('daily-sync', {
    title: 'Daily Upstream Sync',
    description: 'Enhanced workflow: check project mode, sync fork, fetch upstream commits, skip noise, triage remaining',
  }, () => ({
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: [
          'Execute the daily upstream sync workflow for the confirmed project.',
          'Identify the project from the conversation or verify the requested target; ask if ambiguous. Pass its complete {platform, instance, path} as repo to every repository-scoped tool.',
          '',
          '1. `repo_config` — check project mode (none/fork/fork+tracking/tracking)',
          '2. If parent is confirmed and this is a fork: `sync_fork` only with explicit authorization to update the managed repository',
          '3. For each tracking source (fork source and/or external upstream):',
          '   - `upstream_daily` — fetch new commits since last tracked version',
          '   - `upstream_daily_skip_noise` — batch skip CI/deps/build noise',
          '   - Review remaining pending commits and suggest actions',
          '   - For relevant commits: create issues or link to existing ones via `upstream_daily_act`',
          `4. If mode is "none": skip upstream tracking, ${viaGitHub('show project_dashboard + issue_list + actions_status + security_overview', 'show open issues, CI and security alerts')}`,
          '',
          'Show a summary when done: mode, how many new, skipped, linked, and still pending per tracking source.',
        ].join('\n'),
      },
    }],
  }))

  if (has('project') && has('todo') && has('delivery')) server.registerPrompt('start-task', {
    title: 'Start Task',
    description: 'Enhanced workflow: enter project context, pick a todo, activate it, review details',
    argsSchema: {
      item: z.string().optional().describe('Todo item to activate (global display index, exact ref, or title match)'),
    },
  }, ({ item }) => ({
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: [
          'Start a task in the confirmed project:',
          'Identify the project from the conversation or verify the requested target; ask if ambiguous. Pass its complete {platform, instance, path} as repo to every repository-scoped tool.',
          '',
          '1. `repo_config` — check project mode, if fork suggest sync_fork first',
          `2. ${viaGitHub('`project_dashboard`', 'Review open issues, PRs and recent activity')} — understand project state`,
          '3. `todo_list` — review current todos',
          item
            ? `4. \`todo_activate(item="${item}")\` — activate the specified todo`
            : '4. Help me pick a todo to work on based on priority and difficulty',
          '5. `todo_detail` — review execution recovery state, implementation record and context',
          ...(has('execution') ? [
            '6. `todo_context` — read `next_suggestion` with its sources. For an existing managed execution, follow it from the stored plan and do not re-plan. For new tracked development work, propose a versioned plan with `todo_plan` (goal, scope, acceptance, deliverables) and record the user\'s real confirmation before changing files; plan confirmation is not result acceptance. If only a design was asked for, deliver only the design.',
            '7. If `todo_plan` or the local execution helper is unavailable, say what is missing and how to fix it. Do not silently fall back to an unmanaged record and call it managed.',
          ] : [
            '6. The execution tool group is off, so managed plans are unavailable. Say so, show how to enable it with `contribbot_tools`, and only keep an unmanaged record if the user chooses that: then `todo_progress` sets phase=execute and the first concrete next step.',
          ]),
          `${has('execution') ? 8 : 7}. Summarize: what the task is, related issues/discussions, suggested approach and the suggested next step with its sources`,
        ].join('\n'),
      },
    }],
  }))

  if (has('delivery')) server.registerPrompt('pre-submit', {
    title: 'Pre-Submit Check',
    description: 'Enhanced workflow: review PR changes, check CI, review comments, security alerts, prepare for merge',
    argsSchema: {
      pr: z.string().describe('PR number to review'),
    },
  }, ({ pr }) => ({
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: [
          `Pre-submit check for PR #${pr} in the confirmed project:`,
          'Identify the project from the conversation or verify the requested target; ask if ambiguous. Pass its complete {platform, instance, path} as repo to every repository-scoped tool.',
          '',
          `1. ${viaGitHub('`pr_summary`', 'Read the PR diff and description')} — review PR changes and description`,
          `2. ${viaGitHub('`pr_review_comments`', 'List the review comments')} — ensure none unresolved`,
          `3. ${viaGitHub('`actions_status`', 'Check the CI runs')} — verify CI is passing`,
          `4. ${viaGitHub('`security_overview`', 'Check security alerts')} — check for security alerts`,
          `5. If review comments need replies, ${viaGitHub('use `pr_review_reply`', 'reply')}`,
          '6. Pass todo_item to pr_create for automatic linkage. For a different destination pass target_repo, an explicit owner:branch head, and base; repo stays the managed project. Recover the exact original request on partial failure without publishing twice.',
          '7. Report: CI status, unresolved comments, security alerts, merge readiness',
        ].join('\n'),
      },
    }],
  }))

  if (has('project') && has('todo') && has('upstream')) server.registerPrompt('weekly-review', {
    title: 'Weekly Review',
    description: 'Enhanced workflow: review contribution stats, todo progress, upstream sync status, and preview ended todos for optional explicit archival',
  }, () => ({
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: [
          'Weekly review:',
          'If the user specified a project or the conversation has a confirmed project, review that project. Otherwise use the cross-project overview. Verify ambiguous targets before proceeding. Pass the complete {platform, instance, path} as repo to every repository-scoped tool.',
          '',
          'For a confirmed project:',
          `1. ${viaGitHub('`contribution_stats`', 'Count this week\'s PRs, issues and reviews')} — PR/issue/review counts this week`,
          '2. `todo_list` — which todos progressed, which are stuck',
          '3. `upstream_list` — upstream sync coverage (skip for none mode)',
          '4. `todo_archive(repo)` — preview ended todos only; archive only after the user explicitly selects exact Todo IDs and preview snapshots',
          '5. Summary: wins, blockers, focus for next week',
          '',
          'For a cross-project overview:',
          '1. `project_list` — overview all tracked projects',
          '2. For each active project:',
          `   - ${viaGitHub('`contribution_stats`', 'Count this week\'s activity')} — this week's activity`,
          '   - `todo_list` — stuck items',
          '   - `upstream_list` — sync gaps',
          '3. For each project, `todo_archive(repo)` — preview ended todos only; archive only after the user explicitly selects exact Todo IDs and preview snapshots',
          '4. Cross-project summary: total output, blockers, priorities for next week',
        ].join('\n'),
      },
    }],
  }))

  return server
}
