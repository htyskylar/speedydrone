// Search & AI content loop: real customer questions + page traffic + search demand → decide the fix
// (move existing info, add an FAQ, or write a comparison) → draft for review → measure afterwards.
import { all, get, insert, update } from '../db/db.ts';
import { addDays, now, nowIso, dayDiff, fmtDate } from '../lib/time.ts';
import { parseJson, money } from '../lib/format.ts';
import { logActivity } from '../lib/activity.ts';
import { llmEnabled, draftContent } from './llm.ts';
import type { User } from '../lib/auth.ts';

export interface Topic {
  key: string;
  label: string;
  kind: 'contents' | 'comparison' | 'missing_info' | 'policy';
  page: string;
  /** regex over customer messages (used when a conversation has no topic tag) */
  msg: RegExp;
  /** words that tie a search query to the topic */
  query: RegExp;
  skus: string[];
  answerHeading?: RegExp;
}

export const TOPICS: Topic[] = [
  { key: 'fmc_batteries', label: 'What’s in the Fly More Combo box (how many batteries?)', kind: 'contents', page: '/products/dji-mini-5-pro-fly-more-combo', msg: /(how many batter|batter(y|ies) (are )?(included|come)|what('?s| is| exactly)? (comes )?in the (combo )?box|combo contents)/i, query: /batter|in the box|what.?s included/i, skus: ['MINI5P-FMC-RC2'], answerHeading: /what.?s in the box/i },
  { key: 'fmc_vs_plus', label: 'Fly More Combo vs Combo Plus — which one?', kind: 'comparison', page: '/products/dji-mini-5-pro-fly-more-combo', msg: /(combo plus|fly more plus|plus batter(y|ies)).*(differen|vs|worth|heavier|weight)|differen\w* between .*combo plus/i, query: /vs plus|combo plus|plus differen/i, skus: ['MINI5P-FMC-RC2', 'MINI5P-FMCP-RC2'] },
  { key: 'rc2_vs_rcn3', label: 'RC-N3 vs DJI RC 2 controller', kind: 'comparison', page: '/products/dji-mini-5-pro', msg: /rc-?n3 (or|vs|versus) (the )?rc ?2|rc ?2 (or|vs|versus) (the )?rc-?n3/i, query: /rc 2 vs|rc-n3|rc ?2/i, skus: ['MINI5P-RCN3', 'MINI5P-RC2'] },
  { key: 'agras_financing', label: 'Financing for Agras spray drones', kind: 'missing_info', page: '/products/dji-agras-t50', msg: /financ/i, query: /financ/i, skus: ['T50-KIT', 'T25-KIT'] },
  { key: 'pickup_today', label: 'Can I pick it up today?', kind: 'missing_info', page: '/stores/toronto', msg: /pick (it )?up today|pickup today|in stock (at|in) (your|the) (toronto|vancouver)/i, query: /pickup|pick up/i, skus: [] },
  { key: 'warranty', label: 'Warranty vs Care Refresh', kind: 'policy', page: '/faq', msg: /warrant|care refresh/i, query: /warrant|care refresh/i, skus: [] },
];

export interface TopicStats {
  topic: Topic;
  questions30: number;
  questionsPrev30: number;
  examples: Array<{ conversationId: number; customer: string; text: string; at: string }>;
  pageViews30: number;
  pageInquiries30: number;
  searchImpr: number;
  searchClicks: number;
  searchQueries: Array<{ query: string; impressions: number; clicks: number; position: number }>;
  siteSearches: number;
  siteZeroResults: number;
  aiMentioned: number;
  aiChecks: number;
  page: { id: number; path: string; body: string; title: string } | null;
  answerOnPage: { present: boolean; position: number | null; note: string };
}

/** Conversations that are about a topic (tag first, else message text). */
function topicConversations(t: Topic, from: string, to: string) {
  const rows = all<any>(
    `SELECT cv.id, cv.topic, cv.created_at, c.name, (SELECT body FROM messages m WHERE m.conversation_id = cv.id AND m.direction = 'in' ORDER BY sent_at LIMIT 1) AS body
     FROM conversations cv JOIN customers c ON c.id = cv.customer_id WHERE cv.created_at >= ? AND cv.created_at < ?`, from, to,
  );
  return rows.filter((r) => r.topic === t.key || (!r.topic || r.topic === 'product_question' || r.topic === 'quote_request') && r.body && t.msg.test(r.body));
}

function analysePage(t: Topic, page: TopicStats['page']): TopicStats['answerOnPage'] {
  if (!page) return { present: false, position: null, note: 'Page not found in CMS' };
  if (t.answerHeading) {
    const idx = page.body.search(t.answerHeading);
    if (idx < 0) return { present: false, position: null, note: 'The answer is not on the page' };
    const pos = idx / page.body.length;
    const priceIdx = page.body.search(/\*\*CAD [\d,]+/);
    return { present: true, position: pos, note: pos > 0.6 ? `The answer is on the page but buried at ${Math.round(pos * 100)}% of the way down (after the specs) — far from the price${priceIdx >= 0 ? ` at ${Math.round((priceIdx / page.body.length) * 100)}%` : ''}.` : 'The answer is near the top of the page.' };
  }
  if (t.kind === 'comparison') {
    const has = /\n\|.*\|/.test(page.body) || /\n## [^\n]*\bvs\b/i.test(page.body);
    const linked = get<any>(`SELECT path FROM cms_pages WHERE type = 'blog' AND (title LIKE ? OR title LIKE ?)`, `%${t.label.split(' — ')[0].split(' vs ')[0]}%`, `%vs%${t.label.split(' vs ')[1]?.split(' ')[0] ?? '~'}%`);
    return { present: !!linked || has, position: null, note: linked ? `Comparison exists at ${linked.path}` : 'No side-by-side comparison anywhere on the site (the page only says “See also”)' };
  }
  const kw = t.key === 'agras_financing' ? /financ/i : t.key === 'pickup_today' ? /same-day pickup|pick ?up/i : /warrant/i;
  return kw.test(page.body) ? { present: true, position: null, note: 'Mentioned on the page' } : { present: false, position: null, note: 'Not mentioned on the page' };
}

export function topicStats(t: Topic): TopicStats {
  const n = now();
  const d30 = addDays(n, -30).toISOString();
  const d60 = addDays(n, -60).toISOString();
  const cur = topicConversations(t, d30, nowIso());
  const prev = topicConversations(t, d60, d30);
  const page = get<any>(`SELECT id, path, body, title FROM cms_pages WHERE path = ?`, t.page) ?? null;
  const views = get<{ n: number }>(`SELECT COUNT(*) n FROM pageviews WHERE path = ? AND viewed_at >= ?`, t.page, d30)!.n;
  const inq = get<{ n: number }>(`SELECT COUNT(*) n FROM form_submissions WHERE path = ? AND submitted_at >= ?`, t.page, d30)!.n;
  // search demand for the topic anywhere on the site (e.g. RC 2 queries land on the blog article, not the product page)
  const queries = all<any>(`SELECT query, page_path, impressions, clicks, position FROM search_queries WHERE source IN ('google','bing') ORDER BY impressions DESC`).filter((q) => t.query.test(q.query));
  const site = all<any>(`SELECT impressions, results FROM search_queries WHERE source = 'site_search'`).length
    ? all<any>(`SELECT query, impressions, results FROM search_queries WHERE source = 'site_search'`).filter((q) => t.query.test(q.query))
    : [];
  const ai = all<any>(`SELECT mentioned FROM ai_visibility WHERE prompt LIKE ?`, t.key === 'fmc_batteries' ? '%batteries%Fly More%' : t.key === 'fmc_vs_plus' ? '%Combo Plus%' : t.key === 'agras_financing' ? '%Agras%' : '%~none~%');
  return {
    topic: t,
    questions30: cur.length,
    questionsPrev30: prev.length,
    examples: cur.slice(-4).reverse().map((r) => ({ conversationId: r.id, customer: r.name, text: (r.body ?? '').split('\n')[0].slice(0, 160), at: r.created_at })),
    pageViews30: views,
    pageInquiries30: inq,
    searchImpr: queries.reduce((s, q) => s + q.impressions, 0),
    searchClicks: queries.reduce((s, q) => s + q.clicks, 0),
    searchQueries: queries,
    siteSearches: site.reduce((s, q) => s + q.impressions, 0),
    siteZeroResults: site.filter((q) => q.results === 0).reduce((s, q) => s + q.impressions, 0),
    aiMentioned: ai.filter((a) => a.mentioned).length,
    aiChecks: ai.length,
    page,
    answerOnPage: analysePage(t, page),
  };
}

export interface Recommendation { recommendation: 'placement_fix' | 'faq' | 'comparison' | 'new_page'; title: string; rationale: string; score: number }

/** Decide what kind of change would actually help — not every question deserves a blog post. */
export function recommend(s: TopicStats): Recommendation | null {
  if (s.questions30 < 2 && s.siteZeroResults < 10) return null;
  const score = s.questions30 * 5 + Math.round(s.siteZeroResults / 5) + Math.round(s.searchImpr / 500);
  const ev = `${s.questions30} customer emails in 30 days (${s.questionsPrev30} the 30 days before), ${s.pageViews30} page views, ${s.searchImpr.toLocaleString()} search impressions at ${s.searchImpr ? ((s.searchClicks / s.searchImpr) * 100).toFixed(1) : '0'}% CTR, ${s.siteZeroResults} site searches with zero results`;
  if (s.topic.kind === 'contents') {
    if (s.answerOnPage.present && (s.answerOnPage.position ?? 0) > 0.6) {
      return { recommendation: 'placement_fix', title: `Move “What’s in the box” next to the price on ${s.topic.page}`, rationale: `Customers can't find information that is already on the page. ${s.answerOnPage.note} Evidence: ${ev}. A blog post would not fix this — moving the box contents up (and saying “3 batteries” beside the price) should.`, score };
    }
    return { recommendation: 'faq', title: `Add the box contents to ${s.topic.page}`, rationale: `${s.answerOnPage.note}. Evidence: ${ev}.`, score };
  }
  if (s.topic.kind === 'comparison') {
    if (s.answerOnPage.present) return null;
    return { recommendation: 'comparison', title: `Write a comparison: ${s.topic.label}`, rationale: `People are choosing between two kits and asking us to explain the difference. ${s.answerOnPage.note}. Evidence: ${ev}. Draft a short comparison article with a side-by-side table, and link it from the product page.`, score };
  }
  if (s.answerOnPage.present) return null;
  return { recommendation: 'faq', title: `Add a “${s.topic.label}” section to ${s.topic.page}`, rationale: `${s.answerOnPage.note}. Evidence: ${ev}.`, score };
}

/** Recompute opportunities; keeps status/draft links on existing rows. */
export function refreshOpportunities(): { created: number; updated: number } {
  let created = 0;
  let updated = 0;
  for (const t of TOPICS) {
    const s = topicStats(t);
    const r = recommend(s);
    const existing = get<any>(`SELECT * FROM content_opportunities WHERE topic_key = ?`, t.key);
    const evidence = JSON.stringify({ questions30: s.questions30, questionsPrev30: s.questionsPrev30, pageViews30: s.pageViews30, searchImpr: s.searchImpr, searchClicks: s.searchClicks, siteZeroResults: s.siteZeroResults, aiMentioned: s.aiMentioned, aiChecks: s.aiChecks, answerOnPage: s.answerOnPage.note, score: r?.score ?? 0 });
    if (existing) {
      if (existing.status === 'new' && r) update('content_opportunities', existing.id, { title: r.title, recommendation: r.recommendation, rationale: r.rationale, evidence });
      else update('content_opportunities', existing.id, { evidence });
      updated++;
    } else if (r) {
      insert('content_opportunities', { topic_key: t.key, title: r.title, page_path: t.page, recommendation: r.recommendation, rationale: r.rationale, evidence, status: 'new', created_at: nowIso() });
      created++;
    }
  }
  return { created, updated };
}

// ───────── drafting

function sections(body: string): Array<{ heading: string; text: string }> {
  const parts = body.split(/\n(?=## )/);
  return parts.map((p) => {
    const m = p.match(/^## (.*)\n?/);
    return { heading: m ? m[1] : '', text: p };
  });
}

function boxSummary(skuCode: string): { line: string; items: Array<{ item: string; qty: number }> } {
  const items = all<any>(`SELECT bc.item, bc.qty FROM bundle_contents bc JOIN skus s ON s.id = bc.bundle_sku_id WHERE s.sku = ? ORDER BY bc.id`, skuCode);
  const batt = items.find((i) => /battery/i.test(i.item));
  const others = items.filter((i) => !/aircraft|propeller/i.test(i.item) && i !== batt).map((i) => i.item.replace(/ screen controller/, ''));
  return { line: `**In the box:** ${batt ? `${batt.qty} batteries` : ''}${others.length ? `, ${others.join(', ').toLowerCase().replace('dji rc 2', 'DJI RC 2')}` : ''}`, items };
}

export async function createDraft(oppId: number, actor: User | null): Promise<{ draftId: number; engine: 'rules' | 'claude' }> {
  const o = get<any>(`SELECT * FROM content_opportunities WHERE id = ?`, oppId);
  const t = TOPICS.find((x) => x.key === o.topic_key)!;
  const s = topicStats(t);
  const page = s.page;
  const questions = s.examples.map((e) => e.text);
  let engine: 'rules' | 'claude' = 'rules';
  let draft: Record<string, unknown>;

  if (o.recommendation === 'placement_fix' && page) {
    const secs = sections(page.body);
    const boxIdx = secs.findIndex((x) => t.answerHeading!.test(x.heading));
    const box = secs[boxIdx];
    const rest = secs.filter((_, i) => i !== boxIdx);
    const priceIdx = rest.findIndex((x) => /\*\*CAD/.test(x.text));
    const summary = boxSummary(t.skus[0]).line;
    rest[priceIdx] = { ...rest[priceIdx], text: rest[priceIdx].text.replace(/(\*\*CAD [^\n]*\n)/, `$1${summary}\n`) };
    rest.splice(priceIdx + 1, 0, box);
    const proposed = rest.map((x) => x.text.trimEnd()).join('\n\n') + '\n';
    draft = { page_id: page.id, kind: 'edit', title: o.title, before_body: page.body, proposed_body: proposed };
  } else if (o.recommendation === 'comparison') {
    const [a, b] = t.skus.map((code) => get<any>(`SELECT * FROM skus WHERE sku = ?`, code));
    const ca = boxSummary(a.sku).items;
    const cb = boxSummary(b.sku).items;
    const hb = get<any>(`SELECT answer, status FROM handbook_articles WHERE title LIKE '%Combo Plus%' OR applies_to LIKE ?`, `%${b.sku}%`);
    const rowsSet = [...new Set([...ca, ...cb].map((i) => i.item))];
    const table = ['| | ' + a.name + ' | ' + b.name + ' |', '|---|---|---|', `| Price | ${money(a.price)} | ${money(b.price)} |`, ...rowsSet.map((item) => `| ${item} | ${ca.find((i) => i.item === item)?.qty ?? '—'} | ${cb.find((i) => i.item === item)?.qty ?? '—'} |`)];
    const slug = '/blog/' + t.label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 60);
    const body = [
      `## The short answer`,
      `Both kits include the aircraft, DJI RC 2, a charging hub, a bag and three batteries. The difference is the battery type: the Combo Plus comes with **Intelligent Flight Battery Plus** packs for longer flights${hb ? ' — but they take the aircraft over 250 g, which changes the registration/certificate rules' : ''}.`,
      '', `## Side by side`, ...table,
      '', `## Which should I buy?`, `- Mostly flying for fun, travel, under-250 g rules matter → **Fly More Combo**`, `- Longer flights matter more than staying under 250 g → **Fly More Combo Plus**`,
      '', `## Questions customers asked us`, ...questions.slice(0, 3).map((q) => `> ${q}`),
      '', hb?.status === 'needs_update' ? '> ⚠️ Reviewer: the handbook article on combo contents is marked “needs update” — confirm the box label before publishing.' : '',
    ].join('\n');
    draft = { page_id: null, kind: 'new_page', new_path: slug, new_title: t.label.replace(' — which one?', ': which Mini 5 Pro kit should you buy?'), new_type: 'blog', title: `New comparison article: ${t.label}`, before_body: null, proposed_body: body };
  } else {
    const add = t.key === 'agras_financing'
      ? `\n\n## Financing\nEquipment financing is available on Agras spray drones through our lending partner, with 24- and 36-month terms (on approved credit). [Reviewer: confirm current rates with the lender before publishing.] Ask our ag team for the rate sheet.`
      : t.key === 'pickup_today'
        ? `\n\n## Can I pick it up today?\nYes, if the exact kit shows “available” at this store. Items on order or at our supplier are not available for same-day pickup. Call us and we will hold it for you.`
        : `\n\n## ${t.label}\n[Add the answer here, using the approved handbook article.]`;
    draft = { page_id: page?.id ?? null, kind: 'edit', title: o.title, before_body: page?.body ?? '', proposed_body: (page?.body ?? '') + add };
  }

  if (llmEnabled() && o.recommendation !== 'placement_fix') {
    try {
      const facts = t.skus.map((code) => {
        const sk = get<any>(`SELECT * FROM skus WHERE sku = ?`, code);
        return `${sk.name}: ${money(sk.price)}; contents: ${boxSummary(code).items.map((i) => `${i.qty}× ${i.item}`).join(', ')}`;
      }).join('\n');
      const r = await draftContent({ kind: o.recommendation, title: String(draft.new_title ?? draft.title), facts, questions, currentBody: String(draft.before_body ?? '') || undefined });
      draft.proposed_body = r.body;
      if (draft.kind === 'new_page') draft.new_title = r.title;
      engine = 'claude';
    } catch { /* keep rule draft */ }
  }
  const draftId = insert('cms_drafts', { ...draft, rationale: o.rationale, status: 'pending_review', created_by: actor?.id ?? null, created_by_ai: 1, content_opportunity_id: oppId, created_at: nowIso() });
  update('content_opportunities', oppId, { status: 'drafted', draft_id: draftId });
  logActivity({ userId: actor?.id ?? null, entityType: 'cms_draft', entityId: draftId, action: 'draft_created', detail: `AI draft for review: ${o.title}` });
  return { draftId, engine };
}

/** Called when a CMS draft linked to an opportunity is published: freeze the "before" numbers. */
export function markPublished(oppId: number) {
  const o = get<any>(`SELECT * FROM content_opportunities WHERE id = ?`, oppId);
  if (!o) return;
  const t = TOPICS.find((x) => x.key === o.topic_key)!;
  const before = topicConversations(t, addDays(now(), -21).toISOString(), nowIso()).length;
  update('content_opportunities', oppId, { status: 'published', published_at: nowIso(), baseline: JSON.stringify({ window_days: 21, questions_before: before }) });
}

export interface Measurement {
  days: number;
  questionsBefore: number;
  questionsAfter: number;
  perWeekBefore: number;
  perWeekAfter: number;
  inquiriesBefore: number;
  inquiriesAfter: number;
  ordersBefore: number;
  ordersAfter: number;
  verdict: string;
}

/** Same-length windows before and after publishing: did the questions drop, did inquiries/orders move? */
export function measure(oppId: number): Measurement | null {
  const o = get<any>(`SELECT * FROM content_opportunities WHERE id = ?`, oppId);
  if (!o?.published_at) return null;
  const t = TOPICS.find((x) => x.key === o.topic_key)!;
  const days = Math.max(1, Math.min(30, dayDiff(o.published_at, now())));
  const pub = o.published_at;
  const b0 = addDays(pub, -days).toISOString();
  const a1 = addDays(pub, days).toISOString();
  const qb = topicConversations(t, b0, pub).length;
  const qa = topicConversations(t, pub, a1).length;
  const inq = (from: string, to: string) => get<{ n: number }>(`SELECT COUNT(*) n FROM form_submissions WHERE path = ? AND submitted_at >= ? AND submitted_at < ?`, t.page, from, to)!.n;
  const ord = (from: string, to: string) => t.skus.length ? get<{ n: number }>(`SELECT COUNT(DISTINCT o.id) n FROM orders o JOIN order_lines l ON l.order_id = o.id JOIN skus s ON s.id = l.sku_id WHERE s.sku IN (${t.skus.map(() => '?').join(',')}) AND o.placed_at >= ? AND o.placed_at < ?`, ...t.skus, from, to)!.n : 0;
  const m: Measurement = {
    days, questionsBefore: qb, questionsAfter: qa, perWeekBefore: +(qb / (days / 7)).toFixed(1), perWeekAfter: +(qa / (days / 7)).toFixed(1),
    inquiriesBefore: inq(b0, pub), inquiriesAfter: inq(pub, a1), ordersBefore: ord(b0, pub), ordersAfter: ord(pub, a1), verdict: '',
  };
  const drop = qb ? Math.round(((qb - qa) / qb) * 100) : 0;
  m.verdict = days < 14 ? `Too early to judge (${days} days of data).` : qa < qb ? `Repeat questions down ${drop}% (${qb} → ${qa} in ${days}-day windows). Orders for the related kits: ${m.ordersBefore} → ${m.ordersAfter}.` : `No drop in repeat questions yet (${qb} → ${qa}). Check whether the change is visible enough.`;
  return m;
}

export { fmtDate };
