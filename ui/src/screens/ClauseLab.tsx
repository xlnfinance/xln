import { siteOrigin } from '@xln/core/support/site-origin';
import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import type { CompiledClause } from '@xln/core/runtime/clause-lab/types';
import { readJson } from '../runtime/http';
import { loadClauseTemplates, compileClause, generateClauseSource, type ClauseTemplate } from '../runtime/financial/clause-lab';
import { encodeClauseFields } from '@xln/core/protocol/dispute/clause-abi';
import { ArgumentFields, fieldArguments, type FieldValues } from '../components/clauses/ArgumentFields';
import { MORE, PageHead } from '../components/PageHead';
import { Picker } from '../components/Picker';

const words = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Ephemeral source laboratory. No Account proposal, durable program or J deployment path. */
export function ClauseLab() {
  const location = useLocation();
  const appliedDraftKeyRef = useRef<string | null>(null);
  const opSeqRef = useRef(0);
  const [templates, setTemplates] = useState<ClauseTemplate[]>([]);
  const [templateId, setTemplateId] = useState('');
  const [source, setSource] = useState('');
  const [contractName, setContractName] = useState('');
  const [artifact, setArtifact] = useState<CompiledClause | null>(null);
  const [values, setValues] = useState<FieldValues>({});
  const [encoded, setEncoded] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [rules, setRules] = useState('');
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState('');
  const run = async (action: (seq: number) => Promise<void>) => {
    const seq = ++opSeqRef.current;
    setBusy(true); setError('');
    try { await action(seq); } catch (error) { if (opSeqRef.current === seq) setError(words(error)); } finally { if (opSeqRef.current === seq) setBusy(false); }
  };
  const selectTemplate = (id: string, items = templates) => {
    const template = items.find(item => item.id === id);
    if (!template) throw new Error('This template does not exist.');
    opSeqRef.current += 1;
    setTemplateId(id); setSource(template.source); setContractName(template.contractName); setArtifact(null); setEncoded(''); setBusy(false);
  };
  useEffect(() => {
    const state = location.state as { draftSource?: unknown; contractName?: unknown } | null;
    if (!state || typeof state.draftSource !== 'string' || !state.draftSource.trim()) return;
    if (appliedDraftKeyRef.current === location.key) return;
    appliedDraftKeyRef.current = location.key;
    opSeqRef.current += 1;
    setTemplateId('');
    setSource(state.draftSource.slice(0, 64_000));
    setContractName(typeof state.contractName === 'string' && state.contractName.trim()
      ? state.contractName.trim().slice(0, 80)
      : 'CustomClause');
    setArtifact(null);
    setEncoded('');
    setBusy(false);
  }, [location.key, location.state]);

  useEffect(() => {
    let active = true;
    void loadClauseTemplates().then(items => {
      if (!active) return;
      setTemplates(items);
      if (items[0] && !appliedDraftKeyRef.current && opSeqRef.current === 0) selectTemplate(items[0].id, items);
    }).catch(error => {
      if (active) setError(words(error));
    });
    void fetch(`${siteOrigin()}/api/assistant/models`).then(readJson).then(result => {
      if (!active) return;
      const rows = result['models']; if (!Array.isArray(rows)) throw new Error('It sent no list of models.');
      const ids = rows.map(row => String(row.id)); setModels(ids); setModel(ids[0] ?? '');
    }).catch(error => {
      if (active) setNotice('The AI does not answer: ' + words(error));
    });
    return () => { active = false; };
  }, []);
  const generate = async (seq: number) => {
    const template = templates.find(item => item.id === templateId) ?? templates[0];
    if (!template || !rules.trim() || !model) throw new Error('Choose a model and describe the rules.');
    const generated = await generateClauseSource(rules, model, template);
    if (opSeqRef.current !== seq) return;
    setSource(generated); setContractName('CustomClause'); setArtifact(null);
  };
  return <div className="screen fade-in stack" style={{ gap: 20 }}>
    <PageHead title="Clause lab" parent={MORE} />
    <div className="card" role="note" data-testid="custom-expert-warning"><strong>Experimental · experts only</strong>
      <p data-testid="custom-unavailable">You cannot use a contract of your own in an account now: nobody can prove how much its dispute would cost. This page only compiles the source and shows the result. It sends nothing. Nobody has checked what the AI writes.</p></div>
    <section className="card stack" style={{ gap: 16 }}>
      <div className="field"><span className="field-label">Template</span><Picker label="Template" testId="custom-template" value={templateId} onChange={selectTemplate} choices={templates.map(template => ({ id: template.id, name: template.name, mark: null }))} /></div>
      <details><summary>Let the AI write a draft</summary><div className="field"><span className="field-label">Model</span><Picker label="Model" testId="custom-model" value={model} onChange={setModel} choices={models.map(id => ({ id, name: id, mark: null }))} /></div>
        <label className="field">Rules<textarea className="input" maxLength={4000} value={rules} onChange={event => setRules(event.target.value)} /></label>
        <button className="btn" disabled={busy || !model} onClick={() => void run(generate)}>Write the draft</button></details>
      <label className="field">Contract name<input className="input" value={contractName} onChange={event => { opSeqRef.current += 1; setContractName(event.target.value); setArtifact(null); setEncoded(''); setBusy(false); }} /></label>
      <label className="field">Solidity source<textarea className="input" data-testid="custom-source" style={{ minHeight: 300, fontFamily: 'monospace' }} value={source} onChange={event => { opSeqRef.current += 1; setSource(event.target.value); setArtifact(null); setEncoded(''); setBusy(false); }} /></label>
      <button className="btn primary" disabled={busy || !source} data-testid="custom-compile" onClick={() => void run(async (seq) => { const compiled = await compileClause(source, contractName); if (opSeqRef.current !== seq) return; setArtifact(compiled); setValues({}); setEncoded(''); })}>{busy ? 'Working…' : 'Compile'}</button>
      {artifact ? <><p data-testid="custom-compiled">Compiled with {artifact.compilerVersion} · {(artifact.runtimeBytecode.length - 2) / 2} code bytes</p>
        <ArgumentFields fields={artifact.schemas.params} values={values} onChange={setValues} prefix="param" />
        <button className="btn" disabled={busy} onClick={() => { setError(''); try { setEncoded(encodeClauseFields(artifact.schemas.params, fieldArguments(artifact.schemas.params, values))); } catch (err) { setError(words(err)); } }}>Show the encoded parameters</button>
        {encoded ? <code>{encoded}</code> : null}</> : null}
    </section>
    {error ? <p role="alert">{error}</p> : null}{notice ? <p role="status">{notice}</p> : null}
  </div>;
}
