import { useState } from 'react';
import { Button } from '@marina/ui';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useTransport } from '../../../app/transport.tsx';
import type { FileDiff, GuideStep, ReviewTarget, RpcResult } from '../../../lib/transport.ts';
import { toTransportError } from '../../threads/shared/hooks.ts';

export type GuideData = NonNullable<RpcResult<'change.get'>['guide']>;
const hints = {
  source: ['对照调用方，检查行为变化和错误处理。', 'Check behavior and error handling against callers.'],
  test: ['核对断言是否覆盖行为变化和边界情况。', 'Check assertions for changed behavior and edge cases.'],
  config: ['检查默认值和已有部署的兼容性。', 'Check defaults and compatibility with existing deployments.'],
  doc: ['对照实现核实说明和示例。', 'Compare documentation and examples with the implementation.'],
  mechanical: ['最后核对生成来源、版本或二进制文件。', 'Verify generated outputs, versions or binaries last.'],
};
const risks = {
  sensitivePath: ['敏感路径', 'Sensitive path'], migration: ['迁移脚本', 'Migration'],
  largeDeletion: ['大范围删除', 'Large deletion'], lockfile: ['锁文件', 'Lockfile'], overlap: ['文件重叠', 'Overlap'],
};

export function Guide({ guide, files, target, disabled, jump }: {
  guide: GuideData; files: FileDiff[]; target: ReviewTarget; disabled: boolean; jump: (step: GuideStep) => void;
}) {
  const transport = useTransport();
  const en = useLocale() === 'en';
  const [ai, setAI] = useState<GuideStep[]>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const steps = ai ?? guide.steps;
  const model = guide.model;
  const generate = async () => {
    if (!model || !window.confirm(en
      ? `Send paths and changed line excerpts to the server's loopback model service (${model})? Sensitive paths and mechanical files are excluded. Other lines may contain secrets. Only proceed if you trust the service.`
      : `将文件路径和部分改动行交给本机模型服务（${model}）？会跳过敏感路径和机械性改动，其他行仍可能含有机密。请确认信任该服务。`)) return;
    setError('');
    setPending(true);
    try {
      const result = await transport.call('change.guide', { ...target, model, language: en ? 'en' : 'zh' });
      setAI(result.steps);
    } catch (err) { setError(toTransportError(err).message); }
    finally { setPending(false); }
  };
  return <details className="m-review__tour">
    <summary>{en ? 'Review guide' : '审阅导览'} · {steps.length} {en ? 'files' : '个文件'}</summary>
    <div className="m-review__bar">
      <small>{ai ? (en ? 'AI notes use excerpts. Verify against the diff.' : 'AI 讲解基于节选，请对照差异核实。')
        : (en ? 'Rule-based order · select a path to inspect changes.' : '按规则排序，点击路径跳到改动处。')}</small>
      {model && transport.supports('change.guide') && <Button size="sm" disabled={pending || disabled} onClick={() => void generate()}>
        {pending ? (en ? 'Generating…' : '生成中…') : (en ? 'Generate AI guide' : '生成 AI 导览')}
      </Button>}
      {ai && <Button size="sm" variant="ghost" disabled={pending} onClick={() => setAI(undefined)}>{en ? 'Rule order' : '恢复规则顺序'}</Button>}
    </div>
    {error && <p role="alert">{error}</p>}
    <ol>{steps.map(step => {
      const file = files[step.index]!;
      return <li key={file.path}>
        <button type="button" disabled={disabled} onClick={() => jump(step)}>
          {file.path}{step.line !== 0 && ' · ' + (step.line < 0 ? (en ? 'old ' : '原文 ') : '') + 'L' + Math.abs(step.line)}
        </button>
        <small> +{file.additions} −{file.deletions}</small>
        {step.risks.map(risk => <strong key={risk}> · {risks[risk][en ? 1 : 0]}</strong>)}
        {step.explanation ? <div>AI · {step.explanation}<div><b>{en ? 'Inspect closely' : '细看'} · </b>{step.focus}</div></div>
          : <div><small>{ai && (en ? 'Rule · ' : '规则 · ')}{hints[step.category][en ? 1 : 0]}</small></div>}
      </li>;
    })}</ol>
  </details>;
}
