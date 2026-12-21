import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { formatGuard } from '../../services/formatter.js';
import type { GuardDecision } from '../../services/budget-guard-service.js';
import { periodShape, readOnlyTool, textResult, toQuery, type ToolContext } from './shared.js';

/**
 * The budget guard over MCP (issue #12): warn before the expensive prompt.
 *
 * When the decision is `warn` or `over` and the client declares elicitation
 * support, the server asks the PERSON -- through the client's own dialog,
 * not through the model -- whether to proceed anyway. That is the part a
 * batch CLI can never do, and the reason this is a tool an agent calls
 * before starting costly work rather than a report it reads afterwards.
 *
 * Honest limits, stated in the result rather than hidden:
 * - Elicitation only happens inside this tool call. Nothing here can
 *   intercept a prompt the agent never checks first; the status-line warning
 *   and the context hook cover the paths that do not go through a tool.
 * - A client without elicitation support (or a person who declines to
 *   answer) gets the warning as text, and the agent is told to relay it and
 *   ask before proceeding -- the guard never silently waves work through.
 */
export interface ElicitOutcome {
  /** True when an elicitation dialog was actually shown. */
  asked: boolean;
  /** The person's answer, when they gave one. */
  proceed?: boolean;
  /** Why no dialog was shown, when none was. */
  reason?: string;
}

type ElicitFn = (params: {
  message: string;
  requestedSchema: {
    type: 'object';
    properties: Record<string, { type: 'boolean'; title: string; description?: string }>;
    required: string[];
  };
}) => Promise<{ action: string; content?: Record<string, unknown> }>;

export async function askBeforeProceeding(
  decision: GuardDecision,
  elicit: ElicitFn | undefined,
): Promise<ElicitOutcome> {
  if (decision.level === 'ok') return { asked: false, reason: 'within budget; nothing to ask' };
  if (!elicit) {
    return {
      asked: false,
      reason:
        'this MCP client does not declare elicitation support, so the warning is ' +
        'returned as text for the agent to relay',
    };
  }
  try {
    const result = await elicit({
      message:
        `${decision.warning ?? decision.reason}\n\n` + 'Proceed with the planned work anyway?',
      requestedSchema: {
        type: 'object',
        properties: {
          proceed: {
            type: 'boolean',
            title: 'Proceed anyway',
            description: 'Yes to continue past the budget warning, no to stop here.',
          },
        },
        required: ['proceed'],
      },
    });
    if (result.action !== 'accept') {
      return { asked: true, proceed: false, reason: `the person ${result.action}ed the dialog` };
    }
    return { asked: true, proceed: result.content?.proceed === true };
  } catch (err) {
    return {
      asked: false,
      reason: `elicitation failed (${(err as Error).message}); warning returned as text`,
    };
  }
}

export function registerBudgetGuard(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'budget_guard',
    {
      ...readOnlyTool('Budget guard'),
      description:
        'Check a spend budget BEFORE starting expensive work, and warn the user while ' +
        'there is still a choice. Call this before a large or long-running task when the ' +
        'user has named a budget. Returns ok / warn / over with the figures behind it; ' +
        'when warning or over and the client supports MCP elicitation, the user is asked ' +
        'directly whether to proceed -- honour their answer. Without elicitation, relay ' +
        'the warning and ask before proceeding. The basis must be named: reported (what ' +
        'clients actually charged; Claude Code and Codex report none) or estimated ' +
        '(API-equivalent list price; a shadow price on a subscription).',
      inputSchema: z.strictObject({
        amount: z.number().positive().describe('The budget, in USD.'),
        basis: z
          .enum(['reported', 'estimated'])
          .describe('Which cost figure the budget is against. Never blended.'),
        period: z
          .enum(['month', 'week'])
          .optional()
          .describe('Calendar period the budget covers. Default month.'),
        warnAt: z
          .number()
          .gt(0)
          .max(1)
          .optional()
          .describe('Warn from this fraction used. Default 0.8.'),
        includeSubagents: periodShape.includeSubagents,
        projectPaths: periodShape.projectPaths,
        projectPath: periodShape.projectPath,
      }),
    },
    async (args) => {
      await ctx.ensureFresh();
      const decision = ctx.service.budgetGuard({
        amount: args.amount,
        basis: args.basis,
        period: args.period ?? 'month',
        ...(args.warnAt !== undefined ? { warnAt: args.warnAt } : {}),
        query: toQuery(args),
      });

      const capabilities = server.server.getClientCapabilities();
      const elicit =
        capabilities?.elicitation !== undefined
          ? (params: Parameters<ElicitFn>[0]) => server.server.elicitInput(params)
          : undefined;
      const outcome = await askBeforeProceeding(decision, elicit);

      const lines = [formatGuard(decision)];
      if (outcome.asked) {
        lines.push(
          outcome.proceed
            ? 'The user was asked and chose to proceed anyway.'
            : 'The user was asked and did NOT agree to proceed. Stop and discuss cheaper options.',
        );
      } else if (decision.level !== 'ok') {
        lines.push(
          `Not asked directly (${outcome.reason}). Relay this warning to the user and ` +
            'ask whether to proceed before starting the expensive work.',
        );
      }
      return textResult(lines.join('\n\n'), {
        ...decision,
        elicitation: outcome,
      });
    },
  );
}
