const LABELS = {
  'zh-CN': {
    title: 'Antigravity 使用洞察报告',
    subtitle: '纯本地会话分析与协作改进建议',
    practicalTab: '实用洞察 (Practical)',
    fullTab: '完整诊断 (Full)',
    themeToggle: '切换深浅色',
    sessions: '有效会话',
    hours: '累计时长',
    messages: '用户消息',
    autonomy: '平均自主步数',
    cacheHit: '缓存命中率',
    codeLines: '估算改动行',
    capabilityTitle: '能力采用度信号',
    funEnding: '轻松一刻（Fun Ending）',
    atAGlance: '一眼看懂（At a Glance）',
    whatsWorking: '目前顺的地方',
    whatsHindering: '主要阻力',
    quickWins: '立刻见效的改进',
    nextHorizon: '下一阶段方向',
    qualityTitle: 'AI 使用质量量化分析',
    promptScore: 'Prompt 上下文充分度',
    boundaryRate: '边界约束出现率',
    correctionRate: '会话内纠偏率',
    goalDist: '任务类型分布',
    outcomeDist: '会话完成状态',
    usageStyle: '你是怎么用 Antigravity 的',
    signaturePattern: '关键模式',
    projectAreas: '你主要在做什么',
    whatWorks: '做得好的地方',
    frictionPatterns: '容易出问题的地方',
    examples: '具体案例',
    agentsMd: '建议补进 AGENTS.md 的规则',
    copyAllChecked: '复制所有勾选项',
    targetPath: '建议放入',
    agyFeatures: '值得尝试的 agy 原生能力',
    nextWorkflows: '下一步可以做什么（可直接粘贴执行）',
    pasteToAgy: '粘贴到 agy',
    skillIdeas: '值得沉淀为 Skill / Hook 的工作流',
    copyBtn: '复制',
    copied: '已复制',
    evidence: '来源会话证据',
    noLlmBanner: '当前为离线统计模式（--no-llm）。去掉 --no-llm 即可启用本机 agy -p 批量深度洞察分析。',
    llmFailedBanner: 'AI 深度分析失败，本次仅展示本地统计数据。首个错误：',
    projects: '项目分布',
    tools: '高频工具 Top',
    models: '模型调用分布',
    languages: '涉及语言',
    errors: '工具错误分类',
    hourly: '24 小时活跃分布',
    daily: '每日活跃趋势',
    highFriction: '高错误会话清单',
    rootCause: '根因',
    mitigation: '建议',
    trigger: '触发场景',
    benefit: '收益',
    empty: '暂无数据',
  },
  en: {
    title: 'Antigravity Insights Report',
    subtitle: 'Local-first session analytics and collaboration coaching',
    practicalTab: 'Practical Insights',
    fullTab: 'Full Diagnostics',
    themeToggle: 'Toggle Theme',
    sessions: 'Substantive Sessions',
    hours: 'Total Hours',
    messages: 'User Messages',
    autonomy: 'Avg Tool Calls / Turn',
    cacheHit: 'Prompt Cache Hit',
    codeLines: 'Est. Line Edits',
    capabilityTitle: 'Capability Adoption',
    funEnding: 'Fun Ending',
    atAGlance: 'At a Glance',
    whatsWorking: "What's Working",
    whatsHindering: "What's Hindering",
    quickWins: 'Quick Wins',
    nextHorizon: 'Next Horizon',
    qualityTitle: 'AI Collaboration Quality Metrics',
    promptScore: 'Prompt Context Score',
    boundaryRate: 'Boundary Constraint Rate',
    correctionRate: 'In-Session Correction Rate',
    goalDist: 'Task Type Distribution',
    outcomeDist: 'Session Outcomes',
    usageStyle: 'How You Use Antigravity',
    signaturePattern: 'Signature Pattern',
    projectAreas: 'What You Work On',
    whatWorks: 'What Works Well',
    frictionPatterns: 'Where Things Go Wrong',
    examples: 'Concrete Examples',
    agentsMd: 'Suggested AGENTS.md Additions',
    copyAllChecked: 'Copy All Checked',
    targetPath: 'Target file',
    agyFeatures: 'Antigravity Native Features to Try',
    nextWorkflows: 'On the Horizon (Copyable Prompts)',
    pasteToAgy: 'Paste into agy',
    skillIdeas: 'Workflows Worth Turning Into Skills',
    copyBtn: 'Copy',
    copied: 'Copied',
    evidence: 'Source Session Evidence',
    noLlmBanner: 'Generated in offline stats mode (--no-llm). Run without --no-llm to enable batched AI insights via local agy CLI.',
    llmFailedBanner: 'AI analysis failed; showing local statistics only. First error: ',
    projects: 'Projects',
    tools: 'Top Tools',
    models: 'Models',
    languages: 'Languages',
    errors: 'Tool Error Categories',
    hourly: '24h Activity Distribution',
    daily: 'Daily Activity Trend',
    highFriction: 'High-Error Sessions',
    rootCause: 'Root cause',
    mitigation: 'Mitigation',
    trigger: 'Trigger',
    benefit: 'Benefit',
    empty: 'No data',
  },
};

