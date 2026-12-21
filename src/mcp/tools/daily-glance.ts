import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { formatGlance } from '../../services/formatter.js';
import { readOnlyTool, textResult, type ToolContext } from './shared.js';

export function registerDailyGlance(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'daily_glance',
    {
      ...readOnlyTool('Daily glance'),
      description:
        'Today on one screen: Pro/Max limit pace (will the user run out before the reset?), ' +
        "today's cache hit rate, today's waste share, and the one action worth taking now " +
        '(compact a session that is re-reading a huge context, or do not resume one that ' +
        'has gone cold past the prompt-cache TTL), each with its measured saving. The ' +
        'surface to check daily; use usage_report for the period diagnosis behind it. ' +
        'Unavailable figures are reported as unavailable, never as zero.',
      inputSchema: z.strictObject({}),
    },
    async () => {
      await ctx.ensureFresh();
      const glance = ctx.service.dailyGlance();
      return textResult(formatGlance(glance), { ...glance });
    },
  );
}
