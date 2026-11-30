function sanitizeMermaidLabel(label) {
  return String(label ?? '')
    .replace(/["`\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeMarkdownCell(text) {
  return String(text ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim();
}

function renderDailyMermaidChart(dailyTimeline, isEn) {
  const recent = (dailyTimeline || []).slice(-14);
  if (recent.length < 2) return '';
  const xLabels = recent.map((d) => `"${sanitizeMermaidLabel(d.date.slice(5))}"`).join(', ');
  const values = recent.map((d) => Number(d.sessions) || 0).join(', ');
  const maxVal = Math.max(...recent.map((d) => Number(d.sessions) || 0), 1);
  const title = isEn ? 'Daily Substantive Sessions' : '每日有效会话数';
  const yLabel = isEn ? 'Sessions' : '会话数';

  return [
    '```mermaid',
    'xychart-beta',
    `    title "${title}"`,
    `    x-axis [${xLabels}]`,
    `    y-axis "${yLabel}" 0 --> ${Math.ceil(maxVal * 1.2)}`,
    `    bar [${values}]`,
    '```',
  ].join('\n');
}

function renderBreakdownTable(items, col1, col2, limit = 8) {
  const rows = (items || []).slice(0, limit);
  if (rows.length === 0) return '_N/A_';
  return [
    `| ${col1} | ${col2} |`,
    '| :--- | ---: |',
    ...rows.map((item) => `| \`${escapeMarkdownCell(item.name)}\` | ${item.count} |`),
  ].join('\n');
}

export function renderMarkdownReport(report, paths = {}) {
  const isEn = report.lang === 'en';
  const s = report.summary || {};
  const b = report.breakdowns || {};
  const llm = report.llmInsights;
  const sections = llm?.sections;
  const glance = llm?.atAGlance;
  const fm = llm?.facetMetrics;

  const lines = [];
  lines.push(isEn ? '# Antigravity Session Insights Report' : '# Antigravity 会话使用洞察报告');
  lines.push('');
  lines.push(`> ${report.scope?.headlineScope || report.scope?.note || ''}`);
  lines.push('');

  lines.push(isEn ? '## Key Metrics' : '## 核心指标');
  lines.push('');
  lines.push(
    isEn
      ? '| Substantive Sessions | Total Hours | User Messages | Avg Tool Calls / Turn | Cache Hit | Est. Line Edits |'
      : '| 有效会话数 | 累计时长 | 用户消息数 | 平均自主步数 | 缓存命中率 | 估算改动行 |',
  );
  lines.push('| ---: | ---: | ---: | ---: | ---: | ---: |');
  lines.push(
    `| ${s.sessionsAnalyzed ?? 0} | ${s.totalDurationHours ?? 0}h | ${s.totalUserMessages ?? 0} | ${s.avgAutonomySteps ?? 0} | ${s.cacheHitRatePct ?? 0}% | +${s.estimatedLinesAdded ?? 0} / -${s.estimatedLinesRemoved ?? 0} |`,
  );
  lines.push('');

  if (glance) {
    lines.push(isEn ? '## At a Glance' : '## 一眼看懂（At a Glance）');
    lines.push('');
    lines.push(`> [!TIP]\n> **${isEn ? "What's Working" : '目前顺的地方'}**：${glance.whats_working}`);
    lines.push('');
    lines.push(`> [!WARNING]\n> **${isEn ? "What's Hindering" : '主要阻力'}**：${glance.whats_hindering}`);
    lines.push('');
    lines.push(`> [!IMPORTANT]\n> **${isEn ? 'Quick Wins' : '立刻见效的改进'}**：${glance.quick_wins}`);
    lines.push('');
    lines.push(`**${isEn ? 'Next Horizon' : '下一阶段方向'}**：${glance.next_horizon}`);
    lines.push('');
  } else {
    const firstErr = llm?.extractionErrors?.[0]?.error;
    if (firstErr) {
      const cleanErr = String(firstErr).replace(/\r?\n/g, ' ').replace(/`/g, "'").trim();
      lines.push(
        `> [!WARNING]\n> ${
          isEn
            ? `AI analysis failed; showing local statistics only. First error: \`${cleanErr}\``
            : `AI 深度分析失败，本次仅展示本地统计数据。首个错误：\`${cleanErr}\``
        }`,
      );
    } else {
      lines.push(
        `> [!NOTE]\n> ${
          isEn
            ? 'Generated in offline stats mode (`--no-llm`). Run without `--no-llm` to include AI insights.'
            : '当前为离线统计模式（`--no-llm`），去掉 `--no-llm` 可启用 AI 深度洞察。'
        }`,
      );
    }
    lines.push('');
  }

  if (fm?.facetsAnalyzed) {
    lines.push(isEn ? '## AI Collaboration Quality' : '## AI 使用质量量化分析');
    lines.push('');
    lines.push(
      isEn
        ? '| Prompt Context Score | Boundary Constraint Rate | In-Session Correction Rate | Facets Analyzed |'
        : '| Prompt 上下文充分度 | 边界约束出现率 | 会话内纠偏率 | 已分析 Facet |',
    );
    lines.push('| ---: | ---: | ---: | ---: |');
    lines.push(
      `| ${fm.avgPromptContextScore}/5 | ${fm.boundaryRatePct ?? 0}% | ${fm.correctionRatePct ?? 0}% | ${fm.facetsAnalyzed} |`,
    );
    lines.push('');
  }

  if (sections?.usage_style?.summary_paragraphs?.length) {
    lines.push(isEn ? '## How You Use Antigravity' : '## 你是怎么用 Antigravity 的');
    lines.push('');
    for (const para of sections.usage_style.summary_paragraphs) {
      lines.push(para);
      lines.push('');
    }
    if (sections.usage_style.signature_pattern) {
      lines.push(`**${isEn ? 'Signature Pattern' : '关键模式'}**：${sections.usage_style.signature_pattern}`);
      lines.push('');
    }
  }

  const chart = renderDailyMermaidChart(report.dailyTimeline, isEn);
  if (chart) {
    lines.push(isEn ? '## Daily Activity Trend' : '## 每日活跃趋势');
    lines.push('');
    lines.push(chart);
    lines.push('');
  }

  if (sections?.project_areas?.length) {
    lines.push(isEn ? '## What You Work On' : '## 你主要在做什么');
    lines.push('');
    for (const area of sections.project_areas) {
      lines.push(`- **${area.name}**（${area.session_count}）：${area.summary}`);
    }
    lines.push('');
  }

  if (sections?.what_works?.length) {
    lines.push(isEn ? '## What Works Well' : '## 做得好的地方');
    lines.push('');
    for (const item of sections.what_works) {
      const ev = (item.evidence_session_ids || []).map((id) => `\`${id.slice(0, 8)}\``).join(', ');
      lines.push(`- **${item.title}**：${item.detail}${ev ? ` (${ev})` : ''}`);
      for (const ex of item.examples || []) {
        lines.push(`  - ${ex}`);
      }
    }
    lines.push('');
  }

  if (sections?.friction_patterns?.length) {
    lines.push(isEn ? '## Where Things Go Wrong' : '## 容易出问题的地方');
    lines.push('');
    for (const item of sections.friction_patterns) {
      const ev = (item.evidence_session_ids || []).map((id) => `\`${id.slice(0, 8)}\``).join(', ');
      lines.push(`- **${item.title}**${ev ? ` (${ev})` : ''}`);
      lines.push(`  - ${isEn ? 'Root cause' : '根因'}：${item.root_cause}`);
      lines.push(`  - ${isEn ? 'Mitigation' : '建议'}：${item.mitigation}`);
      for (const ex of item.examples || []) {
        lines.push(`  - ${isEn ? 'Case' : '案例'}：${ex}`);
      }
    }
    lines.push('');
  }

  if (sections?.agents_md_suggestions?.length) {
    lines.push(isEn ? '## Suggested AGENTS.md Additions' : '## 建议补进 AGENTS.md 的规则');
    lines.push('');
    for (const rule of sections.agents_md_suggestions) {
      lines.push(`### ${rule.title}`);
      lines.push('');
      if (rule.target_path) {
        lines.push(`${isEn ? 'Target' : '建议放入'}：\`${rule.target_path}\``);
        lines.push('');
      }
      lines.push(rule.why);
      lines.push('');
      lines.push('```markdown');
      lines.push(rule.rule_markdown);
      lines.push('```');
      lines.push('');
    }
  }

  if (sections?.agy_features_to_try?.length) {
    lines.push(isEn ? '## Antigravity Features to Try' : '## 值得尝试的 agy 原生能力');
    lines.push('');
    for (const ft of sections.agy_features_to_try) {
      lines.push(`### ${ft.feature}`);
      lines.push('');
      lines.push(ft.why);
      lines.push('');
      lines.push('```text');
      lines.push(ft.example_usage);
      lines.push('```');
      lines.push('');
    }
  }

  if (sections?.next_workflows?.length) {
    lines.push(isEn ? '## On the Horizon (Copyable Prompts)' : '## 下一步可以做什么（可直接粘贴执行）');
    lines.push('');
    for (const wf of sections.next_workflows) {
      lines.push(`### ${wf.title}`);
      lines.push('');
      lines.push(wf.description);
      lines.push('');
      lines.push('```text');
      lines.push(wf.copyable_prompt);
      lines.push('```');
      lines.push('');
    }
  }

  if (sections?.skill_ideas?.length) {
    lines.push(isEn ? '## Skill / Hook Ideas' : '## 值得沉淀的 Skill / Hook');
    lines.push('');
    for (const sk of sections.skill_ideas) {
      lines.push(`- **/${sk.name}** — ${sk.trigger}：${sk.benefit}`);
    }
    lines.push('');
  }

  if (sections?.fun_ending?.headline) {
    lines.push(isEn ? '## Fun Ending' : '## 轻松一刻（Fun Ending）');
    lines.push('');
    lines.push(`> **${sections.fun_ending.headline}**`);
    lines.push('');
    lines.push(sections.fun_ending.detail);
    lines.push('');
  }

  lines.push(isEn ? '## Breakdowns' : '## 分布统计');
  lines.push('');
  lines.push(renderBreakdownTable(b.projects, isEn ? 'Project' : '项目目录', isEn ? 'Sessions' : '会话数', 8));
  lines.push('');
  lines.push(renderBreakdownTable(b.tools, isEn ? 'Tool' : '高频工具', isEn ? 'Calls' : '调用次数', 10));
  lines.push('');

  if (paths.htmlPath || paths.jsonPath) {
    lines.push(isEn ? '## Full Interactive Report' : '## 完整交互式报告');
    lines.push('');
    if (paths.htmlPath) lines.push(`- HTML: \`${paths.htmlPath}\``);
    if (paths.jsonPath) lines.push(`- JSON: \`${paths.jsonPath}\``);
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}