export function escapeHtmlText(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderHorizontalBars(items, emptyText, accentColor = 'var(--accent)') {
  if (!items || items.length === 0) {
    return `<p class="muted">${escapeHtmlText(emptyText)}</p>`;
  }
  const max = Math.max(...items.map((i) => i.count), 1);
  return `<div class="bar-list">${items
    .map((item) => {
      const pct = Math.max(2, Math.round((item.count / max) * 100));
      return `<div class="bar-row">
        <div class="bar-label" title="${escapeHtmlText(item.name)}">${escapeHtmlText(item.name)}</div>
        <div class="bar-track"><div class="bar-fill" style="width:${pct}%;background:${accentColor}"></div></div>
        <div class="bar-val">${item.count}</div>
      </div>`;
    })
    .join('')}</div>`;
}

function renderHourlyHeatmap(hourlyActivity) {
  const max = Math.max(...hourlyActivity.map((h) => h.count), 1);
  return `<div class="hour-grid">${hourlyActivity
    .map((h) => {
      const ratio = h.count / max;
      const alpha = h.count === 0 ? 0.08 : Number((0.2 + ratio * 0.8).toFixed(2));
      return `<div class="hour-cell" title="${String(h.hour).padStart(2, '0')}:00 — ${h.count}">
        <div class="hour-box" style="background:rgba(56,189,248,${alpha})"></div>
        <span>${String(h.hour).padStart(2, '0')}</span>
      </div>`;
    })
    .join('')}</div>`;
}

function renderEvidenceTags(ids, evidenceLookup, label) {
  if (!ids || ids.length === 0) return '';
  const items = ids
    .map((id) => {
      const info = evidenceLookup?.[id];
      const summary = info ? `${info.projectPath} (${info.outcome || ''}) — ${info.briefSummary || ''}` : id;
      return `<li><code>${escapeHtmlText(id.slice(0, 8))}</code> ${escapeHtmlText(summary)}</li>`;
    })
    .join('');
  return `<details class="evidence"><summary>${escapeHtmlText(label)} (${ids.length})</summary><ul>${items}</ul></details>`;
}

function renderExampleList(examples, label) {
  if (!Array.isArray(examples) || examples.length === 0) return '';
  return `<div class="examples"><span class="muted">${escapeHtmlText(label)}:</span><ul>${examples
    .map((ex) => `<li>${escapeHtmlText(ex)}</li>`)
    .join('')}</ul></div>`;
}

function renderQualityMetricsHtml(facetMetrics, t) {
  if (!facetMetrics || !facetMetrics.facetsAnalyzed) return '';
  const dist = facetMetrics.promptScoreDistribution || {};
  const scoreSummary = ['5', '4', '3', '2', '1'].map((k) => `${k}★:${dist[k] || 0}`).join(' · ');

  return `<section class="card">
    <h2>${escapeHtmlText(t.qualityTitle)}</h2>
    <div class="kpis compact-kpis">
      <div class="kpi"><div class="muted">${escapeHtmlText(t.promptScore)}</div><div class="val">${facetMetrics.avgPromptContextScore}/5</div><div class="muted tiny">${escapeHtmlText(scoreSummary)}</div></div>
      <div class="kpi"><div class="muted">${escapeHtmlText(t.boundaryRate)}</div><div class="val">${facetMetrics.boundaryRatePct ?? 0}%</div><div class="muted tiny">${facetMetrics.sessionsWithBoundaries ?? 0}/${facetMetrics.facetsAnalyzed}</div></div>
      <div class="kpi"><div class="muted">${escapeHtmlText(t.correctionRate)}</div><div class="val">${facetMetrics.correctionRatePct ?? 0}%</div><div class="muted tiny">${facetMetrics.sessionsWithCorrections ?? 0}/${facetMetrics.facetsAnalyzed}</div></div>
    </div>
    <div class="grid-2">
      <div><h3>${escapeHtmlText(t.goalDist)}</h3>${renderHorizontalBars(facetMetrics.goalCategories, t.empty, 'var(--accent)')}</div>
      <div><h3>${escapeHtmlText(t.outcomeDist)}</h3>${renderHorizontalBars(facetMetrics.outcomes, t.empty, 'var(--ok)')}</div>
    </div>
  </section>`;
}

function renderLlmSectionsHtml(llm, t) {
  if (!llm || !llm.sections) {
    const firstErr = llm?.extractionErrors?.[0]?.error;
    if (firstErr) {
      return `<div class="banner warn-banner"><strong>${escapeHtmlText(t.llmFailedBanner)}</strong><code>${escapeHtmlText(firstErr)}</code></div>`;
    }
    return `<div class="banner">${escapeHtmlText(t.noLlmBanner)}</div>`;
  }

  const g = llm.atAGlance || {};
  const s = llm.sections || {};
  const evidenceLookup = llm.evidenceLookup || {};

  const glanceHtml = llm.atAGlance
    ? `<section class="card">
        <h2>${escapeHtmlText(t.atAGlance)}</h2>
        <div class="glance-grid">
          <div class="glance-item ok"><h3>${escapeHtmlText(t.whatsWorking)}</h3><p>${escapeHtmlText(g.whats_working)}</p></div>
          <div class="glance-item warn"><h3>${escapeHtmlText(t.whatsHindering)}</h3><p>${escapeHtmlText(g.whats_hindering)}</p></div>
          <div class="glance-item info"><h3>${escapeHtmlText(t.quickWins)}</h3><p>${escapeHtmlText(g.quick_wins)}</p></div>
          <div class="glance-item next"><h3>${escapeHtmlText(t.nextHorizon)}</h3><p>${escapeHtmlText(g.next_horizon)}</p></div>
        </div>
      </section>`
    : '';

  const qualityHtml = renderQualityMetricsHtml(llm.facetMetrics, t);

  const styleHtml = s.usage_style?.summary_paragraphs?.length
    ? `<section class="card">
        <h2>${escapeHtmlText(t.usageStyle)}</h2>
        ${s.usage_style.summary_paragraphs.map((p) => `<p>${escapeHtmlText(p)}</p>`).join('')}
        ${s.usage_style.signature_pattern ? `<div class="signature"><b>${escapeHtmlText(t.signaturePattern)}:</b> ${escapeHtmlText(s.usage_style.signature_pattern)}</div>` : ''}
      </section>`
    : '';

  const projectsHtml = (s.project_areas || []).length
    ? `<section class="card">
        <h2>${escapeHtmlText(t.projectAreas)}</h2>
        <div class="stack">${s.project_areas
          .map(
            (p) => `<div class="item">
              <div class="item-head"><strong>${escapeHtmlText(p.name)}</strong><span class="pill">${p.session_count}</span></div>
              <p>${escapeHtmlText(p.summary)}</p>
            </div>`,
          )
          .join('')}</div>
      </section>`
    : '';

  const worksHtml = (s.what_works || []).length
    ? `<section class="card">
        <h2>${escapeHtmlText(t.whatWorks)}</h2>
        <div class="stack">${s.what_works
          .map(
            (w) => `<div class="item ok-border">
              <strong>${escapeHtmlText(w.title)}</strong>
              <p>${escapeHtmlText(w.detail)}</p>
              ${renderExampleList(w.examples, t.examples)}
              ${renderEvidenceTags(w.evidence_session_ids, evidenceLookup, t.evidence)}
            </div>`,
          )
          .join('')}</div>
      </section>`
    : '';

  const frictionHtml = (s.friction_patterns || []).length
    ? `<section class="card">
        <h2>${escapeHtmlText(t.frictionPatterns)}</h2>
        <div class="stack">${s.friction_patterns
          .map(
            (f) => `<div class="item warn-border">
              <strong>${escapeHtmlText(f.title)}</strong>
              <p><b>${escapeHtmlText(t.rootCause)}:</b> ${escapeHtmlText(f.root_cause)}</p>
              <p><b>${escapeHtmlText(t.mitigation)}:</b> ${escapeHtmlText(f.mitigation)}</p>
              ${renderExampleList(f.examples, t.examples)}
              ${renderEvidenceTags(f.evidence_session_ids, evidenceLookup, t.evidence)}
            </div>`,
          )
          .join('')}</div>
      </section>`
    : '';

  const rulesHtml = (s.agents_md_suggestions || []).length
    ? `<section class="card">
        <div class="item-head" style="margin-bottom:12px">
          <h2 style="margin:0">${escapeHtmlText(t.agentsMd)}</h2>
          <button class="copy-btn" id="copy-checked-rules-btn" type="button">${escapeHtmlText(t.copyAllChecked)}</button>
        </div>
        <div class="stack">${s.agents_md_suggestions
          .map(
            (r) => `<div class="item">
              <div class="item-head">
                <label class="rule-check"><input type="checkbox" class="rule-checkbox" checked data-rule="${escapeHtmlText(r.rule_markdown)}" /> <strong>${escapeHtmlText(r.title)}</strong></label>
                <button class="copy-btn" type="button" data-copy="${escapeHtmlText(r.rule_markdown)}">${escapeHtmlText(t.copyBtn)}</button>
              </div>
              ${r.target_path ? `<div class="muted tiny">${escapeHtmlText(t.targetPath)}: <code>${escapeHtmlText(r.target_path)}</code></div>` : ''}
              <p class="muted">${escapeHtmlText(r.why)}</p>
              <pre><code>${escapeHtmlText(r.rule_markdown)}</code></pre>
            </div>`,
          )
          .join('')}</div>
      </section>`
    : '';

  const featuresHtml = (s.agy_features_to_try || []).length
    ? `<section class="card">
        <h2>${escapeHtmlText(t.agyFeatures)}</h2>
        <div class="stack">${s.agy_features_to_try
          .map(
            (ft) => `<div class="item">
              <div class="item-head">
                <strong>${escapeHtmlText(ft.feature)}</strong>
                <button class="copy-btn" type="button" data-copy="${escapeHtmlText(ft.example_usage)}">${escapeHtmlText(t.copyBtn)}</button>
              </div>
              <p>${escapeHtmlText(ft.why)}</p>
              <pre><code>${escapeHtmlText(ft.example_usage)}</code></pre>
            </div>`,
          )
          .join('')}</div>
      </section>`
    : '';

  const workflowsHtml = (s.next_workflows || []).length
    ? `<section class="card">
        <h2>${escapeHtmlText(t.nextWorkflows)}</h2>
        <div class="stack">${s.next_workflows
          .map(
            (wf) => `<div class="item">
              <div class="item-head">
                <strong>${escapeHtmlText(wf.title)}</strong>
                <button class="copy-btn" type="button" data-copy="${escapeHtmlText(wf.copyable_prompt)}">${escapeHtmlText(t.copyBtn)}</button>
              </div>
              <p>${escapeHtmlText(wf.description)}</p>
              <div class="muted tiny">${escapeHtmlText(t.pasteToAgy)}:</div>
              <pre><code>${escapeHtmlText(wf.copyable_prompt)}</code></pre>
            </div>`,
          )
          .join('')}</div>
      </section>`
    : '';

  const skillsHtml = (s.skill_ideas || []).length
    ? `<section class="card">
        <h2>${escapeHtmlText(t.skillIdeas)}</h2>
        <div class="stack">${s.skill_ideas
          .map(
            (sk) => `<div class="item">
              <strong>/${escapeHtmlText(sk.name)}</strong>
              <p><b>${escapeHtmlText(t.trigger)}:</b> ${escapeHtmlText(sk.trigger)}</p>
              <p><b>${escapeHtmlText(t.benefit)}:</b> ${escapeHtmlText(sk.benefit)}</p>
            </div>`,
          )
          .join('')}</div>
      </section>`
    : '';

  const funEndingHtml = s.fun_ending?.headline
    ? `<section class="card fun-card">
        <h2>${escapeHtmlText(t.funEnding)}</h2>
        <blockquote class="fun-quote">${escapeHtmlText(s.fun_ending.headline)}</blockquote>
        <p class="muted">${escapeHtmlText(s.fun_ending.detail)}</p>
      </section>`
    : '';

  return `${glanceHtml}${qualityHtml}${styleHtml}${projectsHtml}${worksHtml}${frictionHtml}${rulesHtml}${featuresHtml}${workflowsHtml}${skillsHtml}${funEndingHtml}`;
}

export function renderHtmlReport(report) {
  const lang = report.lang === 'en' ? 'en' : 'zh-CN';
  const t = LABELS[lang];
  const s = report.summary || {};
  const b = report.breakdowns || {};
  const defaultTab = report.reportProfile === 'full' ? 'full' : 'practical';

  const highFrictionRows = (report.highFrictionSessions || []).length
    ? `<div class="stack">${report.highFrictionSessions
        .map(
          (item) => `<div class="item warn-border">
            <div class="item-head">
              <strong>${escapeHtmlText(item.projectPath)}</strong>
              <span class="pill warn-pill">${item.toolErrors} errors</span>
            </div>
            <p class="muted"><code>${escapeHtmlText(item.sessionId.slice(0, 8))}</code> · ${item.durationMinutes}m · ${item.userMessageCount} msgs</p>
            <p>${escapeHtmlText(item.firstPrompt)}</p>
          </div>`,
        )
        .join('')}</div>`
    : `<p class="muted">${escapeHtmlText(t.empty)}</p>`;

  const dailyBars = renderHorizontalBars(
    (report.dailyTimeline || []).slice(-14).map((d) => ({ name: d.date, count: d.sessions })),
    t.empty,
    'var(--ok)',
  );

  const capEntries = Object.entries(report.capabilityAdoption || {});
  const capabilityHtml = capEntries.length
    ? `<div class="cap-grid">${capEntries
        .map(
          ([key, val]) => `<div class="cap-pill cap-${escapeHtmlText(val.status)}">
            <code>${escapeHtmlText(key)}</code> · <b>${escapeHtmlText(val.status)}</b> (${val.count})
          </div>`,
        )
        .join('')}</div>`
    : `<p class="muted">${escapeHtmlText(t.empty)}</p>`;

  const headlineSub = report.scope?.headlineScope || report.scope?.note || '';
  const lineEditsVal = `+${s.estimatedLinesAdded ?? 0} / -${s.estimatedLinesRemoved ?? 0}`;

  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtmlText(t.title)}</title>
<style>
  :root {
    --bg: #0b1120; --card: #111827; --border: #1f2937; --text: #e5e7eb; --muted: #9ca3af;
    --accent: #38bdf8; --ok: #34d399; --warn: #fbbf24; --danger: #f87171; --code: #0f172a;
  }
  @media (prefers-color-scheme: light) {
    :root:not([data-theme="dark"]) {
      --bg: #f8fafc; --card: #ffffff; --border: #e2e8f0; --text: #0f172a; --muted: #64748b;
      --accent: #0284c7; --ok: #059669; --warn: #d97706; --danger: #dc2626; --code: #f1f5f9;
    }
  }
  :root[data-theme="light"] {
    --bg: #f8fafc; --card: #ffffff; --border: #e2e8f0; --text: #0f172a; --muted: #64748b;
    --accent: #0284c7; --ok: #059669; --warn: #d97706; --danger: #dc2626; --code: #f1f5f9;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background: var(--bg); color: var(--text); line-height: 1.55; }
  .wrap { max-width: 1080px; margin: 0 auto; padding: 28px 20px 64px; }
  header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end; gap: 12px; margin-bottom: 24px; }
  h1 { margin: 0; font-size: 1.65rem; }
  h2 { margin: 0 0 14px; font-size: 1.1rem; }
  h3 { margin: 0 0 6px; font-size: 0.95rem; }
  p { margin: 4px 0 8px; }
  .muted { color: var(--muted); font-size: 0.88rem; }
  .tiny { font-size: 0.8rem; }
  .tabs { display: flex; gap: 8px; flex-wrap: wrap; }
  .tab-btn { padding: 8px 14px; border-radius: 8px; border: 1px solid var(--border); background: var(--card); color: var(--text); cursor: pointer; font-weight: 600; }
  .tab-btn.active { border-color: var(--accent); color: var(--accent); }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 20px; }
  .compact-kpis { margin-bottom: 14px; }
  .kpi { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
  .kpi .val { font-size: 1.5rem; font-weight: 700; color: var(--accent); }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 18px 20px; margin-bottom: 16px; }
  .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 16px; }
  .glance-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
  .glance-item { border: 1px solid var(--border); border-left-width: 4px; border-radius: 8px; padding: 12px; }
  .glance-item.ok { border-left-color: var(--ok); }
  .glance-item.warn { border-left-color: var(--warn); }
  .glance-item.info { border-left-color: var(--accent); }
  .glance-item.next { border-left-color: #a78bfa; }
  .signature { margin-top: 10px; padding: 10px 12px; border-radius: 8px; background: var(--code); border-left: 3px solid var(--accent); }
  .stack { display: flex; flex-direction: column; gap: 12px; }
  .item { border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px; }
  .item.ok-border { border-left: 3px solid var(--ok); }
  .item.warn-border { border-left: 3px solid var(--warn); }
  .item-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .rule-check { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }
  .examples { margin: 6px 0; font-size: 0.9rem; }
  .examples ul { margin: 4px 0 0; padding-left: 18px; }
  .pill { font-size: 0.78rem; padding: 2px 8px; border-radius: 999px; background: var(--code); color: var(--accent); border: 1px solid var(--border); }
  .warn-pill { color: var(--warn); }
  .banner { border: 1px dashed var(--accent); background: var(--card); border-radius: 10px; padding: 14px 16px; margin-bottom: 16px; color: var(--muted); }
  .banner.warn-banner { border-color: var(--warn); color: var(--text); }
  .bar-list { display: flex; flex-direction: column; gap: 8px; }
  .bar-row { display: grid; grid-template-columns: 160px 1fr 48px; gap: 10px; align-items: center; font-size: 0.88rem; }
  .bar-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bar-track { height: 10px; background: var(--code); border-radius: 999px; overflow: hidden; }
  .bar-fill { height: 100%; border-radius: 999px; }
  .bar-val { text-align: right; color: var(--muted); font-variant-numeric: tabular-nums; }
  .hour-grid { display: grid; grid-template-columns: repeat(12, 1fr); gap: 6px; }
  .hour-cell { display: flex; flex-direction: column; align-items: center; gap: 4px; font-size: 0.72rem; color: var(--muted); }
  .hour-box { width: 100%; height: 22px; border-radius: 4px; border: 1px solid var(--border); }
  pre { margin: 8px 0 0; padding: 10px 12px; background: var(--code); border-radius: 8px; overflow-x: auto; font-size: 0.84rem; white-space: pre-wrap; }
  code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 0.86em; }
  .copy-btn { padding: 4px 10px; border-radius: 6px; border: 1px solid var(--border); background: var(--code); color: var(--text); cursor: pointer; font-size: 0.8rem; }
  .evidence { margin-top: 8px; font-size: 0.85rem; color: var(--muted); }
  .evidence ul { margin: 6px 0 0; padding-left: 18px; }
  .fun-card { border-style: dashed; border-color: var(--accent); }
  .fun-quote { margin: 0 0 8px; padding-left: 12px; border-left: 3px solid var(--accent); font-weight: 600; font-size: 1rem; }
  .cap-grid { display: flex; flex-wrap: wrap; gap: 8px; }
  .cap-pill { padding: 6px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--code); font-size: 0.84rem; }
  .cap-strong b { color: var(--ok); }
  .cap-moderate b { color: var(--accent); }
  .cap-light b { color: var(--warn); }
  .cap-none b { color: var(--muted); }
  .panel.hidden { display: none; }
