import { buildScope, resolveChannels, textOf } from './channels.js';

/**
 * 提示词注入引擎
 * 规则：
 *  1. 通道按 priority 升序执行，通道内提示词也按 priority 升序；
 *  2. position = prepend 的提示词排在原始 system 之前，append 排在其后；
 *  3. 多条 system 消息会被合并为一条置于队首，兼容所有 OpenAI 风格模型。
 */
export async function injectPrompt({ app, channels, model, messages, vars, req, strategy = 'merge' }) {
  const scope = buildScope({ app, model, messages, vars, req });
  const { prompts, report, warnings } = await resolveChannels(channels, {
    app,
    model,
    messages,
    vars,
    scope,
    req,
  });

  const original = Array.isArray(messages) ? messages : [];
  const originalSystem = original
    .filter((m) => m.role === 'system' || m.role === 'developer')
    .map((m) => textOf(m.content))
    .filter(Boolean)
    .join('\n\n');
  const rest = original.filter((m) => m.role !== 'system' && m.role !== 'developer');

  const sortByPriority = (a, b) => a.priority - b.priority;
  const prependParts = prompts.filter((p) => p.position === 'prepend').sort(sortByPriority).map((p) => p.content.trim()).filter(Boolean);
  const appendParts = prompts.filter((p) => p.position !== 'prepend').sort(sortByPriority).map((p) => p.content.trim()).filter(Boolean);

  const injectedBlock = [...prependParts, ...appendParts].join('\n\n');
  const prependBlock = prependParts.join('\n\n');
  const appendBlock = appendParts.join('\n\n');
  const systemContent = [prependParts.join('\n\n'), originalSystem, appendParts.join('\n\n')]
    .filter(Boolean)
    .join('\n\n');

  let out;
  if (strategy === 'replace' && injectedBlock) {
    out = [{ role: 'system', content: injectedBlock }, ...rest];
  } else if (systemContent) {
    out = [{ role: 'system', content: systemContent }, ...rest];
  } else {
    out = rest;
  }

  return {
    messages: out,
    injectedChars: injectedBlock.length,
    injected: prompts.map((p) => ({
      name: p.name,
      channel: p.channel,
      position: p.position,
      priority: p.priority,
      chars: p.content.length,
      preview: p.content.slice(0, 160),
    })),
    channels: report,
    warnings,
    originalSystem,
    prependBlock,
    appendBlock,
    injectedBlock,
  };
}
