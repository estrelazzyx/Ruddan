/** 工作区用的线条图标。装饰性图标沿用按钮本身的无障碍名称。 */
const shapes = {
  subtask: 'M5 5V15Q5 18 8 18H11M5 9H11M2 2H8V6H2ZM12 6H22V12H12ZM12 15H22V21H12Z',
  asideChat: 'M4 3H15Q17 3 17 5V12Q17 14 15 14H9L4 18V14Q2 14 2 12V5Q2 3 4 3ZM20 8Q22 8 22 10V17Q22 19 20 19V22L16 19H11Q9 19 9 17',
  reload: 'M20 10A8.5 8.5 0 1 0 20 15M20 4V10H14',
  globe: 'M22 12A10 10 0 1 1 2 12A10 10 0 1 1 22 12ZM2 12H22M12 2C6 7 6 17 12 22C18 17 18 7 12 2Z',
  keyboard: 'M4 5H20Q22 5 22 7V17Q22 19 20 19H4Q2 19 2 17V7Q2 5 4 5ZM6 9H6.2M10 9H10.2M14 9H14.2M18 9H18.2M6 12H6.2M10 12H10.2M14 12H14.2M18 12H18.2M8 15.5H16',
  palette: 'M12 2C6 2 2 6.3 2 12S6.2 22 12 22C16 22 11 16 16 16H18C23 16 24 2 12 2ZM6 11H6.5M9 7H9.5M14 6.5H14.5M18 10H18.5',
  home: 'M3 10L12 3L21 10V19Q21 21 19 21H15V14H9V21H5Q3 21 3 19Z',
  board: 'M3 4H8V17H3ZM10.5 4H15.5V12H10.5ZM18 4H21V20H18Z',
  list: 'M4 6H4.2M9 6H20M4 12H4.2M9 12H20M4 18H4.2M9 18H20',
  tools: 'M4 4H10V10H4ZM14 4H20V10H14ZM4 14H10V20H4ZM14 17H20M17 14V20',
  help: 'M22 12A10 10 0 1 1 2 12A10 10 0 1 1 22 12ZM9 9A3 3 0 1 1 13.5 11.6Q12 12.5 12 14M12 17H12.01',
  panelLeft: 'M4 4H20Q21 4 21 5V19Q21 20 20 20H4Q3 20 3 19V5Q3 4 4 4ZM9 4V20M15 9L12.5 12L15 15',
  expandPanel: 'M14 4h6v6M20 4l-7 7M10 20H4v-6m0 6 7-7',
  shrinkPanel: 'M20 4l-7 7m0-6v6h6M4 20l7-7m-6 0h6v6',
  panelRight: 'M4 4H20Q21 4 21 5V19Q21 20 20 20H4Q3 20 3 19V5Q3 4 4 4ZM15 4V20',
  panelBottom: 'M4 4H20Q21 4 21 5V19Q21 20 20 20H4Q3 20 3 19V5Q3 4 4 4ZM3 15H21',
  search: 'M17.5 10.5A7 7 0 1 1 3.5 10.5A7 7 0 0 1 17.5 10.5ZM15.5 15.5L21 21',
  compose: 'M12 4H6Q3 4 3 7V18Q3 21 6 21H17Q20 21 20 18V12M18.5 2.5Q19.5 1.5 20.5 2.5L21.5 3.5Q22.5 4.5 21.5 5.5L12 15L8 16L9 12Z',
  filter: 'M3 6H21M6 12H18M10 18H14',
  folderPlus: 'M3 6Q3 4 5 4H10L12.5 7H19Q21 7 21 9V18Q21 20 19 20H5Q3 20 3 18ZM12 10.5V16.5M9 13.5H15',
  folder: 'M3 6Q3 4 5 4H10L12.5 7H19Q21 7 21 9V18Q21 20 19 20H5Q3 20 3 18Z',
  inbox: 'M3 12L6 4H18L21 12V18Q21 20 19 20H5Q3 20 3 18ZM3 12H8L10 15H14L16 12H21',
  chat: 'M6 4H18Q21 4 21 7V15Q21 18 18 18H11L6 21V18Q3 18 3 15V7Q3 4 6 4ZM8 9H16M8 13H13',
  review: 'M6 8V16M18 16V12Q18 6 12 6H10M13 3L10 6L13 9M8 18A2 2 0 1 1 4 18A2 2 0 0 1 8 18ZM8 6A2 2 0 1 1 4 6A2 2 0 0 1 8 6ZM20 18A2 2 0 1 1 16 18A2 2 0 0 1 20 18Z',
  branch: 'M6 3V15M9 18Q18 18 18 9M21 6A3 3 0 1 1 15 6A3 3 0 0 1 21 6ZM9 18A3 3 0 1 1 3 18A3 3 0 0 1 9 18Z',
  chart: 'M4 20H20M6 16V10M12 16V4M18 16V7',
  settings: 'M9.5 3L10 1.8H14L15 4.5L17 5.7L20 5.2L22 9L20 11V13L22 15L20 18.8L17 18.3L15 19.5L14 22H10L9 19.5L7 18.3L4 18.8L2 15L4 13V11L2 9L4 5.2L7 5.7L9 4.5ZM15.5 12A3.5 3.5 0 1 1 8.5 12A3.5 3.5 0 0 1 15.5 12Z',
  monitor: 'M5 4H19Q21 4 21 6V15Q21 17 19 17H5Q3 17 3 15V6Q3 4 5 4ZM12 17V21M8 21H16',
  down: 'M6.5 9L12 14.5L17.5 9',
  right: 'M9 6L15 12L9 18',
  back: 'M10 5L3 12L10 19M3 12H21',
  up: 'M12 19V5M5.5 11.5L12 5L18.5 11.5',
  plus: 'M4 12H20M12 4V20',
  minus: 'M5 12H19',
  check: 'M4.5 12L10 17.5L20 6.5',
  close: 'M6 6L18 18M6 18L18 6',
  more: 'M4 12H4.2M12 12H12.2M20 12H20.2',
  terminal: 'M5 4H19Q21 4 21 6V18Q21 20 19 20H5Q3 20 3 18V6Q3 4 5 4ZM7 9L10 12L7 15M12 15H17',
  file: 'M5 3H14L19 8V21H5ZM14 3V8H19M12 11V17M9 14H15',
  copy: 'M9 8H19Q21 8 21 10V19Q21 21 19 21H10Q8 21 8 19V10Q8 8 9 8ZM15 5V4Q15 3 14 3H4Q3 3 3 4V14Q3 15 4 15H5',
  clock: 'M21 12A9 9 0 1 1 3 12A9 9 0 0 1 21 12ZM12 6V12L16 14',
  at: 'M16 8V14Q16 16 18 16C22 16 22 7 16 4A9 9 0 1 0 16 20M16 12A4 4 0 1 1 8 12A4 4 0 1 1 16 12Z',
  clip: 'M20.5 10L11 19.5A5.5 5.5 0 0 1 3.3 11.7L13 2.7A3.8 3.8 0 0 1 18.4 8L9.2 17A2.2 2.2 0 0 1 6.2 14L14.5 5.8',
  star: 'M12 2L15 8.5L22 9.6L17 14.5L18.2 21.5L12 18L5.8 21.5L7 14.5L2 9.6L9 8.5Z',
  sliders: 'M3 7H6M10 7H21M3 17H14M18 17H21M10 7A2 2 0 1 1 6 7A2 2 0 0 1 10 7ZM18 17A2 2 0 1 1 14 17A2 2 0 0 1 18 17Z',
  lock: 'M6 10H18Q20 10 20 12V19Q20 21 18 21H6Q4 21 4 19V12Q4 10 6 10ZM7 10V7A5 5 0 1 1 17 7V10M12 14V17',
  bell: 'M5 10C5 5.5 8 3 12 3S19 5.5 19 10C19 15 21 15 21 17H3C3 15 5 15 5 10ZM9.5 20Q12 23 14.5 20',
  pinned: 'M14 3L21 10L18 11L15 16L13 18L6 11L8 9L13 6ZM9.5 14.5L3 21',
} as const;
export type Glyph = keyof typeof shapes;