</style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>${escapeHtmlText(t.title)}</h1>
        <div class="muted">${escapeHtmlText(headlineSub)}</div>
      </div>
      <div class="tabs">
        <button class="tab-btn ${defaultTab === 'practical' ? 'active' : ''}" data-tab="practical">${escapeHtmlText(t.practicalTab)}</button>
        <button class="tab-btn ${defaultTab === 'full' ? 'active' : ''}" data-tab="full">${escapeHtmlText(t.fullTab)}</button>
        <button class="tab-btn" id="theme-toggle-btn" type="button">${escapeHtmlText(t.themeToggle)}</button>
      </div>
    </header>

    <section class="kpis">
      <div class="kpi"><div class="muted">${escapeHtmlText(t.sessions)}</div><div class="val">${s.sessionsAnalyzed ?? 0}</div></div>
      <div class="kpi"><div class="muted">${escapeHtmlText(t.hours)}</div><div class="val">${s.totalDurationHours ?? 0}h</div></div>
      <div class="kpi"><div class="muted">${escapeHtmlText(t.messages)}</div><div class="val">${s.totalUserMessages ?? 0}</div></div>
      <div class="kpi"><div class="muted">${escapeHtmlText(t.autonomy)}</div><div class="val">${s.avgAutonomySteps ?? 0}</div></div>
      <div class="kpi"><div class="muted">${escapeHtmlText(t.cacheHit)}</div><div class="val">${s.cacheHitRatePct ?? 0}%</div></div>
      <div class="kpi"><div class="muted">${escapeHtmlText(t.codeLines)}</div><div class="val" style="font-size:1.15rem">${escapeHtmlText(lineEditsVal)}</div></div>
    </section>

    <div id="panel-practical" class="panel ${defaultTab === 'practical' ? '' : 'hidden'}">
      ${renderLlmSectionsHtml(report.llmInsights, t)}
      <div class="grid-2">
        <section class="card"><h2>${escapeHtmlText(t.projects)}</h2>${renderHorizontalBars(b.projects, t.empty)}</section>
        <section class="card"><h2>${escapeHtmlText(t.tools)}</h2>${renderHorizontalBars(b.tools, t.empty, 'var(--ok)')}</section>
      </div>
    </div>

    <div id="panel-full" class="panel ${defaultTab === 'full' ? '' : 'hidden'}">
      <section class="card"><h2>${escapeHtmlText(t.capabilityTitle)}</h2>${capabilityHtml}</section>
      <div class="grid-2">
        <section class="card"><h2>${escapeHtmlText(t.models)}</h2>${renderHorizontalBars(b.models, t.empty)}</section>
        <section class="card"><h2>${escapeHtmlText(t.languages)}</h2>${renderHorizontalBars(b.languages, t.empty, '#a78bfa')}</section>
      </div>
      <div class="grid-2">
        <section class="card"><h2>${escapeHtmlText(t.errors)}</h2>${renderHorizontalBars(b.toolErrorCategories, t.empty, 'var(--warn)')}</section>
        <section class="card"><h2>${escapeHtmlText(t.daily)}</h2>${dailyBars}</section>
      </div>
      <section class="card"><h2>${escapeHtmlText(t.hourly)}</h2>${renderHourlyHeatmap(report.hourlyActivity || [])}</section>
      <section class="card"><h2>${escapeHtmlText(t.highFriction)}</h2>${highFrictionRows}</section>
    </div>
  </div>
  <script>
    document.querySelectorAll('.tab-btn[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.tab;
        document.querySelectorAll('.tab-btn[data-tab]').forEach((b) => b.classList.toggle('active', b === btn));
        document.getElementById('panel-practical').classList.toggle('hidden', target !== 'practical');
        document.getElementById('panel-full').classList.toggle('hidden', target !== 'full');
      });
    });
    document.getElementById('theme-toggle-btn')?.addEventListener('click', () => {
      const root = document.documentElement;
      const isCurrentlyLight =
        root.dataset.theme === 'light' ||
        (!root.dataset.theme && window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
      root.dataset.theme = isCurrentlyLight ? 'dark' : 'light';
    });
    document.querySelectorAll('.copy-btn[data-copy]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(btn.dataset.copy || '');
          const orig = btn.textContent;
          btn.textContent = ${JSON.stringify(t.copied)};
          setTimeout(() => { btn.textContent = orig; }, 1500);
        } catch {}
      });
    });
    document.getElementById('copy-checked-rules-btn')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const checked = Array.from(document.querySelectorAll('.rule-checkbox:checked'))
        .map((el) => el.dataset.rule || '')
        .filter(Boolean);
      if (checked.length === 0) return;
      try {
        await navigator.clipboard.writeText(checked.join('\\n\\n'));
        const orig = btn.textContent;
        btn.textContent = ${JSON.stringify(t.copied)};
        setTimeout(() => { btn.textContent = orig; }, 1500);
      } catch {}
    });
  </script>
</body>
</html>
`;
}
