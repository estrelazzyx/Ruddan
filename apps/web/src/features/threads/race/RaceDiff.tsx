import { useId, useState } from 'react';
import type { RaceComparison } from '@marina/contracts';
import { useLocale } from '../../../lib/i18n/index.ts';
import { FileChanges } from '../../review/package/FileChanges.tsx';
import { candidateName, matchingFile, reviewPaths } from './options.ts';

export function RaceDiff({ lanes, current }: { lanes: RaceComparison[]; current: RaceComparison }) {
  const en = useLocale() === 'en';
  const id = useId();
  const [path, select] = useState('');
  const [other, setOther] = useState('');
  const available = lanes.filter(item => item.diff.length && item.taskId !== current.taskId);
  const second = available.find(item => item.taskId === other) ?? available[0];
  const shown = second && other !== '-' ? [current, second] : [current];
  const paths = reviewPaths(shown);
  const focus = paths.includes(path) ? path : paths[0];
  const title = (item: RaceComparison) => String.fromCharCode(65 + lanes.indexOf(item)) + ' · ' + candidateName(item, en);
  return <section className="m-race-diff" data-race-diff="">
    <header><h3>{en ? 'Changes from the common base' : '相对共同起点的改动'}</h3>
      {second && <select data-race-against="" aria-label={en ? 'Compare with' : '对照方案'}
        value={other === '-' ? '-' : second.taskId} onChange={event => setOther(event.target.value)}>
        <option value="-">{en ? 'Only this solution' : '只看当前方案'}</option>
        {available.map(item => <option key={item.taskId} value={item.taskId}>{(en ? 'Compare with ' : '对照 ') + title(item)}</option>)}
      </select>}
    </header>
    {focus ? <>
      <select data-race-file="" aria-label={en ? 'Changed files' : '改动文件'} value={focus}
        onChange={event => select(event.target.value)}>
        {paths.map((name, index) => <option key={name} value={name}>{index + 1} / {paths.length} · {name}</option>)}
      </select>
      <div className="m-race-pair" data-columns={shown.length}>
        {shown.map((item, index) => {
          const file = matchingFile(item, focus);
          return <section key={item.taskId} className="m-race-file">
            <header><strong>{title(item)}</strong>
              {file && <span className="m-race-stats"><b>+{file.additions}</b> <i>−{file.deletions}</i></span>}</header>
            {file ? <FileChanges file={file} idPrefix={id + '-' + index} /> :
              <p className="m-task-hint">{en ? 'This solution did not change this file.' : '这个方案没有改动该文件。'}</p>}
          </section>;
        })}
      </div>
    </> : <p className="m-task-hint">{en ? 'No diff to display.' : '暂无可显示的差异。'}</p>}
  </section>;
}
