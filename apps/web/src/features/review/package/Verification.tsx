import { useEffect, useState } from 'react';
import { Badge, Button, Dialog, useToast, type Tone } from '@marina/ui';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useTransport } from '../../../app/transport.tsx';
import type { EvidenceStatus, RpcParams, RpcResult } from '../../../lib/transport.ts';
import { toTransportError } from '../../threads/shared/hooks.ts';

const labels: Record<EvidenceStatus | 'running', [Tone, string, string]> = {
  passed: ['success', '验证通过', 'Passed'],
  failed: ['danger', '验证失败', 'Failed'],
  expired: ['warning', '验证已过期', 'Expired'],
  skipped: ['warning', '已跳过 · 无验证证据', 'Skipped · no evidence'],
  missing: ['neutral', '无验证证据', 'No verification evidence'],
  running: ['accent', '正在验证', 'Checking…'],
};

type Action = RpcParams<'change.verify'>['action'];

export function Verification({ data, reload, disabled, refreshing }: {
  data: RpcResult<'change.get'>; reload: () => void; disabled: boolean; refreshing: boolean;
}) {
  const en = useLocale() === 'en';
  const transport = useTransport();
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const [approval, setApproval] = useState<string[] | null>(null);
  const { verification: info, evidence, threadId } = data.pkg;
  const { running, command, approved, problem, canRun } = info ?? {};
  const [tone, cn, english] = labels[running ? 'running' : evidence.status];
  const allowed = !disabled && !busy && !refreshing;
  useEffect(() => {
    if (!running || refreshing) return;
    const timer = setTimeout(reload, 1300);
    return () => clearTimeout(timer);
  }, [running, refreshing, reload]);
  const act = async (action: Action) => {
    if (!allowed) return;
    setBusy(true);
    try {
      const args = action === 'approveAndRun' ? approval : command;
      await transport.call('change.verify', { threadId, action, ...(args ? { command: args } : {}) });
      setApproval(null);
      reload();
    } catch (error) {
      toast({ title: toTransportError(error).message, tone: 'danger' });
      setApproval(null);
      reload();
    } finally { setBusy(false); }
  };
  const check = evidence.checks[0];
  if (!command && !problem && !check && !running) return <small>{en ? english : cn}</small>;
  return <section className="m-verify">
    <div className="m-review__bar">
      <strong>{en ? 'Working tree checks' : '工作区验证'}</strong>
      <Badge tone={tone}>{en ? english : cn}</Badge>
      {check && !running && check.status !== 'skipped' && <small>
        {check.durationMs} ms · {new Date(evidence.generatedAt).toLocaleString(en ? 'en' : 'zh-CN')}
      </small>}
      {!running && data.pkg.merge?.recommended === false && <small>{en ? 'Merge not recommended' : '暂不建议合并'}</small>}
    </div>
    {problem && <p role="alert">{problem}</p>}
    {command && <code dir="ltr">{JSON.stringify(command)}</code>}
    {check && !running && <details key={evidence.generatedAt} open={evidence.status === 'failed' || check.status === 'skipped'}>
      <summary>{en ? 'View check output' : '查看验证摘要'}</summary>
      <pre>{check.command}{'\n'}{check.summary}</pre>
    </details>}
    {evidence.status === 'expired' && !running && <small>{en ? 'The working tree changed. Run the check again.' : '工作区已变化，请重新验证。'}</small>}
    {transport.supports('change.verify') && <div className="m-review__bar">
      {running ? <Button size="sm" disabled={!allowed} onClick={() => void act('cancel')}>{en ? 'Stop check' : '停止验证'}</Button> :
        command && <Button size="sm" variant="primary" disabled={!allowed || !canRun} onClick={() => approved ? void act('run') : setApproval(command)}>
          {approved ? (en ? 'Run check' : '运行验证') : (en ? 'Review command' : '核对并批准命令')}
        </Button>}
      {approved && <Button size="sm" variant="ghost" disabled={!allowed} onClick={() => {
        if (window.confirm(en ? 'Revoke all verification approvals for this project and stop its running checks?' : '撤销此项目全部验证命令的批准，并停止正在运行的验证？')) void act('revoke');
      }}>{en ? 'Revoke approval' : '撤销批准'}</Button>}
      {command && approved && <small>{en ? 'Runs automatically after completed turns' : '回合完成后自动运行'}</small>}
    </div>}
    <Dialog open={!!approval} title={en ? 'Approve project command' : '批准项目验证命令'} onClose={() => setApproval(null)}
      footer={<><Button disabled={busy} onClick={() => setApproval(null)}>{en ? 'Cancel' : '取消'}</Button>
        <Button variant="primary" disabled={!allowed || !canRun} onClick={() => void act('approveAndRun')}>{en ? 'Approve and run' : '批准并运行'}</Button></>}>
      <div className="m-verify__prompt">
        <p>{en ? 'This command can execute project code on your computer. Approving it also allows future runs of these exact arguments after completed turns in this project. The scripts it calls may change.' : '此命令会在本机执行项目代码。批准后，项目中使用相同参数的命令可在回合结束时自动运行。命令调用的脚本内容可能变化。'}</p>
        <strong>{en ? 'Working directory' : '运行目录'}</strong>
        <pre>{data.root}</pre>
        <strong>{en ? 'Program and arguments' : '程序和参数'}</strong>
        <pre dir="ltr">{JSON.stringify(approval, null, 2)}</pre>
      </div>
    </Dialog>
  </section>;
}
