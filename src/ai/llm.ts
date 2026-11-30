// Optional Claude integration. Every caller has a rule-based fallback, so HQ works with no API key.
// Enable by setting ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN). HQ_LLM=off forces rules only.
import Anthropic from '@anthropic-ai/sdk';
import type { ReplyIntent } from './reply.ts';

export const MODEL = process.env.HQ_MODEL ?? 'claude-opus-5-5';

let client: Anthropic | null = null;
export function llmEnabled(): boolean {
  if (process.env.HQ_LLM === 'off') return false;
  return !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.HQ_LLM === 'on');
}
function getClient() {
  if (!client) client = new Anthropic({ timeout: 60_000, maxRetries: 2 });
  return client;
}

export class LlmUnavailable extends Error {}

const SYSTEM = `You work inside SpeedyDrone HQ, the internal back office of a Canadian drone retailer with stores in Toronto and Vancouver and a warehouse in Mississauga.
You help staff decide the next step on real customer records. Only use facts present in the records you are given; never invent stock levels, prices, dates or policies.
Write customer-facing text in plain, warm, concise English as the named staff member. Never promise stock, delivery dates or discounts that are not in the records.`;

/** One structured call. Server-side fallback is on, so a policy decline is retried on the recommended model. */
async function structured<T>(prompt: string, schema: Record<string, unknown>, effort: 'low' | 'medium' = 'low'): Promise<T> {
  if (!llmEnabled()) throw new LlmUnavailable('LLM not configured');
  const res = await getClient().beta.messages.create({
    model: MODEL,
    max_tokens: 4000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: SYSTEM,
    output_config: { effort, format: { type: 'json_schema', schema } },
    messages: [{ role: 'user', content: prompt }],
  });
  if (res.stop_reason === 'refusal') throw new LlmUnavailable('Model declined this request');
  const text = res.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new LlmUnavailable('Model returned unparseable output');
  }
}

export interface ThreadMessage { direction: 'in' | 'out' | 'note'; sent_at: string; body: string; author?: string | null }

function renderThread(thread: ThreadMessage[]) {
  return thread
    .filter((m) => m.direction !== 'note')
    .map((m) => `[${m.sent_at}] ${m.direction === 'in' ? 'CUSTOMER' : `SPEEDYDRONE${m.author ? ` (${m.author})` : ''}`}:\n${m.body}`)
    .join('\n\n---\n\n');
}

export interface LlmReading { intent: ReplyIntent; date: string | null; date_text: string | null; summary: string }

export async function classifyLatestReply(thread: ThreadMessage[], today: string): Promise<LlmReading> {
  return structured<LlmReading>(
    `Today is ${today}. Read this sales email thread and classify ONLY the customer's most recent message.
intent: stop_contact (asks us to stop emailing), declined (not buying / bought elsewhere), ordered (says they placed an order),
deferral (asks us to wait until a specific date or event with a date), deferral_undated (will get back to us, no date),
question (asks something a human must answer), other.
If they give a date when they will be ready (e.g. "back on December 8"), return it as YYYY-MM-DD in date and the exact words in date_text.
summary: one sentence on what the customer wants now.

<thread>
${renderThread(thread)}
</thread>`,
    {
      type: 'object',
      additionalProperties: false,
      required: ['intent', 'date', 'date_text', 'summary'],
      properties: {
        intent: { type: 'string', enum: ['stop_contact', 'declined', 'ordered', 'deferral', 'deferral_undated', 'question', 'other'] },
        date: { type: ['string', 'null'] },
        date_text: { type: ['string', 'null'] },
        summary: { type: 'string' },
      },
    },
  );
}

export interface Draft { subject: string; body: string }

const DRAFT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['subject', 'body'],
  properties: { subject: { type: 'string' }, body: { type: 'string' } },
};

export async function draftFollowUpEmail(ctx: { thread: ThreadMessage[]; facts: string; staffName: string; customerFirstName: string; purpose: string }): Promise<Draft> {
  return structured<Draft>(
    `Write a short follow-up email (under 120 words) from ${ctx.staffName} to ${ctx.customerFirstName}.
Purpose: ${ctx.purpose}
Refer to something specific the customer said earlier in the thread. No pressure tactics. End with the staff member's first name.

<facts>
${ctx.facts}
</facts>

<thread>
${renderThread(ctx.thread)}
</thread>`,
    DRAFT_SCHEMA,
  );
}

export async function draftOutreachEmail(ctx: { staffName: string; customerFirstName: string; reason: string; talkingPoints: string; history: string }): Promise<Draft> {
  return structured<Draft>(
    `Write a short, personal email (under 110 words) from ${ctx.staffName} at SpeedyDrone to ${ctx.customerFirstName}.
Why we're reaching out: ${ctx.reason}
What to talk about: ${ctx.talkingPoints}
It must read as a note from a person who knows the customer's history, not a newsletter. End with the staff member's first name.

<customer_history>
${ctx.history}
</customer_history>`,
    DRAFT_SCHEMA,
  );
}

export async function draftContent(ctx: { kind: string; title: string; facts: string; questions: string[]; currentBody?: string }): Promise<{ title: string; body: string }> {
  return structured<{ title: string; body: string }>(
    `Draft website content for a drone retailer, in Markdown using "## " section headings.
Type: ${ctx.kind}. Working title: ${ctx.title}
Answer these real customer questions directly, near the top: ${ctx.questions.map((q) => `"${q}"`).join('; ')}
Use only these facts (do not add specs that are not listed):
${ctx.facts}
${ctx.currentBody ? `\nCurrent page body (keep its facts and structure, change only what helps answer the questions):\n${ctx.currentBody}` : ''}`,
    { type: 'object', additionalProperties: false, required: ['title', 'body'], properties: { title: { type: 'string' }, body: { type: 'string' } } },
    'medium',
  );
}