export function Icon({ name, size = 17, filled = false }: { name: Glyph; size?: number; filled?: boolean }) {
  return <svg aria-hidden="true" className="m-glyph" viewBox="0 0 24 24" width={size} height={size}
    fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={name === 'more' ? 3.35 : 1.65}
    strokeLinecap="round" strokeLinejoin="round"><path d={shapes[name]} /></svg>;
}

export function AgentMark({ id, size = 16 }: { id: string; size?: number }) {
  const name = id.toLowerCase();
  return <span className="m-agent-mark" data-driver={name} aria-hidden="true">
    {name === 'claude' ? <svg viewBox="0 0 24 24" width={size} height={size} stroke="currentColor" strokeLinecap="round" strokeWidth="2.3">
      {Array.from({ length: 12 }, (_, i) => <path key={i} d={i % 3 === 0 ? 'M12 12V3.8' : 'M12 12V1.8'} transform={'rotate(' + i * 30 + ' 12 12)'} />)}
    </svg> : name === 'codex' ? <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.8">
      {Array.from({ length: 6 }, (_, i) => <path key={i} d="M12 7.25L16.1 9.6V15.5A5.25 5.25 0 0 1 6.1 17.7" transform={'rotate(' + i * 60 + ' 12 12)'} />)}
    </svg> : name === 'opencode' ? <svg viewBox="0 0 16 16" width={size} height={size} fill="currentColor">
      <path fillRule="evenodd" d="M2 1H14V15H2ZM5 4V12H11V4Z" /><path opacity=".55" d="M5 7H11V12H5Z" /></svg>
      : <Icon name={name === 'pty' ? 'terminal' : 'chat'} size={size} />}
  </span>;
}

export function ProjectMark({ title }: { title?: string | null }) {
  if (!title) return <Icon name="folder" size={14} />;
  const letters = Array.from(title.trim());
  const mark = (letters[0] || '').match(/[a-z0-9]/i) ? letters.slice(0, 2).join('').toUpperCase() : letters[0];
  const tone = (letters[0]?.codePointAt(0) ?? 0) % 5;
  return <span className="m-project-mark" data-tone={tone} aria-hidden="true">{mark}</span>;
}
