import { siteOrigin } from '@xln/core/support/site-origin';
import { isRecord } from '@xln/core/support/boundary-guards';
import type { CompiledClause } from '@xln/core/runtime/clause-lab/types';
import { getJson, postJson } from '../http';

export type ClauseTemplate = { id: string; name: string; contractName: string; description: string; source: string };
export const loadClauseTemplates = async (): Promise<ClauseTemplate[]> => {
  const response = await getJson('/api/clause-lab/templates', {}, siteOrigin());
  return response['templates'] as ClauseTemplate[];
};
export const compileClause = async (source: string, contractName: string): Promise<CompiledClause> => {
  const response = await postJson('/api/clause-lab/compile', { source, contractName }, 30_000, siteOrigin());
  return response['artifact'] as CompiledClause;
};
/** AI writes Solidity; React renders only the compiled typed argument schemas. */
export const generateClauseSource = async (rules: string, model: string, template: ClauseTemplate): Promise<string> => {
  const response = await fetch(`${siteOrigin()}/api/assistant/chat`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(120_000),
    body: JSON.stringify({ model, messages: [
      { role: 'system', content: 'Return Solidity source only, without markdown. Contract name CustomClause. Preserve the exact applyBatch ABI and schema methods from the template. Constructorless and stateless, only import WideMath.sol. Use Int768/WideMath for arithmetic and tokenIds for token lookup. paramsSchema/leftArgsSchema/rightArgsSchema return JSON arrays of {name,type,label}; these create the React argument form. No JavaScript or frontend code. Parameters are signed; late arguments are untrusted evidence. Explain rules briefly in Solidity comments. Template:\n' + template.source },
      { role: 'user', content: rules },
    ] }) });
  if (!response.ok || !response.body) throw new Error(`AI generation failed (${response.status})`);
  const reader = response.body.getReader(); const decoder = new TextDecoder(); let pending = ''; let source = '';
  for (;;) {
    const chunk = await reader.read(); if (chunk.done) break;
    pending += decoder.decode(chunk.value, { stream: true });
    const lines = pending.split('\n'); pending = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
      const data: unknown = JSON.parse(line.slice(6));
      if (!isRecord(data)) continue;
      const errObj = data['error'];
      if (isRecord(errObj)) {
        const message = typeof errObj['message'] === 'string' ? errObj['message'] : '';
        throw new Error(message || 'AI stream failed');
      }
      const choices = data['choices'];
      const firstChoice = Array.isArray(choices) ? choices[0] : undefined;
      const delta = isRecord(firstChoice) ? firstChoice['delta'] : undefined;
      if (isRecord(delta) && typeof delta['content'] === 'string') {
        source += delta['content'];
      }
    }
  }
  source = source.trim().replace(/^```(?:solidity)?\s*/, '').replace(/\s*```$/, '');
  if (!source.includes('contract CustomClause')) throw new Error('AI did not return the requested CustomClause source');
  return source;
};
