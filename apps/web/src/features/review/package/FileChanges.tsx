import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { AnnotationSide, FileDiff } from '../../../lib/transport.ts';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useDeviceSettings } from '../../../lib/deviceSettings.ts';
import { parallelLines, type ChangeLine } from './lines.ts';
import '../review.css';
import './FileChanges.css';

type LineNumber = (side: AnnotationSide, line: number | null) => ReactNode;

function plainNumber(side: AnnotationSide, line: number | null, idPrefix: string) {
  return <span id={line === null ? undefined : idPrefix + '-' + side + line} tabIndex={line === null ? undefined : -1}>{line}</span>;
}

function Line({ line, side, number }: { line: ChangeLine | null; side?: AnnotationSide; number: LineNumber }) {
  if (!line) return <div className="m-change-gap" aria-hidden="true" />;
  return <div className="m-review__line" data-kind={line.type}>
    {side !== 'new' && number('old', line.oldNo)}
    {side !== 'old' && number('new', line.newNo)}
    <b aria-hidden="true">{line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' '}</b>
    <code>{line.text || ' '}</code>
  </div>;
}

export function FileChanges({ file, renderNumber, idPrefix = 'review' }: {
  idPrefix?: string;
  file: FileDiff;
  renderNumber?: LineNumber;
}) {
  const en = useLocale() === 'en';
  const { diffWrap, diffLayout, diffMarkers, diffTabSize } = useDeviceSettings();
  const [override, change] = useState<typeof diffLayout>();
  const section = useRef<HTMLElement>(null);
  const [wide, resize] = useState(false);
  useLayoutEffect(() => {
    const target = section.current;
    if (!target) return;
    const measure = () => resize(target.clientWidth >= 560);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(target);
    return () => observer.disconnect();
  }, []);
  const split = wide && (override ?? diffLayout) === 'split';
  const number: LineNumber = renderNumber ?? ((side, line) => plainNumber(side, line, idPrefix));
  const status = { added: '新增', modified: '修改', renamed: '重命名', deleted: '删除' };
  return (
    <section className="m-review__diff" ref={section} data-layout={split ? 'split' : 'unified'}
      data-markers={diffMarkers} data-wrap={diffWrap} style={{ '--change-tab': diffTabSize } as CSSProperties}>
      <div className="m-change-heading">
        <h2 id={idPrefix + '-file-title'} tabIndex={-1}>{en ? file.status : status[file.status]} · {file.oldPath && file.oldPath + ' → '}{file.path}</h2>
        {wide && !file.isBinary && !!file.hunks.length && <button type="button" className="m-action-link" data-diff-toggle=""
          onClick={() => change(split ? 'unified' : 'split')}>{split ? (en ? 'Unified' : '行内显示') : (en ? 'Side by side' : '左右分栏')}</button>}
      </div>
      {renderNumber && !!file.hunks.length && <small className="m-review__guide">{en ? 'Select an old or new line number to comment on up to 50 lines.' : '点击左右两列行号，分别批注原文或新文，可连续选择最多 50 行。'}</small>}
      {file.isBinary ? <p>{en ? 'Binary file' : '二进制文件'}</p> : !file.hunks.length ? <p>{en ? 'No line changes' : '没有文本行改动'}</p> :
        <div className="m-review__scroll" key={file.path} tabIndex={0}>{file.hunks.map((h, i) => <div key={i}>
          <div className="m-review__hunk">@@ −{h.oldStart},{h.oldLines} +{h.newStart},{h.newLines} @@</div>
          {split ? <div className="m-change-pairs">
            {parallelLines(h.lines).map(([before, after], j) => <div className="m-change-pair" key={j}>
              <Line line={before} side="old" number={number} />
              <Line line={after} side="new" number={number} />
            </div>)}
          </div> : h.lines.map((line, j) => <Line line={line} key={j} number={number} />)}
        </div>)}</div>}
    </section>
  );
}
